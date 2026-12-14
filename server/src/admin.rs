use axum::{
    Json, Router,
    extract::{FromRequestParts, State},
    http::{HeaderMap, Method, StatusCode, header, request::Parts},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::rand::{SecureRandom, SystemRandom};
use serde::Serialize;
use serde_json::json;
use sqlx::{PgPool, Row};

use crate::{
    account,
    api::{App, Subject, bearer, valid_hash},
    db::{Error, Result, setting},
    ownership,
};

const SESSION_COOKIE: &str = "__Host-narrivoy-admin";
const SESSION_SECONDS: i64 = 7 * 24 * 60 * 60;

pub struct Administrator(pub String);

impl FromRequestParts<App> for Administrator {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let (reader, is_admin) = if parts.headers.contains_key(header::AUTHORIZATION) {
            let Subject(reader) = Subject::from_request_parts(parts, app).await?;
            let is_admin = account::is_admin(&app.db, &reader).await?;
            (reader, is_admin)
        } else {
            let token = session_token(&parts.headers)
                .ok_or_else(|| Error::http(401, "Sign in to continue"))?;
            if !matches!(parts.method, Method::GET | Method::HEAD) {
                require_session_header(&parts.headers)?;
            }
            sqlx::query_as::<_, (String, bool)>(
                "SELECT reader_id,is_admin FROM admin_sessions JOIN readers ON id=reader_id
                 WHERE token_hash=$1 AND expires_at>now()",
            )
            .bind(ownership::hash(token))
            .fetch_optional(&app.db)
            .await?
            .ok_or_else(|| Error::http(401, "Sign in to continue"))?
        };
        if !is_admin {
            return Err(Error::http(
                403,
                "This Google account does not have administrator access",
            ));
        }
        Ok(Self(reader))
    }
}

fn session_token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find_map(|(name, token)| {
            (name == SESSION_COOKIE
                && token.len() == 43
                && token
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte)))
            .then_some(token)
        })
}

fn session_cookie(token: &str, max_age: i64) -> String {
    format!(
        "{SESSION_COOKIE}={token}; Path=/; Max-Age={max_age}; Secure; HttpOnly; SameSite=Strict"
    )
}

fn require_session_header(headers: &HeaderMap) -> Result<()> {
    // Cross-origin forms cannot add this header, and the API does not enable CORS.
    if !headers
        .get("x-narrivoy-admin")
        .is_some_and(|value| value == "1")
    {
        return Err(Error::http(403, "Missing back-office request header"));
    }
    Ok(())
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/admin/sales/api", get(sales))
        .route("/admin/api/sales", get(sales))
        .route("/admin/auth/profile", post(profile))
        .route(
            "/admin/auth/session",
            get(restore_session).delete(end_session),
        )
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
    let mut tx = app.db.begin().await?;
    let is_admin =
        sqlx::query_scalar::<_, bool>("SELECT is_admin FROM readers WHERE id=$1 FOR UPDATE")
            .bind(&reader)
            .fetch_optional(&mut *tx)
            .await?
            .unwrap_or(false);
    if !is_admin {
        return Ok(profile_response(&reader, false));
    }
    let mut secret = [0; 32];
    SystemRandom::new()
        .fill(&mut secret)
        .map_err(|_| Error::internal("could not generate admin session token"))?;
    let token = URL_SAFE_NO_PAD.encode(secret);
    sqlx::query("DELETE FROM admin_sessions WHERE expires_at<=now() OR token_hash=$1")
        .bind(session_token(&headers).map(ownership::hash))
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO admin_sessions(token_hash, reader_id, expires_at) VALUES ($1, $2, now() + ($3::bigint * interval '1 second'))")
            .bind(ownership::hash(&token))
            .bind(&reader)
            .bind(SESSION_SECONDS)
            .execute(&mut *tx)
            .await?;
    tx.commit().await?;
    let mut response = profile_response(&reader, true);
    response.headers_mut().insert(
        header::SET_COOKIE,
        session_cookie(&token, SESSION_SECONDS)
            .parse()
            .expect("valid session cookie"),
    );
    Ok(response)
}

async fn restore_session(Administrator(reader): Administrator) -> Response {
    profile_response(&reader, true)
}

async fn end_session(State(app): State<App>, headers: HeaderMap) -> Result<Response> {
    require_session_header(&headers)?;
    if let Some(token) = session_token(&headers) {
        sqlx::query("DELETE FROM admin_sessions WHERE token_hash=$1")
            .bind(ownership::hash(token))
            .execute(&app.db)
            .await?;
    }
    Ok((
        [
            (header::SET_COOKIE, session_cookie("", 0)),
            (header::CACHE_CONTROL, "no-store".into()),
        ],
        StatusCode::NO_CONTENT,
    )
        .into_response())
}

fn profile_response(reader: &str, is_admin: bool) -> Response {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "accountId": ownership::hash(reader),
            "isAdmin": is_admin,
        })),
    )
        .into_response()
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

async fn sales(State(app): State<App>, _: Administrator) -> Result<Response> {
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
    let mut tx = db.begin().await?;
    let reader: Option<String> =
        sqlx::query_scalar("UPDATE readers SET is_admin=$1 WHERE play_account_id=$2 RETURNING id")
            .bind(granted)
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
    let reader =
        reader.ok_or_else(|| anyhow::anyhow!("No registered Narrivoy account has that ID"))?;
    if !granted {
        sqlx::query("DELETE FROM admin_sessions WHERE reader_id=$1")
            .bind(reader)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    println!(
        "Administrator access {}.",
        if granted { "granted" } else { "revoked" }
    );
    Ok(())
}
