use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::{
    db::{Error, Result},
    ownership::hash,
    wallet::lock_reader,
};

pub async fn get(db: &PgPool, reader: &str) -> Result<Value> {
    let row = sqlx::query(
        "SELECT f.id,f.name,f.owner_id FROM families f
        JOIN family_members m ON m.family_id=f.id WHERE m.reader_id=$1",
    )
    .bind(reader)
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(json!({"family": null}));
    };
    let id: Uuid = row.get("id");
    let owner: &str = row.get("owner_id");
    let members = sqlx::query(
        "SELECT id,reader_id,display_name FROM family_members
        WHERE family_id=$1 ORDER BY joined_at,id",
    )
    .bind(id)
    .fetch_all(db)
    .await?;
    let members: Vec<_> = members
        .iter()
        .map(|member| {
            let subject: &str = member.get("reader_id");
            json!({"id": member.get::<Uuid,_>("id"), "name": member.get::<&str,_>("display_name"),
            "isYou": subject == reader, "isOwner": subject == owner})
        })
        .collect();
    Ok(
        json!({"family": {"id": id, "name": row.get::<&str,_>("name"),
        "isOwner": owner == reader, "members": members}}),
    )
}

pub async fn create(db: &PgPool, reader: &str, name: &str, display: &str) -> Result<Value> {
    let mut tx = db.begin().await?;
    lock_reader(&mut tx, reader).await?;
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM family_members WHERE reader_id=$1)",
    )
    .bind(reader)
    .fetch_one(&mut *tx)
    .await?
    {
        return Err(Error::http(
            409,
            "Leave your current family before creating another",
        ));
    }
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO families(id,name,owner_id) VALUES($1,$2,$3)")
        .bind(id)
        .bind(name)
        .bind(reader)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO family_members(id,family_id,reader_id,display_name) VALUES($1,$2,$3,$4)",
    )
    .bind(Uuid::new_v4())
    .bind(id)
    .bind(reader)
    .bind(display)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    get(db, reader).await
}

pub async fn invite(db: &PgPool, reader: &str) -> Result<Value> {
    let mut tx = db.begin().await?;
    let id: Uuid = sqlx::query_scalar("SELECT id FROM families WHERE owner_id=$1 FOR UPDATE")
        .bind(reader)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Error::http(403, "Only the family owner can invite members"))?;
    let mut bytes = [0; 18];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| Error::internal("invitation random source failed"))?;
    let code = URL_SAFE_NO_PAD.encode(bytes);
    let expiry: DateTime<Utc> = sqlx::query_scalar(
        "INSERT INTO family_invitations(code_hash,family_id,expires_at)
        VALUES($1,$2,now()+interval '7 days') RETURNING expires_at",
    )
    .bind(hash(&code))
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(json!({"code": code, "expiresAt": crate::db::timestamp(expiry)}))
}

pub async fn join(db: &PgPool, reader: &str, code: &str, display: &str) -> Result<Value> {
    let mut tx = db.begin().await?;
    lock_reader(&mut tx, reader).await?;
    let code = hash(code);
    let invalid = || Error::http(400, "Invitation has expired or has already been used");
    let (id, expiry, used_by): (Uuid, DateTime<Utc>, Option<String>) = sqlx::query_as(
        "SELECT i.family_id,i.expires_at,i.used_by FROM family_invitations i
        JOIN families f ON f.id=i.family_id WHERE code_hash=$1 FOR UPDATE OF i,f",
    )
    .bind(&code)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(invalid)?;
    if expiry <= Utc::now() || used_by.as_deref().is_some_and(|used| used != reader) {
        return Err(invalid());
    }
    let member: Option<Uuid> =
        sqlx::query_scalar("SELECT family_id FROM family_members WHERE reader_id=$1")
            .bind(reader)
            .fetch_optional(&mut *tx)
            .await?;
    if let Some(member) = member {
        if member != id || used_by.as_deref() != Some(reader) {
            return Err(Error::http(
                409,
                "Leave your current family before joining another",
            ));
        }
    } else {
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM family_members WHERE family_id=$1")
                .bind(id)
                .fetch_one(&mut *tx)
                .await?;
        if count >= 6 {
            return Err(Error::http(409, "This family already has six members"));
        }
        sqlx::query(
            "INSERT INTO family_members(id,family_id,reader_id,display_name) VALUES($1,$2,$3,$4)",
        )
        .bind(Uuid::new_v4())
        .bind(id)
        .bind(reader)
        .bind(display)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE family_invitations SET used_by=$2 WHERE code_hash=$1")
            .bind(code)
            .bind(reader)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    get(db, reader).await
}

pub async fn leave(db: &PgPool, reader: &str) -> Result<Value> {
    let mut tx = db.begin().await?;
    lock_reader(&mut tx, reader).await?;
    let family: Option<(Uuid, String)> = sqlx::query_as(
        "SELECT f.id,f.owner_id FROM families f
        JOIN family_members m ON m.family_id=f.id WHERE m.reader_id=$1 FOR UPDATE OF f",
    )
    .bind(reader)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some((id, owner)) = family {
        if owner == reader {
            sqlx::query("DELETE FROM families WHERE id=$1")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        } else {
            sqlx::query("DELETE FROM family_members WHERE reader_id=$1")
                .bind(reader)
                .execute(&mut *tx)
                .await?;
        }
    }
    tx.commit().await?;
    Ok(json!({"family": null}))
}
