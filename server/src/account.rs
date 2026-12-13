use sqlx::{PgConnection, PgPool};

use crate::db::{Error, Result};

pub fn not_found() -> Error {
    Error::http(404, "Narrivoy account not found")
}

pub async fn require(db: &PgPool, reader: &str) -> Result<()> {
    let exists = sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM readers WHERE id=$1)")
        .bind(reader)
        .fetch_one(db)
        .await?;
    if !exists {
        return Err(not_found());
    }
    Ok(())
}

pub async fn is_admin<'a>(db: impl sqlx::PgExecutor<'a>, reader: &str) -> Result<bool> {
    let admin = sqlx::query_scalar::<_, bool>("SELECT is_admin FROM readers WHERE id=$1")
        .bind(reader)
        .fetch_optional(db)
        .await?;
    Ok(admin.unwrap_or(false))
}

pub async fn lock(db: &mut PgConnection, reader: &str) -> Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,2))")
        .bind(reader)
        .execute(db)
        .await?;
    Ok(())
}

pub async fn delete(db: &PgPool, reader: &str) -> Result<()> {
    let mut tx = db.begin().await?;
    lock(&mut tx, reader).await?;
    let found = sqlx::query_scalar::<_, String>("SELECT id FROM readers WHERE id=$1 FOR UPDATE")
        .bind(reader)
        .fetch_optional(&mut *tx)
        .await?
        .is_some();
    if found {
        for statement in [
            "INSERT INTO retired_credit_orders(order_hash)
                SELECT encode(sha256(convert_to(order_id,'UTF8')),'hex') FROM credit_grants
                WHERE reader_id=$1 ON CONFLICT DO NOTHING",
            "DELETE FROM credit_allocations WHERE
                spend_id IN (SELECT id FROM credit_spends WHERE reader_id=$1)
                OR order_id IN (SELECT order_id FROM credit_grants WHERE reader_id=$1)",
            "DELETE FROM credit_spends WHERE reader_id=$1",
            "DELETE FROM credit_grants WHERE reader_id=$1",
            "DELETE FROM memberships WHERE reader_id=$1",
            "DELETE FROM credit_pack_purchases WHERE reader_id=$1",
            "DELETE FROM purchases WHERE reader_id=$1",
            "DELETE FROM free_claims WHERE reader_id=$1",
            "DELETE FROM families WHERE owner_id=$1",
            "DELETE FROM family_members WHERE reader_id=$1",
            "DELETE FROM family_invitations WHERE used_by=$1",
            // Administrator grants are removed by the reader foreign key.
            "DELETE FROM readers WHERE id=$1",
        ] {
            sqlx::query(statement)
                .bind(reader)
                .execute(&mut *tx)
                .await?;
        }
    }
    tx.commit().await?;
    Ok(())
}
