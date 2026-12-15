use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderName, header},
    response::{IntoResponse, Redirect, Response},
    routing::get,
};
use serde_json::json;

use crate::{
    admin::Administrator,
    api::App,
    db::{Error, Result, setting},
    studio_worker,
};

const CSP: &str = concat!(
    "default-src 'none'; base-uri 'none'; form-action 'none'; ",
    "script-src 'self' https://accounts.google.com/gsi/client; ",
    "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; ",
    "connect-src 'self' https://accounts.google.com/gsi/; frame-src 'self' https://accounts.google.com/gsi/; ",
    "img-src 'self' data: blob:; font-src 'self'; media-src blob:; manifest-src 'self'",
);

pub fn routes() -> Router<App> {
    Router::new()
        .route("/admin", get(|| async { Redirect::to("/admin/") }))
        .route("/admin/", get(index))
        .route("/admin/review-studio/", get(review_index))
        .route("/admin/review-studio/{asset}", get(review_asset))
        .route("/admin/auth/config", get(config))
        .route("/admin/api/onboarding/submissions", get(submissions))
        .route(
            "/admin/api/{*path}",
            get(studio_worker::forward)
                .post(studio_worker::forward)
                .put(studio_worker::forward),
        )
        .route("/admin/{asset}", get(asset))
        .route(
            "/admin/onboarding.html",
            get(|| async { Redirect::to("/admin/#onboarding") }),
        )
        .route(
            "/admin/sales",
            get(|| async { Redirect::to("/admin/#sales") }),
        )
        .route(
            "/admin/sales/",
            get(|| async { Redirect::to("/admin/#sales") }),
        )
}

async fn index() -> Response {
    page(
        "text/html; charset=utf-8",
        include_bytes!("../../generation/admin/index.html"),
    )
}

async fn config() -> impl IntoResponse {
    let client_id = setting("GOOGLE_CLIENT_ID", "");
    let client_id = (!client_id.is_empty()).then_some(client_id);
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"clientId": client_id, "hosted": true})),
    )
}

async fn submissions(State(app): State<App>, _: Administrator) -> Result<Response> {
    let books: serde_json::Value = sqlx::query_scalar(
        "SELECT COALESCE(jsonb_agg(source || jsonb_build_object(
         'id', book_id, 'runId', run_id, 'milestones', milestones, 'observedAt', observed_at,
         'stage', CASE WHEN books.published THEN 'published' ELSE stage END)
         ORDER BY source->>'title', book_id), '[]'::jsonb)
         FROM onboarding_submissions LEFT JOIN books ON books.id=book_id",
    )
    .fetch_one(&app.db)
    .await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "books": books })),
    )
        .into_response())
}

fn page(content_type: &'static str, body: &'static [u8]) -> Response {
    admin_page(content_type, body, false)
}

fn admin_page(content_type: &'static str, body: &'static [u8], embedded: bool) -> Response {
    let ancestors = if embedded { "'self'" } else { "'none'" };
    (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "no-store"),
            (
                header::CONTENT_SECURITY_POLICY,
                &*format!("{CSP}; frame-ancestors {ancestors}"),
            ),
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

async fn review_index() -> Response {
    admin_page(
        "text/html; charset=utf-8",
        include_bytes!("../../generation/onboarding/index.html"),
        true,
    )
}

async fn review_asset(Path(name): Path<String>) -> Result<Response> {
    Ok(match name.as_str() {
        "app.js" => page(
            "text/javascript; charset=utf-8",
            include_bytes!("../../generation/onboarding/app.js"),
        ),
        "style.css" => page(
            "text/css; charset=utf-8",
            include_bytes!("../../generation/onboarding/style.css"),
        ),
        "icon.png" => page(
            "image/png",
            include_bytes!("../../generation/onboarding/icon.png"),
        ),
        _ => return Err(Error::http(404, "Page not found")),
    })
}

async fn asset(Path(name): Path<String>) -> Result<Response> {
    let response = match name.as_str() {
        "reader-preview.html" => page(
            "text/html; charset=utf-8",
            include_bytes!("../../generation/admin/reader-preview.html"),
        ),
        "reader-preview.js" => page(
            "text/javascript; charset=utf-8",
            include_bytes!("../../generation/admin/reader-preview.js"),
        ),
        "reader-preview.css" => page(
            "text/css; charset=utf-8",
            include_bytes!("../../generation/admin/reader-preview.css"),
        ),
        "ui.js" => page(
            "text/javascript; charset=utf-8",
            include_bytes!("../../generation/admin/ui.js"),
        ),
        "catalog.js" => page(
            "text/javascript; charset=utf-8",
            include_bytes!("../../generation/admin/catalog.js"),
        ),
        "progress.js" => page(
            "text/javascript; charset=utf-8",
            include_bytes!("../../generation/admin/progress.js"),
        ),
        "hanken.woff2" => page(
            "font/woff2",
            include_bytes!("../../generation/admin/hanken.woff2"),
        ),
        "Hanken-OFL.txt" => page(
            "text/plain; charset=utf-8",
            include_bytes!("../../generation/admin/Hanken-OFL.txt"),
        ),
        "app.js" => page(
            "text/javascript; charset=utf-8",
            include_bytes!("../../generation/admin/app.js"),
        ),
        "auth.js" => page(
            "text/javascript; charset=utf-8",
            include_bytes!("../../generation/admin/auth.js"),
        ),
        "codex-panel.js" => page(
            "text/javascript; charset=utf-8",
            include_bytes!("../../generation/admin/codex-panel.js"),
        ),
        "library.js" => page(
            "text/javascript; charset=utf-8",
            include_bytes!("../../generation/admin/library.js"),
        ),
        "narrivoy-icon-180.png" => page(
            "image/png",
            include_bytes!("../../generation/admin/narrivoy-icon-180.png"),
        ),
        "narrivoy-icon-192.png" => page(
            "image/png",
            include_bytes!("../../generation/admin/narrivoy-icon-192.png"),
        ),
        "narrivoy-icon-512.png" => page(
            "image/png",
            include_bytes!("../../generation/admin/narrivoy-icon-512.png"),
        ),
        "narrivoy-icon.png" => page(
            "image/png",
            include_bytes!("../../generation/admin/narrivoy-icon.png"),
        ),
        "onboarding.css" => page(
            "text/css; charset=utf-8",
            include_bytes!("../../generation/admin/onboarding.css"),
        ),
        "onboarding.js" => page(
            "text/javascript; charset=utf-8",
            include_bytes!("../../generation/admin/onboarding.js"),
        ),
        "sales.css" => page(
            "text/css; charset=utf-8",
            include_bytes!("../../generation/admin/sales.css"),
        ),
        "sales.js" => page(
            "text/javascript; charset=utf-8",
            include_bytes!("../../generation/admin/sales.js"),
        ),
        "site.webmanifest" => page(
            "application/manifest+json",
            include_bytes!("../../generation/admin/site.webmanifest"),
        ),
        "style.css" => page(
            "text/css; charset=utf-8",
            include_bytes!("../../generation/admin/style.css"),
        ),
        _ => return Err(Error::http(404, "Route not found")),
    };
    Ok(response)
}
