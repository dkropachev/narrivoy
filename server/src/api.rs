use std::sync::{Arc, LazyLock};

use axum::{
    Json, Router,
    body::Body,
    extract::{
        DefaultBodyLimit, FromRequestParts, Path, Query, State,
        rejection::{JsonRejection, QueryRejection},
    },
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header, request::Parts},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use tower_http::set_header::SetResponseHeaderLayer;

use crate::{
    account, account_pages, admin, backoffice, commerce,
    db::{Error, Result},
    family,
    google::{Identity, Play},
    ownership,
    packages::Store,
    wallet,
};

#[derive(Clone)]
pub struct App {
    pub db: PgPool,
    pub play: Arc<dyn Play>,
    pub identity: Arc<dyn Identity>,
    pub packages: Store,
    pub android_package: String,
    pub studio_worker: Option<crate::studio_worker::StudioWorker>,
}

pub fn router(app: App) -> Router {
    Router::new()
        .merge(admin::routes())
        .merge(backoffice::routes())
        .route("/health", get(health))
        .route("/catalog", get(catalog))
        .route("/privacy", get(account_pages::privacy))
        .route("/account-deletion", get(account_pages::account_deletion))
        .route("/me", get(me).post(register).delete(delete_account))
        .route("/me/ownership", get(owned))
        .route("/me/wallet", get(get_wallet))
        .route("/me/wallet/credit-packs", post(credit_pack))
        .route("/me/wallet/membership", post(membership))
        .route("/me/book-purchases/restore", post(restore))
        .route("/me/family", get(get_family).post(create_family))
        .route("/me/family/join", post(join_family))
        .route("/me/family/invitations", post(invite))
        .route("/me/family/leave", post(leave))
        .route("/books/{id}/cover", get(cover))
        .route("/books/{id}/claim", post(claim))
        .route("/books/{id}/purchases", post(purchase))
        .route("/books/{id}/redeem", post(redeem))
        .route("/books/{id}/package", get(package))
        .route("/play/notifications", post(notification))
        .fallback(|| async { Error::http(404, "Route not found") })
        .method_not_allowed_fallback(|| async { Error::http(404, "Route not found") })
        .layer(DefaultBodyLimit::max(2 * 1024 * 1024))
        .layer(SetResponseHeaderLayer::overriding(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .layer(SetResponseHeaderLayer::if_not_present(
            HeaderName::from_static("referrer-policy"),
            HeaderValue::from_static("no-referrer"),
        ))
        .with_state(app)
}

fn header_text(headers: &HeaderMap, key: HeaderName) -> Option<&str> {
    headers.get(key).and_then(|header| header.to_str().ok())
}

pub(crate) fn bearer(headers: &HeaderMap) -> &str {
    header_text(headers, header::AUTHORIZATION)
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or_default()
}

pub struct Subject(pub String);

impl FromRequestParts<App> for Subject {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let token = bearer(&parts.headers);
        if token.is_empty() {
            return Err(Error::http(401, "Sign in to continue"));
        }
        Ok(Self(app.identity.reader(token).await?))
    }
}

struct Reader(String);

impl FromRequestParts<App> for Reader {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        let Subject(reader) = Subject::from_request_parts(parts, app).await?;
        account::require(&app.db, &reader).await?;
        Ok(Self(reader))
    }
}

type ApiJson = Result<Json<Value>>;
type Input<T> = std::result::Result<Json<T>, JsonRejection>;
type QueryInput<T> = std::result::Result<Query<T>, QueryRejection>;

fn body<T>(input: Input<T>) -> Result<T> {
    input
        .map(|Json(value)| value)
        .map_err(|error| match error.status() {
            StatusCode::PAYLOAD_TOO_LARGE => Error::http(413, "Request body is too large"),
            StatusCode::UNSUPPORTED_MEDIA_TYPE
                if matches!(error, JsonRejection::MissingJsonContentType(_)) =>
            {
                Error::http(415, "Expected an application/json request body")
            }
            _ => Error::http(400, "Invalid request body"),
        })
}

