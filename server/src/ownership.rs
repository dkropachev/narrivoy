use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};

use crate::{
    account,
    db::{Error, Result},
    google::Play,
};

pub fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub async fn ensure_reader(db: &PgPool, id: &str) -> Result<()> {
    let account = hash(id);
    let mut tx = db.begin().await?;
    account::lock(&mut tx, id).await?;
    sqlx::query(
        "WITH registered AS (
        INSERT INTO readers(id,play_account_id,free_claim_limit) VALUES($1,$2,0)
        ON CONFLICT DO NOTHING RETURNING id
    ), backfilled AS (
        UPDATE readers SET play_account_id=$2 WHERE id=$1 AND play_account_id IS NULL
    )
    INSERT INTO credit_grants(order_id,reader_id,amount)
        SELECT $3,id,2 FROM registered WHERE NOT EXISTS (
            SELECT 1 FROM retired_credit_orders WHERE order_hash=encode(sha256(convert_to($3,'UTF8')),'hex')
        )",
    )
    .bind(id)
    .bind(&account)
    .bind(format!("signup:{account}"))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

pub async fn free_remaining(db: &PgPool, reader: &str) -> Result<i32> {
    sqlx::query_scalar(
        "SELECT free_claim_limit -
        (SELECT count(*)::int FROM free_claims WHERE reader_id=readers.id)
        FROM readers WHERE id=$1",
    )
    .bind(reader)
    .fetch_optional(db)
    .await?
    .ok_or_else(account::not_found)
}

pub const FAMILY_READERS: &str = "SELECT $1::text AS reader_id
    UNION SELECT peer.reader_id FROM family_members me
    JOIN family_members peer ON peer.family_id=me.family_id WHERE me.reader_id=$1";
pub const PERMANENT_BOOKS: &str = "SELECT book_id FROM free_claims WHERE reader_id IN (SELECT reader_id FROM eligible)
    UNION SELECT book_id FROM purchases WHERE reader_id IN (SELECT reader_id FROM eligible) AND state='purchased'
    UNION SELECT book_id FROM admin_book_grants WHERE reader_id IN (SELECT reader_id FROM eligible)
    UNION SELECT reference_id AS book_id FROM credit_spends WHERE reader_id IN (SELECT reader_id FROM eligible) AND purpose='book' AND NOT revoked";

pub async fn owned_book_ids(db: &PgPool, reader: &str) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "WITH eligible AS ({FAMILY_READERS}) {PERMANENT_BOOKS}"
    )))
    .bind(reader)
    .fetch_all(db)
    .await?)
}

pub async fn owns_book<'a>(
    db: impl sqlx::PgExecutor<'a>,
    reader: &str,
    book: &str,
) -> Result<bool> {
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "WITH eligible AS ({FAMILY_READERS}) SELECT EXISTS
        (SELECT 1 FROM ({PERMANENT_BOOKS}) owned WHERE book_id=$2)"
    )))
    .bind(reader)
    .bind(book)
    .fetch_one(db)
    .await?)
}

pub async fn reconcile_family(db: &PgPool, play: &dyn Play, reader: &str) -> Result<()> {
    let readers: Vec<String> = sqlx::query_scalar(FAMILY_READERS)
        .bind(reader)
        .fetch_all(db)
        .await?;
    for reader in readers {
        reconcile(db, play, Some(&reader)).await?;
    }
    Ok(())
}

pub async fn grant_admin_book(db: &mut sqlx::PgConnection, reader: &str, book: &str) -> Result<()> {
    sqlx::query(
        "INSERT INTO admin_book_grants(reader_id,book_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
    )
    .bind(reader)
    .bind(book)
    .execute(db)
    .await?;
    Ok(())
}

