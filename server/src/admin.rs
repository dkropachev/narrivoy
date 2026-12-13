use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Serialize;
use serde_json::json;
use sqlx::{PgPool, Row};

use crate::{
    account,
    api::{App, Subject, bearer, valid_hash},
    db::{Error, Result, setting},
    ownership,
};

pub fn routes() -> Router<App> {
    Router::new()
        .route("/admin/sales/api", get(sales))
        .route("/admin/api/sales", get(sales))
        .route("/admin/auth/profile", post(profile))
}

async fn profile(
    State(app): State<App>,
    Subject(reader): Subject,
    headers: HeaderMap,
) -> Result<Response> {
    ownership::ensure_reader(&app.db, &reader).await?;
    let invite = setting("NARRIVOY_ADMIN_INVITE_EMAIL", "").to_ascii_lowercase();
    if invite.ends_with("@gmail.com")
        && let Some(email) = app.identity.verified_email(bearer(&headers)).await?
        && email.eq_ignore_ascii_case(&invite)
    {
        redeem_invite(&app.db, &reader, &invite).await?;
    }
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "accountId": ownership::hash(&reader),
            "isAdmin": account::is_admin(&app.db, &reader).await?,
        })),
    )
        .into_response())
}

pub(crate) async fn redeem_invite(db: &PgPool, reader: &str, email: &str) -> Result<()> {
    sqlx::query(
        "WITH claim AS (
        INSERT INTO admin_invite_redemptions(email_hash) VALUES ($1)
        ON CONFLICT DO NOTHING RETURNING email_hash
    )
    UPDATE readers SET is_admin = true WHERE id = $2 AND EXISTS(SELECT 1 FROM claim)",
    )
    .bind(ownership::hash(email))
    .bind(reader)
    .execute(db)
    .await?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Sale {
    id: String,
    title: String,
    published: bool,
    purchases: i32,
    revoked: i32,
    redemptions: i32,
    credits_spent: i32,
    reversed: i32,
}

async fn sales(State(app): State<App>, Subject(reader): Subject) -> Result<Response> {
    if !account::is_admin(&app.db, &reader).await? {
        return Err(Error::http(
            403,
            "This Google account does not have administrator access",
        ));
    }
    let books: Vec<Sale> = sqlx::query(r#"WITH play AS (
   SELECT book_id,COUNT(*) FILTER (WHERE state='purchased')::int AS purchases,
    COUNT(*) FILTER (WHERE state='revoked')::int AS revoked
   FROM purchases GROUP BY book_id
  ), credits AS (
   SELECT reference_id AS book_id,COUNT(*) FILTER (WHERE NOT revoked)::int AS redemptions,
    COALESCE(SUM(amount) FILTER (WHERE NOT revoked),0)::int AS credits_spent,
    COUNT(*) FILTER (WHERE revoked)::int AS reversed
   FROM credit_spends WHERE purpose='book' GROUP BY reference_id
  )
  SELECT b.id, COALESCE(b.metadata->'titles'->>'en',
    (SELECT value FROM jsonb_each_text(b.metadata->'titles') ORDER BY key LIMIT 1),b.id) AS title,
   b.published, COALESCE(play.purchases,0) AS purchases, COALESCE(play.revoked,0) AS revoked,
   COALESCE(credits.redemptions,0) AS redemptions, COALESCE(credits.credits_spent,0) AS credits_spent,
   COALESCE(credits.reversed,0) AS reversed
  FROM books b LEFT JOIN play ON play.book_id=b.id LEFT JOIN credits ON credits.book_id=b.id
  ORDER BY COALESCE(play.purchases,0)+COALESCE(credits.redemptions,0) DESC,title,b.id"#)
        .try_map(|row: sqlx::postgres::PgRow| Ok(Sale {
            id: row.try_get("id")?,
            title: row.try_get("title")?,
            published: row.try_get("published")?,
            purchases: row.try_get("purchases")?,
            revoked: row.try_get("revoked")?,
            redemptions: row.try_get("redemptions")?,
            credits_spent: row.try_get("credits_spent")?,
            reversed: row.try_get("reversed")?,
        }))
        .fetch_all(&app.db).await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"books": books, "source": "production"})),
    )
        .into_response())
}

pub async fn change_role(db: &PgPool, operation: &str, id: &str) -> anyhow::Result<()> {
    anyhow::ensure!(
        matches!(operation, "grant" | "revoke") && valid_hash(id),
        "Usage: npm run admin:role -- grant|revoke NARRIVOY_ACCOUNT_ID"
    );
    let granted = operation == "grant";
    let updated = sqlx::query("UPDATE readers SET is_admin=$1 WHERE play_account_id=$2")
        .bind(granted)
        .bind(id)
        .execute(db)
        .await?;
    anyhow::ensure!(
        updated.rows_affected() > 0,
        "No registered Narrivoy account has that ID"
    );
    println!(
        "Administrator access {}.",
        if granted { "granted" } else { "revoked" }
    );
    Ok(())
}
