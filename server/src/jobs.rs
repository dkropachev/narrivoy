use std::{collections::HashSet, sync::LazyLock};

use chrono::{DateTime, TimeDelta, Utc};

use anyhow::{Context, Result, ensure};
use regex::Regex;
use serde_json::json;
use sqlx::{PgPool, Row};

use crate::{
    bookpack::{self, Publication, Validated},
    commerce,
    db::setting,
    google::{Google, Play},
    ownership,
    packages::CloudObject,
    wallet,
};

pub async fn migrate(db: &PgPool) -> Result<()> {
    sqlx::raw_sql(include_str!("../schema.sql"))
        .execute(db)
        .await?;
    let submissions: i64 = sqlx::query_scalar("SELECT count(*) FROM onboarding_submissions")
        .fetch_one(db)
        .await?;
    println!("Database schema ready with {submissions} onboarding submissions");
    Ok(())
}

pub(crate) async fn register(db: &PgPool, validated: Validated) -> Result<()> {
    let Validated {
        publication,
        id,
        version,
        metadata,
        excerpts,
        cover,
    } = validated;
    let mut tx = db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("publication:{id}"))
        .execute(&mut *tx)
        .await?;
    let old =
        sqlx::query("SELECT version,package_sha256,published FROM books WHERE id=$1 FOR UPDATE")
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?;
    if let Some(row) = old.filter(|row| row.get("published")) {
        let previous = row.get::<i32, _>("version");
        ensure!(
            previous < version
                || (previous == version
                    && row.get::<Option<&str>, _>("package_sha256") == Some(&publication.sha256)),
            "Increase book version before publishing changed content"
        );
    }
    sqlx::query("INSERT INTO books(id,product_id,metadata,version,published,package_path,package_sha256,package_size)
        VALUES($1,$2,$3,$4,true,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET
        metadata=excluded.metadata,version=excluded.version,published=true,package_path=excluded.package_path,
        package_sha256=excluded.package_sha256,package_size=excluded.package_size,updated_at=now()")
        .bind(&id).bind(format!("book_{}", id.replace('-', "_"))).bind(metadata).bind(version)
        .bind(publication.object).bind(&publication.sha256).bind(publication.size as i64).execute(&mut *tx).await?;
    let (kind, image) = cover
        .map(|(kind, image)| (Some(kind), Some(image)))
        .unwrap_or_default();
    sqlx::query("INSERT INTO book_catalog_previews(book_id,package_sha256,cover_type,cover,excerpts)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(book_id) DO UPDATE SET
        package_sha256=excluded.package_sha256,cover_type=excluded.cover_type,cover=excluded.cover,excerpts=excluded.excerpts")
        .bind(&id).bind(&publication.sha256).bind(kind).bind(image).bind(excerpts).execute(&mut *tx).await?;
    tx.commit().await?;
    println!(
        "Published {}",
        json!({"id": id, "version": version, "sha256": publication.sha256})
    );
    Ok(())
}

async fn download(google: &Google, object: &CloudObject, limit: u64) -> Result<Vec<u8>> {
    ensure!(
        object.size <= limit,
        "Publication download exceeds size limit"
    );
    let mut response = object.download(google, None).await?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow::anyhow!("Publication download interrupted"))?
    {
        ensure!(
            (bytes.len() + chunk.len()) as u64 <= object.size,
            "Publication download size mismatch"
        );
        bytes.extend_from_slice(&chunk);
    }
    ensure!(
        bytes.len() as u64 == object.size,
        "Publication download size mismatch"
    );
    Ok(bytes)
}

pub async fn publish(db: &PgPool, google: &Google) -> Result<()> {
    static MANIFEST: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^publications/[a-z0-9-]+/v[1-9][0-9]*/[a-f0-9]{64}\.json$").unwrap()
    });
    let bucket = setting("PACKAGE_BUCKET", "");
    let path = setting("BOOK_MANIFEST", "");
    ensure!(
        !bucket.is_empty() && MANIFEST.is_match(&path),
        "Set PACKAGE_BUCKET and BOOK_MANIFEST to a publication manifest object"
    );
    let manifest = CloudObject::open(google, &bucket, &path).await?;
    let publication: Publication =
        serde_json::from_slice(&download(google, &manifest, 16384).await?)?;
    publication.validate()?;
    let object = CloudObject::open(google, &bucket, &publication.object).await?;
    ensure!(
        object.size == publication.size,
        "Published package size mismatch"
    );
    let bytes = download(google, &object, bookpack::MAX_SIZE).await?;
    let validated = tokio::task::spawn_blocking(move || {
        ensure!(
            ownership::hash(&bytes) == publication.sha256,
            "Published package checksum mismatch"
        );
        let validated = bookpack::validate(&bytes)?;
        ensure!(
            validated.publication.object == publication.object,
            "Package path does not match the validated book"
        );
        Ok::<_, anyhow::Error>(validated)
    })
    .await??;
    register(db, validated).await
}

