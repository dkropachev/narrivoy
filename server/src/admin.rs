use std::sync::LazyLock;

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderName, header},
    response::{IntoResponse, Response},
    routing::get,
};
use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};

use crate::{
    account,
    api::{App, Subject, valid_hash},
    db::{Error, Result, setting},
};

const CSP: &str = concat!(
    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; ",
    "script-src 'self' https://accounts.google.com/gsi/client; ",
    "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; ",
    "connect-src 'self' https://accounts.google.com/gsi/; frame-src https://accounts.google.com/gsi/; ",
    "img-src 'self' data: blob:; media-src blob:; manifest-src 'self'",
);

pub fn routes() -> Router<App> {
    Router::new()
        .route("/admin/auth/config", get(config))
        .route("/admin/sales/api", get(sales))
        .route(
            "/admin/sales/",
            get(|| async {
                asset(
                    "text/html; charset=utf-8",
                    include_str!("../admin/index.html"),
                )
            }),
        )
        .route(
            "/admin/sales/style.css",
            get(|| async {
                asset(
                    "text/css; charset=utf-8",
                    include_str!("../admin/style.css"),
                )
            }),
        )
        .route(
            "/admin/sales/app.js",
            get(|| async {
                asset(
                    "text/javascript; charset=utf-8",
                    include_str!("../admin/app.js"),
                )
            }),
        )
        .route(
            "/admin/auth.js",
            get(|| async {
                asset(
                    "text/javascript; charset=utf-8",
                    include_str!("../admin/auth.js"),
                )
            }),
        )
}

fn asset(content_type: &'static str, body: &'static str) -> Response {
    (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "no-store"),
            (header::CONTENT_SECURITY_POLICY, CSP),
            (header::REFERRER_POLICY, "strict-origin-when-cross-origin"),
            (
                HeaderName::from_static("cross-origin-opener-policy"),
                "same-origin-allow-popups",
            ),
        ],
        body,
    )
        .into_response()
}

async fn config() -> ([(HeaderName, &'static str); 1], Json<Value>) {
    static CLIENT_ID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$").unwrap());
    let id = setting("GOOGLE_CLIENT_ID", "");
    let client_id = CLIENT_ID.is_match(&id).then_some(id);
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"clientId": client_id, "localStudio": false})),
    )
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
        Json(json!({"books": books})),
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