pub async fn claim_free(db: &PgPool, reader: &str, book: &str) -> Result<Value> {
    let mut tx = db.begin().await?;
    let (limit, admin): (i16, bool) =
        sqlx::query_as("SELECT free_claim_limit,is_admin FROM readers WHERE id=$1 FOR UPDATE")
            .bind(reader)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(account::not_found)?;
    if sqlx::query_scalar::<_, String>("SELECT id FROM books WHERE id=$1 AND published")
        .bind(book)
        .fetch_optional(&mut *tx)
        .await?
        .is_none()
    {
        return Err(Error::http(404, "Book is not published"));
    }
    let slots: Vec<i16> = sqlx::query_scalar("SELECT slot FROM free_claims WHERE reader_id=$1")
        .bind(reader)
        .fetch_all(&mut *tx)
        .await?;
    let mut remaining = limit - slots.len() as i16;
    if admin {
        grant_admin_book(&mut tx, reader, book).await?;
    } else if !owns_book(&mut *tx, reader, book).await? {
        if remaining <= 0 {
            return Err(Error::http(402, "No free book claims available"));
        }
        let slot = (1..=3)
            .find(|slot| !slots.contains(slot))
            .expect("unused claim slot");
        sqlx::query("INSERT INTO free_claims(reader_id,book_id,slot) VALUES($1,$2,$3)")
            .bind(reader)
            .bind(book)
            .bind(slot)
            .execute(&mut *tx)
            .await?;
        remaining -= 1;
    }
    tx.commit().await?;
    Ok(json!({"owned": true, "freeRemaining": remaining}))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PurchaseState {
    Purchased,
    Revoked,
    Pending,
}

impl PurchaseState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Purchased => "purchased",
            Self::Revoked => "revoked",
            Self::Pending => "pending",
        }
    }

    pub fn from_play(state: Option<i64>) -> Option<Self> {
        match state {
            Some(0) => Some(Self::Purchased),
            Some(1) => Some(Self::Revoked),
            Some(2) => Some(Self::Pending),
            _ => None,
        }
    }
}

pub struct Purchase {
    pub state: PurchaseState,
    pub account: Option<String>,
    pub acknowledged: bool,
}

pub async fn lock_purchase(db: &mut sqlx::PgConnection, token: &str) -> Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(token)
        .execute(db)
        .await?;
    Ok(())
}

pub async fn record(
    db: &PgPool,
    play: &dyn Play,
    reader: &str,
    book: &str,
    token: &str,
) -> Result<Value> {
    let mut tx = db.begin().await?;
    lock_purchase(&mut tx, token).await?;
    let old = sqlx::query("SELECT reader_id,book_id,state FROM purchases WHERE token=$1")
        .bind(token)
        .fetch_optional(&mut *tx)
        .await?;
    if old.as_ref().is_some_and(|row| {
        row.get::<&str, _>("reader_id") != reader || row.get::<&str, _>("book_id") != book
    }) {
        return Err(Error::http(
            409,
            "Purchase belongs to another reader or book",
        ));
    }
    let product: String = sqlx::query_scalar("SELECT product_id FROM books WHERE id=$1")
        .bind(book)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Error::http(404, "Unknown book"))?;
    let verified = play.verify(&product, token).await?;
    if verified.account.as_deref() != Some(&hash(reader)) {
        return Err(Error::http(403, "Purchase account does not match reader"));
    }
    let state = if old
        .as_ref()
        .is_some_and(|row| row.get::<&str, _>("state") == "revoked")
    {
        PurchaseState::Revoked
    } else {
        verified.state
    };
    sqlx::query("INSERT INTO purchases(token,reader_id,book_id,state,acknowledged) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(token) DO UPDATE SET state=excluded.state,acknowledged=excluded.acknowledged,checked_at=now()")
        .bind(token).bind(reader).bind(book).bind(state.as_str()).bind(verified.acknowledged)
        .execute(&mut *tx).await?;
    tx.commit().await?;
    if state == PurchaseState::Purchased && !verified.acknowledged {
        play.acknowledge(&product, token).await?;
        sqlx::query("UPDATE purchases SET acknowledged=true WHERE token=$1")
            .bind(token)
            .execute(db)
            .await?;
    }
    Ok(json!({"state": state.as_str(), "owned": state == PurchaseState::Purchased}))
}

pub async fn reconcile(db: &PgPool, play: &dyn Play, reader: Option<&str>) -> Result<()> {
    let rows = sqlx::query_as::<_, (String, String, String)>(
        "SELECT reader_id,book_id,token FROM purchases
        WHERE state<>'revoked' AND ($1::text IS NULL OR reader_id=$1)",
    )
    .bind(reader)
    .fetch_all(db)
    .await?;
    for (reader, book, token) in rows {
        record(db, play, &reader, &book, &token).await?;
    }
    Ok(())
}

pub async fn revoke(db: &PgPool, token: &str) -> Result<()> {
    let mut tx = db.begin().await?;
    lock_purchase(&mut tx, token).await?;
    sqlx::query(
        "UPDATE purchases SET state='revoked',checked_at=now() WHERE token=$1 AND state<>'revoked'",
    )
    .bind(token)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}