pub async fn inspect(path: &str) -> Result<()> {
    use std::io::Read;
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .context("Open completed .bookpack")?
        .take(bookpack::MAX_SIZE + 1)
        .read_to_end(&mut bytes)?;
    println!(
        "{}",
        serde_json::to_string(&bookpack::validate(&bytes)?.publication)?
    );
    Ok(())
}

pub async fn reconcile(db: &PgPool, google: &Google) -> Result<()> {
    let mut lock = db.begin().await?;
    let acquired: bool = sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(64231824)")
        .fetch_one(&mut *lock)
        .await?;
    if acquired {
        let (purchases, payments, voided) = tokio::join!(
            ownership::reconcile(db, google, None),
            commerce::reconcile(db, google, None),
            reconcile_voided(db, google),
        );
        purchases?;
        payments?;
        voided?;
    }
    lock.commit().await?;
    Ok(())
}

pub(crate) async fn reconcile_voided(db: &PgPool, google: &dyn Play) -> Result<()> {
    let end = Utc::now();
    // Stay inside Play’s 30-day limit and overlap successful runs by an hour.
    let oldest = end - TimeDelta::days(29);
    let previous: Option<DateTime<Utc>> = sqlx::query_scalar(
        "SELECT checked_through FROM play_voided_purchase_checkpoint WHERE singleton",
    )
    .fetch_optional(db)
    .await?;
    let start = previous.map_or(oldest, |time| (time - TimeDelta::hours(1)).max(oldest));
    if start >= end {
        return Ok(());
    }
    let mut seen = HashSet::new();
    let mut next = None;
    loop {
        let page = google
            .voided_purchases(
                start.timestamp_millis(),
                end.timestamp_millis(),
                next.as_deref(),
            )
            .await?;
        for record in page["voidedPurchases"].as_array().into_iter().flatten() {
            let order = record["orderId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .context("Google Play returned an incomplete voided purchase")?;
            let token = record["purchaseToken"]
                .as_str()
                .filter(|id| !id.is_empty())
                .context("Google Play returned an incomplete voided purchase")?;
            wallet::void(db, order).await?;
            ownership::revoke(db, token).await?;
        }
        let Some(token) = page["tokenPagination"]["nextPageToken"]
            .as_str()
            .filter(|id| !id.is_empty())
        else {
            break;
        };
        ensure!(
            seen.insert(token.to_owned()),
            "Google Play repeated a voided purchase page"
        );
        next = Some(token.to_owned());
    }
    sqlx::query("INSERT INTO play_voided_purchase_checkpoint(checked_through) VALUES($1)
        ON CONFLICT (singleton) DO UPDATE SET checked_through=GREATEST(play_voided_purchase_checkpoint.checked_through,excluded.checked_through)")
        .bind(end).execute(db).await?;
    Ok(())
}