fn query<T>(input: QueryInput<T>) -> Result<T> {
    input
        .map(|Query(value)| value)
        .map_err(|_| Error::http(400, "Invalid query parameters"))
}

pub fn valid_book_id(id: &str) -> bool {
    static IDENT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,95}$").unwrap());
    IDENT.is_match(id)
}

pub fn valid_hash(sha: &str) -> bool {
    sha.len() == 64
        && sha
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn book_id(id: &str) -> Result<&str> {
    if valid_book_id(id) {
        Ok(id)
    } else {
        Err(Error::http(400, "Invalid book ID"))
    }
}

fn string_size<'a>(value: &'a str, min: usize, max: usize, field: &str) -> Result<&'a str> {
    if (min..=max).contains(&value.encode_utf16().count()) {
        Ok(value)
    } else {
        Err(Error::http(400, format!("Invalid {field}")))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PurchaseInput {
    token: String,
    #[serde(default, deserialize_with = "provided_product")]
    product_id: Option<String>,
}

fn provided_product<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(input).map(Some)
}

impl PurchaseInput {
    fn token(&self) -> Result<&str> {
        string_size(&self.token, 5, 8192, "purchase token")
    }
    fn product(&self) -> Result<Option<&str>> {
        self.product_id
            .as_deref()
            .map(|id| string_size(id, 1, 255, "product ID"))
            .transpose()
    }
}

