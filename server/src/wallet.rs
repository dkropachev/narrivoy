use sqlx::{PgConnection, PgPool};

use crate::db::{Error, Result};

pub async fn lock_reader(db: &mut PgConnection, reader: &str) -> Result<()> {
    sqlx::query("SELECT id FROM readers WHERE id=$1 FOR UPDATE")
        .bind(reader)
        .execute(db)
        .await?;
    Ok(())
}

const REMAINING_CREDITS: &str = "SELECT g.order_id, g.amount - COALESCE((
    SELECT SUM(a.amount) FROM credit_allocations a JOIN credit_spends s ON s.id=a.spend_id
    WHERE a.order_id=g.order_id AND NOT s.revoked
), 0) AS remaining FROM credit_grants g WHERE g.reader_id=$1 AND NOT g.revoked";

pub async fn balance<'a>(db: impl sqlx::PgExecutor<'a>, reader: &str) -> Result<i64> {
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT COALESCE(SUM(remaining),0)::bigint
        FROM ({REMAINING_CREDITS}) grants"
    )))
    .bind(reader)
    .fetch_one(db)
    .await?)
}

// Callers hold the reader lock and commit the spend and entitlement together.
pub async fn spend(db: &mut PgConnection, reader: &str, book: &str, amount: i32) -> Result<()> {
    let grants: Vec<(String, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{REMAINING_CREDITS} ORDER BY g.created_at,g.order_id"
    )))
    .bind(reader)
    .fetch_all(&mut *db)
    .await?;
    let mut needed = i64::from(amount);
    if grants.iter().map(|(_, remaining)| remaining).sum::<i64>() < needed {
        return Err(Error::http(
            402,
            "You need more credits to complete this purchase",
        ));
    }
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO credit_spends(reader_id,purpose,reference_id,amount)
        VALUES($1,'book',$2,$3) RETURNING id",
    )
    .bind(reader)
    .bind(book)
    .bind(amount)
    .fetch_one(&mut *db)
    .await?;
    for (order, remaining) in grants {
        let used = needed.min(remaining);
        if used > 0 {
            sqlx::query(
                "INSERT INTO credit_allocations(spend_id,order_id,amount) VALUES($1,$2,$3)",
            )
            .bind(id)
            .bind(order)
            .bind(used as i32)
            .execute(&mut *db)
            .await?;
            needed -= used;
        }
        if needed == 0 {
            break;
        }
    }
    Ok(())
}

async fn lock_order(db: &mut PgConnection, order: &str) -> Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))")
        .bind(order)
        .execute(db)
        .await?;
    Ok(())
}

pub async fn grant(db: &PgPool, reader: &str, order: &str, amount: i32) -> Result<()> {
    let mut tx = db.begin().await?;
    lock_order(&mut tx, order).await?;
    lock_reader(&mut tx, reader).await?;
    sqlx::query(
        "INSERT INTO credit_grants(order_id,reader_id,amount)
        SELECT $1,$2,$3 WHERE NOT EXISTS(SELECT 1 FROM voided_credit_orders WHERE order_id=$1)
        AND NOT EXISTS(SELECT 1 FROM retired_credit_orders WHERE order_hash=encode(sha256(convert_to($1,'UTF8')),'hex'))
        ON CONFLICT DO NOTHING",
    )
    .bind(order)
    .bind(reader)
    .bind(amount)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

pub async fn void(db: &PgPool, order: &str) -> Result<()> {
    let mut tx = db.begin().await?;
    lock_order(&mut tx, order).await?;
    sqlx::query("INSERT INTO voided_credit_orders(order_id) VALUES($1) ON CONFLICT DO NOTHING")
        .bind(order)
        .execute(&mut *tx)
        .await?;
    if let Some(reader) =
        sqlx::query_scalar::<_, String>("SELECT reader_id FROM credit_grants WHERE order_id=$1")
            .bind(order)
            .fetch_optional(&mut *tx)
            .await?
    {
        lock_reader(&mut tx, &reader).await?;
        sqlx::query("UPDATE credit_grants SET revoked=true WHERE order_id=$1")
            .bind(order)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE credit_spends SET revoked=true WHERE id IN
            (SELECT spend_id FROM credit_allocations WHERE order_id=$1)",
        )
        .bind(order)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}