async fn health(State(app): State<App>) -> ApiJson {
    sqlx::query("SELECT 1").execute(&app.db).await?;
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
struct CatalogQuery {
    language: Option<String>,
}

async fn catalog(State(app): State<App>, input: QueryInput<CatalogQuery>) -> ApiJson {
    let input = query(input)?;
    let lang = input
        .language
        .as_deref()
        .filter(|lang| !lang.is_empty())
        .unwrap_or("en");
    if !matches!(lang, "es" | "en" | "ru") {
        return Err(Error::http(400, "Invalid catalog language"));
    }
    let books = sqlx::query("SELECT b.id,b.metadata,b.version,b.product_id,b.package_sha256,b.package_size,
        b.credit_price,b.membership_included,p.excerpts->$1::text AS excerpt,p.cover_type IS NOT NULL AS has_cover
        FROM books b LEFT JOIN book_catalog_previews p ON p.book_id=b.id AND p.package_sha256=b.package_sha256
        WHERE b.published AND b.metadata->'titles' ? $1 ORDER BY b.id")
        .bind(lang).fetch_all(&app.db).await?;
    let books: Vec<_> = books.iter().map(|book| {
        let metadata: Value = book.get("metadata");
        let titles = &metadata["titles"];
        let mut languages: Vec<_> = titles.as_object().into_iter().flat_map(|titles| titles.keys()).collect();
        // PostgreSQL JSONB orders object keys by length and then by their bytes.
        languages.sort_by(|a, b| a.len().cmp(&b.len()).then(a.cmp(b)));
        json!({"id": book.get::<&str,_>("id"), "title": titles[lang], "author": metadata["author"],
            "classification": metadata["classification"], "languages": languages, "version": book.get::<i32,_>("version"),
            "productId": book.get::<&str,_>("product_id"), "sha256": book.get::<Option<&str>,_>("package_sha256"),
            "size": book.get::<Option<i64>,_>("package_size").unwrap_or(0), "creditPrice": book.get::<i32,_>("credit_price"),
            "membershipIncluded": book.get::<bool,_>("membership_included"), "hasCover": book.get::<bool,_>("has_cover"),
            "excerpt": book.get::<Option<Value>,_>("excerpt")})
    }).collect();
    Ok(Json(json!({"books": books})))
}

#[derive(Deserialize)]
struct CoverQuery {
    sha256: String,
}

async fn cover(
    State(app): State<App>,
    Path(id): Path<String>,
    input: QueryInput<CoverQuery>,
) -> Result<Response> {
    let id = book_id(&id)?;
    let sha = query(input)?.sha256;
    if !valid_hash(&sha) {
        return Err(Error::http(400, "Invalid package checksum"));
    }
    let (kind, bytes): (String, Vec<u8>) = sqlx::query_as(
        "SELECT p.cover_type,p.cover FROM book_catalog_previews p
        JOIN books b ON b.id=p.book_id AND b.package_sha256=p.package_sha256
        WHERE b.id=$1 AND b.published AND p.package_sha256=$2 AND p.cover_type IS NOT NULL",
    )
    .bind(id)
    .bind(sha)
    .fetch_optional(&app.db)
    .await?
    .ok_or_else(|| Error::http(404, "Book cover is unavailable"))?;
    Ok((
        [
            (header::CACHE_CONTROL, "public, max-age=86400".into()),
            (header::CONTENT_TYPE, kind),
        ],
        bytes,
    )
        .into_response())
}

async fn profile(app: &App, reader: &str) -> ApiJson {
    let remaining = ownership::free_remaining(&app.db, reader).await?;
    Ok(Json(json!({
        "accountId": ownership::hash(reader),
        "freeRemaining": remaining,
        "isAdmin": account::is_admin(&app.db, reader).await?,
    })))
}

async fn me(State(app): State<App>, Subject(reader): Subject) -> ApiJson {
    profile(&app, &reader).await
}

async fn register(State(app): State<App>, Subject(reader): Subject) -> ApiJson {
    ownership::ensure_reader(&app.db, &reader).await?;
    profile(&app, &reader).await
}

async fn delete_account(State(app): State<App>, Subject(reader): Subject) -> Result<StatusCode> {
    account::delete(&app.db, &reader).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn owned(State(app): State<App>, Reader(reader): Reader) -> ApiJson {
    ownership::reconcile_family(&app.db, app.play.as_ref(), &reader).await?;
    Ok(Json(
        json!({"bookIds": ownership::owned_book_ids(&app.db, &reader).await?}),
    ))
}

async fn get_wallet(State(app): State<App>, Reader(reader): Reader) -> ApiJson {
    // Wallet balances and access remain readable during Play outages.
    let _ = commerce::reconcile(&app.db, app.play.as_ref(), Some(&reader)).await;
    Ok(Json(commerce::get_wallet(&app.db, &reader).await?))
}

async fn credit_pack(
    State(app): State<App>,
    Reader(reader): Reader,
    input: Input<PurchaseInput>,
) -> ApiJson {
    let input = body(input)?;
    commerce::record_pack(
        &app.db,
        app.play.as_ref(),
        input.token()?,
        input.product()?,
        Some(&reader),
    )
    .await?;
    Ok(Json(commerce::get_wallet(&app.db, &reader).await?))
}

#[derive(Deserialize)]
struct TokenInput {
    token: String,
}

async fn membership(
    State(app): State<App>,
    Reader(reader): Reader,
    input: Input<TokenInput>,
) -> ApiJson {
    let input = body(input)?;
    commerce::record_membership(
        &app.db,
        app.play.as_ref(),
        string_size(&input.token, 5, 8192, "purchase token")?,
        Some(&reader),
    )
    .await?;
    Ok(Json(commerce::get_wallet(&app.db, &reader).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Price {
    credit_price: i64,
}

async fn redeem(
    State(app): State<App>,
    Reader(reader): Reader,
    Path(id): Path<String>,
    input: Input<Price>,
) -> ApiJson {
    let book = book_id(&id)?;
    let price = body(input)?.credit_price;
    if !(1..=9_007_199_254_740_991).contains(&price) {
        return Err(Error::http(400, "Invalid credit price"));
    }
    Ok(Json(commerce::redeem(&app.db, &reader, book, price).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewFamily {
    name: String,
    display_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Invitation {
    code: String,
    display_name: String,
}

async fn get_family(State(app): State<App>, Reader(reader): Reader) -> ApiJson {
    Ok(Json(family::get(&app.db, &reader).await?))
}

async fn create_family(
    State(app): State<App>,
    Reader(reader): Reader,
    input: Input<NewFamily>,
) -> ApiJson {
    let input = body(input)?;
    let name = string_size(input.name.trim(), 1, 60, "family name")?;
    let display = string_size(input.display_name.trim(), 1, 80, "display name")?;
    Ok(Json(family::create(&app.db, &reader, name, display).await?))
}

async fn join_family(
    State(app): State<App>,
    Reader(reader): Reader,
    input: Input<Invitation>,
) -> ApiJson {
    let input = body(input)?;
    let code = input.code.trim();
    if code.len() != 24
        || !code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(Error::http(400, "Invalid invitation code"));
    }
    let display = string_size(input.display_name.trim(), 1, 80, "display name")?;
    Ok(Json(family::join(&app.db, &reader, code, display).await?))
}

async fn invite(State(app): State<App>, Reader(reader): Reader) -> ApiJson {
    Ok(Json(family::invite(&app.db, &reader).await?))
}

async fn leave(State(app): State<App>, Reader(reader): Reader) -> ApiJson {
    Ok(Json(family::leave(&app.db, &reader).await?))
}

async fn claim(State(app): State<App>, Reader(reader): Reader, Path(id): Path<String>) -> ApiJson {
    Ok(Json(
        ownership::claim_free(&app.db, &reader, book_id(&id)?).await?,
    ))
}

async fn restore(
    State(app): State<App>,
    Reader(reader): Reader,
    input: Input<PurchaseInput>,
) -> ApiJson {
    let input = body(input)?;
    let token = input.token()?;
    let product = input
        .product()?
        .ok_or_else(|| Error::http(400, "Invalid product ID"))?;
    let book: Option<String> = sqlx::query_scalar("SELECT id FROM books WHERE product_id=$1")
        .bind(product)
        .fetch_optional(&app.db)
        .await?;
    Ok(Json(match book {
        Some(book) => ownership::record(&app.db, app.play.as_ref(), &reader, &book, token).await?,
        None => json!({"owned": false}),
    }))
}

async fn purchase(
    State(app): State<App>,
    Reader(reader): Reader,
    Path(id): Path<String>,
    input: Input<TokenInput>,
) -> ApiJson {
    let book = book_id(&id)?;
    let input = body(input)?;
    let token = string_size(&input.token, 5, 8192, "purchase token")?;
    Ok(Json(
        ownership::record(&app.db, app.play.as_ref(), &reader, book, token).await?,
    ))
}

fn byte_range(header: &str, size: u64) -> Option<(u64, u64)> {
    let (start, end) = header.strip_prefix("bytes=")?.split_once('-')?;
    if start.is_empty()
        || !start.bytes().all(|byte| byte.is_ascii_digit())
        || !end.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let start = start.parse::<u64>().ok()?;
    if start >= size {
        return None;
    }
    let end = end.parse::<u64>().unwrap_or(u64::MAX).min(size - 1);
    (end >= start).then_some((start, end))
}

async fn package(
    State(app): State<App>,
    Reader(reader): Reader,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response> {
    let book = book_id(&id)?;
    let row = sqlx::query("SELECT package_path,package_size,package_sha256,membership_included FROM books WHERE id=$1 AND published")
        .bind(book).fetch_optional(&app.db).await?.ok_or_else(|| Error::http(404, "Package is not published"))?;
    if !(ownership::owns_book(&app.db, &reader, book).await?
        || (row.get("membership_included") && commerce::access(&app.db, &reader).await?))
    {
        return Err(Error::http(403, "Unlock this book to download it"));
    }
    let path: &str = row.try_get("package_path")?;
    let file = app.packages.open(path).await?;
    let size = file.size();
    let published_size: i64 = row.try_get("package_size")?;
    if u64::try_from(published_size).ok() != Some(size) {
        return Err(Error::http(503, "Published package size mismatch"));
    }
    let etag = format!("\"{}\"", row.try_get::<&str, _>("package_sha256")?);
    let response = Response::builder()
        .header(header::ETAG, &etag)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "private, no-store");
    let response = if header_text(&headers, header::IF_NONE_MATCH) == Some(&etag) {
        response
            .status(StatusCode::NOT_MODIFIED)
            .body(Body::empty())
    } else {
        let response = response.header(header::CONTENT_TYPE, "application/vnd.bluegrain.bookpack");
        let requested = header_text(&headers, header::RANGE).filter(|_| {
            header_text(&headers, header::IF_RANGE)
                .is_none_or(|value| value.is_empty() || value == etag)
        });
        match requested {
            Some(requested) => match byte_range(requested, size) {
                Some((start, end)) => response
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))
                    .header(header::CONTENT_LENGTH, end - start + 1)
                    .body(file.stream(Some((start, end))).await?),
                None => response
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                    .body(Body::empty()),
            },
            None => response
                .header(header::CONTENT_LENGTH, size)
                .body(file.stream(None).await?),
        }
    };
    response.map_err(Error::internal)
}

#[derive(Deserialize)]
struct Envelope {
    message: Message,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    message_id: String,
    data: String,
}

async fn notification(
    State(app): State<App>,
    headers: HeaderMap,
    input: Input<Envelope>,
) -> ApiJson {
    app.identity.notification(bearer(&headers)).await?;
    let message = body(input)?.message;
    string_size(&message.message_id, 0, 256, "message ID")?;
    string_size(&message.data, 0, 65536, "message data")?;
    let already_received: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM notification_receipts WHERE id=$1)")
            .bind(&message.message_id)
            .fetch_one(&app.db)
            .await?;
    if already_received {
        return Ok(Json(json!({"ok": true})));
    }
    let invalid = || Error::http(400, "Invalid notification data");
    let decoded = STANDARD
        .decode(&message.data)
        .or_else(|_| STANDARD_NO_PAD.decode(&message.data))
        .map_err(|_| invalid())?;
    let event: Value = serde_json::from_slice(&decoded).map_err(|_| invalid())?;
    if event["packageName"] != app.android_package {
        return Err(Error::http(400, "Notification package mismatch"));
    }
    let play = app.play.as_ref();
    if let Some(token) = event["subscriptionNotification"]["purchaseToken"]
        .as_str()
        .filter(|t| !t.is_empty())
    {
        commerce::record_membership(&app.db, play, token, None).await?;
    }
    let one_time = &event["oneTimeProductNotification"];
    let voided = &event["voidedPurchaseNotification"];
    if let (Some(token), Some(sku)) = (
        one_time["purchaseToken"].as_str().filter(|t| !t.is_empty()),
        one_time["sku"].as_str(),
    ) && commerce::pack(sku).is_some()
    {
        commerce::record_pack(&app.db, play, token, Some(sku), None).await?;
    }
    if let Some(order) = voided["orderId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .filter(|_| voided["refundType"] == 1)
    {
        wallet::void(&app.db, order).await?;
        if let Some(token) = voided["purchaseToken"].as_str().filter(|t| !t.is_empty()) {
            if voided["productType"] == 1 {
                commerce::record_membership(&app.db, play, token, None).await?;
            } else if voided["productType"] == 2 {
                ownership::revoke(&app.db, token).await?;
            }
        }
    }
    if let Some(token) = one_time["purchaseToken"].as_str().filter(|t| !t.is_empty())
        && let Some((reader, book)) = sqlx::query_as::<_, (String, String)>(
            "SELECT reader_id,book_id FROM purchases WHERE token=$1",
        )
        .bind(token)
        .fetch_optional(&app.db)
        .await?
    {
        ownership::record(&app.db, play, &reader, &book, token).await?;
    }
    sqlx::query("INSERT INTO notification_receipts(id) VALUES($1) ON CONFLICT DO NOTHING")
        .bind(message.message_id)
        .execute(&app.db)
        .await?;
    Ok(Json(json!({"ok": true})))
}
