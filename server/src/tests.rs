use std::{
    future::Future,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode, header},
    response::Response,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{TimeDelta, Utc};
use serde_json::{Value, json};
use sqlx::{PgPool, postgres::PgPoolOptions};
use tempfile::TempDir;
use tower::ServiceExt;
use uuid::Uuid;

use crate::{
    api::{App, router},
    bookpack::{Publication, Validated},
    commerce::{CreditReceipt, MembershipOrder, MembershipReceipt},
    db::{Error, Result},
    google::{Identity, Play, subscription_receipt},
    jobs,
    ownership::{Purchase, PurchaseState, hash},
    packages::Store,
};

#[derive(Default)]
struct MockPlay {
    purchase: Mutex<Option<(String, PurchaseState, bool)>>,
    pack: Mutex<Option<(String, PurchaseState, bool, bool)>>,
    subscriptions: Mutex<std::collections::HashMap<String, Value>>,
    order_checks: Mutex<Vec<Vec<String>>>,
    acknowledgements: Mutex<usize>,
    voided_pages: Mutex<std::collections::VecDeque<(&'static str, Result<Value>)>>,
}

#[async_trait]
impl Identity for MockPlay {
    async fn reader(&self, token: &str) -> Result<String> {
        Ok(token.into())
    }

    async fn notification(&self, token: &str) -> Result<()> {
        if token == "test-pubsub" {
            Ok(())
        } else {
            Err(Error::http(401, "Invalid notification identity"))
        }
    }
}

#[async_trait]
impl Play for MockPlay {
    async fn voided_purchases(&self, _: i64, _: i64, page: Option<&str>) -> Result<Value> {
        let (expected_page, reply) = self.voided_pages.lock().unwrap().pop_front().unwrap();
        assert_eq!(expected_page, page.unwrap_or(""));
        reply
    }

    async fn verify(&self, _: &str, _: &str) -> Result<Purchase> {
        let purchase = self.purchase.lock().unwrap();
        let (reader, state, _) = purchase.as_ref().expect("mock purchase configured");
        Ok(Purchase {
            state: *state,
            account: Some(hash(reader)),
            acknowledged: false,
        })
    }

    async fn acknowledge(&self, _: &str, _: &str) -> Result<()> {
        *self.acknowledgements.lock().unwrap() += 1;
        if self.purchase.lock().unwrap().as_ref().unwrap().2 {
            return Err(Error::http(503, "Temporary acknowledgement failure"));
        }
        Ok(())
    }

    async fn credit_receipt(&self, _: &str, token: &str) -> Result<CreditReceipt> {
        let pack = self.pack.lock().unwrap();
        let (reader, state, consumed, _) = pack.as_ref().expect("mock credit pack configured");
        Ok(CreditReceipt {
            state: *state,
            account: Some(hash(reader)),
            order: Some(format!("{token}-order")),
            consumed: *consumed,
        })
    }

    async fn consume(&self, _: &str, _: &str) -> Result<()> {
        let mut pack = self.pack.lock().unwrap();
        let (_, _, consumed, fail) = pack.as_mut().unwrap();
        if *fail {
            return Err(Error::http(503, "Temporary consumption failure"));
        }
        *consumed = true;
        Ok(())
    }

    async fn membership_receipt(&self, token: &str) -> Result<MembershipReceipt> {
        subscription_receipt(&self.subscriptions.lock().unwrap()[token])
    }

    async fn membership_orders(
        &self,
        _: &str,
        _: &str,
        orders: &[String],
    ) -> Result<Vec<MembershipOrder>> {
        self.order_checks.lock().unwrap().push(orders.to_vec());
        Ok(orders
            .iter()
            .map(|id| MembershipOrder {
                id: id.clone(),
                paid: true,
                voided: false,
            })
            .collect())
    }

    async fn acknowledge_membership(&self, _: &str, _: &str) -> Result<()> {
        *self.acknowledgements.lock().unwrap() += 1;
        Ok(())
    }
}

fn app(db: PgPool, root: &TempDir, play: Arc<MockPlay>) -> Router {
    router(App {
        db,
        play: play.clone(),
        identity: play,
        packages: Store::Local(root.path().into()),
        android_package: "com.bluegrain.narrivoy".into(),
        studio_worker: None,
    })
}

async fn request(
    app: &Router,
    method: Method,
    url: &str,
    reader: Option<&str>,
    payload: Option<Value>,
    headers: &[(&str, &str)],
) -> Response {
    let mut request = Request::builder().method(method).uri(url);
    if let Some(token) = reader {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let body = match payload {
        Some(payload) => {
            request = request.header(header::CONTENT_TYPE, "application/json");
            Body::from(payload.to_string())
        }
        None => Body::empty(),
    };
    app.clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap()
}

async fn json_body(response: Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap()
}

async fn get(app: &Router, url: &str, reader: &str) -> Response {
    request(app, Method::GET, url, Some(reader), None, &[]).await
}

async fn post(app: &Router, url: &str, reader: &str, payload: Value) -> Response {
    request(app, Method::POST, url, Some(reader), Some(payload), &[]).await
}

async fn assert_json(response: Response, expected: StatusCode) -> Value {
    let status = response.status();
    let body = json_body(response).await;
    assert_eq!(status, expected, "{body}");
    body
}

#[tokio::test]
async fn reader_serves_one_backoffice_and_requires_identity() {
    let db = PgPoolOptions::new()
        .connect_lazy("postgres://localhost/books")
        .unwrap();
    let root = TempDir::new().unwrap();
    let app = app(db, &root, Arc::default());
    for (method, url, status) in [
        (Method::GET, "/admin/no-such-asset", 404),
        (Method::GET, "/admin/api/books", 401),
        (Method::GET, "/admin/onboarding.html", 303),
        (Method::GET, "/admin/api/onboarding", 401),
        (Method::GET, "/admin/api/onboarding/submissions", 401),
        (Method::GET, "/admin/sales/", 303),
        (Method::GET, "/admin/sales/api", 401),
        (Method::GET, "/admin/api/sales", 401),
        (Method::POST, "/admin/auth/profile", 401),
        (Method::GET, "/admin/auth/session", 401),
        (Method::POST, "/admin/api/books/test-book/generate", 401),
        (Method::PUT, "/admin/api/books/test-book/scenes", 401),
        (Method::GET, "/me", 401),
        (Method::GET, "/books/test-book/package", 401),
        (Method::GET, "/catalog?language=de", 400),
    ] {
        let response = request(&app, method, url, None, None, &[]).await;
        assert_eq!(response.status().as_u16(), status);
        assert_eq!(
            response.headers()[header::X_CONTENT_TYPE_OPTIONS],
            "nosniff"
        );
        assert_eq!(response.headers()["referrer-policy"], "no-referrer");
    }
    let html = request(&app, Method::GET, "/admin/", None, None, &[]).await;
    assert_eq!(html.status(), StatusCode::OK);
    assert_eq!(html.headers()[header::CACHE_CONTROL], "no-store");
    assert!(
        html.headers()[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap()
            .contains("frame-ancestors 'none'")
    );
    let html = to_bytes(html.into_body(), 32 * 1024).await.unwrap();
    assert!(
        std::str::from_utf8(&html)
            .unwrap()
            .contains("<title>Narrivoy back office</title>")
    );
    let redirect = request(&app, Method::GET, "/admin/sales/", None, None, &[]).await;
    assert_eq!(redirect.headers()[header::LOCATION], "/admin/#sales");
    let script = request(&app, Method::GET, "/admin/app.js", None, None, &[]).await;
    assert_eq!(
        script.headers()[header::CONTENT_TYPE],
        "text/javascript; charset=utf-8"
    );
}

#[tokio::test]
async fn local_storage_streams_ranges_and_rejects_paths_outside_root() {
    let root = TempDir::new().unwrap();
    tokio::fs::write(root.path().join("test.bookpack"), b"0123456789")
        .await
        .unwrap();
    let storage = Store::Local(root.path().into());
    let file = storage.open("test.bookpack").await.unwrap();
    assert_eq!(file.size(), 10);
    assert_eq!(
        to_bytes(file.stream(Some((3, 6))).await.unwrap(), 10)
            .await
            .unwrap(),
        "3456"
    );
    assert!(storage.open("../secret").await.is_err());
    #[cfg(unix)]
    {
        let outside = tempfile::NamedTempFile::new().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("link")).unwrap();
        assert!(storage.open("link").await.is_err());
    }
}

async fn with_postgres<F, Fut>(test: F)
where
    F: FnOnce(PgPool) -> Fut,
    Fut: Future<Output = ()> + Send + 'static,
{
    let url = std::env::var("TEST_DATABASE_URL")
        .or_else(|_| std::env::var("DATABASE_URL"))
        .unwrap_or_else(|_| "postgres://books:books@localhost:55432/books".into());
    let admin = PgPool::connect(&url)
        .await
        .expect("connect to the test database");
    let schema = format!("reader_test_{}", Uuid::new_v4().simple());
    sqlx::query(sqlx::AssertSqlSafe(format!("CREATE SCHEMA {schema}")))
        .execute(&admin)
        .await
        .unwrap();
    let isolated = schema.clone();
    let db = PgPoolOptions::new()
        .max_connections(5)
        .after_connect(move |db, _| {
            let isolated = isolated.clone();
            Box::pin(async move {
                sqlx::query("SELECT set_config('search_path',$1,false)")
                    .bind(isolated)
                    .execute(db)
                    .await?;
                Ok(())
            })
        })
        .connect(&url)
        .await
        .unwrap();
    jobs::migrate(&db).await.unwrap();
    let outcome = tokio::spawn(test(db.clone())).await;
    db.close().await;
    sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
        .execute(&admin)
        .await
        .unwrap();
    outcome.unwrap();
}

async fn existing_reader(db: &PgPool, reader: &str) {
    sqlx::query("INSERT INTO readers(id) VALUES($1)")
        .bind(reader)
        .execute(db)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires PostgreSQL"]
async fn postgres_backoffice_submissions_are_seeded_and_admin_only() {
    with_postgres(|db| async move {
        let root = TempDir::new().unwrap();
        let app = app(db.clone(), &root, Arc::default());
        crate::ownership::ensure_reader(&db, "catalog-admin")
            .await
            .unwrap();
        crate::admin::change_role(&db, "grant", &hash("catalog-admin"))
            .await
            .unwrap();
        jobs::migrate(&db).await.unwrap();

        let url = "/admin/api/onboarding/submissions";
        let response = request(&app, Method::GET, url, Some("regular-reader"), None, &[]).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let body = assert_json(get(&app, url, "catalog-admin").await, StatusCode::OK).await;
        let books = body["books"].as_array().unwrap();
        assert_eq!(books.len(), 140);
        assert!(books.iter().any(|book| book["title"] == "I Like to Read!"));
        let peter = books.iter().find(|book| book["id"] == "04-07-b03").unwrap();
        let milestones = peter["milestones"].as_object().unwrap();
        assert_eq!(milestones.len(), 10);
        assert_eq!(
            milestones
                .values()
                .filter(|checkpoint| checkpoint["state"] == "done")
                .count(),
            2
        );
        assert_eq!(milestones["plan"]["state"], "blocked");
        assert_eq!(
            books
                .iter()
                .filter(|book| book["stage"] == "blocked")
                .count(),
            5
        );
        assert_eq!(
            books
                .iter()
                .filter(|book| book["readers"] == "Boys / men")
                .count(),
            70
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "requires PostgreSQL"]
async fn postgres_hosted_admin_session_lifecycle() {
    with_postgres(|db| async move {
        let root = TempDir::new().unwrap();
        let app = app(db.clone(), &root, Arc::default());
        let profile = "/admin/auth/profile";
        let session = "/admin/auth/session";
        let sales = "/admin/api/sales";
        let reader = "session-admin";
        let regular = request(&app, Method::POST, profile, Some(reader), None, &[]).await;
        assert!(!regular.headers().contains_key(header::SET_COOKIE));
        assert_eq!(json_body(regular).await["isAdmin"], false);
        crate::admin::change_role(&db, "grant", &hash(reader))
            .await
            .unwrap();

        let sign_in = || async {
            let response = request(&app, Method::POST, profile, Some(reader), None, &[]).await;
            assert_eq!(response.status(), StatusCode::OK);
            let cookie = response.headers()[header::SET_COOKIE].to_str().unwrap();
            assert!(cookie.starts_with("__Host-narrivoy-admin="));
            assert!(
                cookie.ends_with("; Path=/; Max-Age=604800; Secure; HttpOnly; SameSite=Strict")
            );
            cookie.split_once(';').unwrap().0.to_owned()
        };
        let cookie = sign_in().await;
        let authenticated = [("cookie", cookie.as_str()), ("x-narrivoy-admin", "1")];
        let cookie_only = [authenticated[0]];
        let stored: String = sqlx::query_scalar("SELECT token_hash FROM admin_sessions")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(stored, hash(cookie.split_once('=').unwrap().1));

        let restored = request(&app, Method::GET, session, None, None, &cookie_only).await;
        assert_eq!(restored.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(
            assert_json(restored, StatusCode::OK).await["accountId"],
            hash(reader)
        );
        for path in [sales, "/admin/api/onboarding/submissions"] {
            assert_eq!(
                request(&app, Method::GET, path, None, None, &cookie_only)
                    .await
                    .status(),
                StatusCode::OK
            );
        }
        assert_eq!(
            request(&app, Method::GET, "/me", None, None, &cookie_only)
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            request(
                &app,
                Method::POST,
                "/admin/api/codex",
                None,
                None,
                &cookie_only
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            request(
                &app,
                Method::POST,
                "/admin/api/codex",
                None,
                None,
                &authenticated
            )
            .await
            .status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            request(&app, Method::DELETE, session, None, None, &cookie_only)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );

        let ended = request(&app, Method::DELETE, session, None, None, &authenticated).await;
        assert_eq!(ended.status(), StatusCode::NO_CONTENT);
        assert!(
            ended.headers()[header::SET_COOKIE]
                .to_str()
                .unwrap()
                .contains("Max-Age=0")
        );
        assert_eq!(
            request(&app, Method::GET, sales, None, None, &cookie_only)
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );

        let cookie = sign_in().await;
        let cookie_only = [("cookie", cookie.as_str())];
        sqlx::query("UPDATE admin_sessions SET expires_at = now() - interval '1 second'")
            .execute(&db)
            .await
            .unwrap();
        assert_eq!(
            request(&app, Method::GET, session, None, None, &cookie_only)
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );

        let cookie = sign_in().await;
        let cookie_only = [("cookie", cookie.as_str())];
        crate::admin::change_role(&db, "revoke", &hash(reader))
            .await
            .unwrap();
        assert_eq!(
            request(&app, Method::GET, sales, None, None, &cookie_only)
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            get(&app, sales, reader).await.status(),
            StatusCode::FORBIDDEN
        );
    })
    .await;
}

async fn seed_book(db: &PgPool, id: &str, price: i32) {
    sqlx::query("INSERT INTO books(id,product_id,published,metadata,credit_price,package_path,package_size,package_sha256)
        VALUES($1,$1,true,$2,$3,'test.bookpack',10,$4)")
        .bind(id).bind(json!({"titles":{"en":id,"ru":"Тест"},"author":"Test"}))
        .bind(price).bind("a".repeat(64)).execute(db).await.unwrap();
}

#[tokio::test]
#[ignore = "requires PostgreSQL"]
async fn postgres_catalog_publication_download_family_and_free_claims() {
    with_postgres(|db| async move {
        let root = TempDir::new().unwrap();
        tokio::fs::write(root.path().join("test.bookpack"), b"0123456789").await.unwrap();
        let app = app(db.clone(), &root, Arc::default());
        for i in 0..8 { seed_book(&db, &format!("book-{i}"), 1).await; }
        existing_reader(&db, "owner").await;
        assert_eq!(assert_json(get(&app, "/me", "owner").await, StatusCode::OK).await["freeRemaining"], 3);
        assert_eq!(assert_json(post(&app, "/me", "new-reader", json!({})).await, StatusCode::OK).await["freeRemaining"], 0);
        assert_eq!(assert_json(get(&app, "/me/wallet", "new-reader").await, StatusCode::OK).await["balance"], 2);
        assert_eq!(json_body(get(&app, "/catalog?language=es", "owner").await).await["books"], json!([]));

        let mut claims = tokio::task::JoinSet::new();
        for i in 0..20 {
            let app = app.clone();
            claims.spawn(async move { post(&app, &format!("/books/book-{}/claim", i % 8), "owner", json!({})).await.status() });
        }
        while let Some(result) = claims.join_next().await {
            let status = result.unwrap();
            assert!(status == StatusCode::OK || status == StatusCode::PAYMENT_REQUIRED);
        }
        let claimed: Vec<String> = sqlx::query_scalar("SELECT book_id FROM free_claims WHERE reader_id='owner' ORDER BY slot")
            .fetch_all(&db).await.unwrap();
        assert_eq!(claimed.len(), 3);
        let id = &claimed[0];
        let url = format!("/books/{id}/package");
        for reader in ["member", "outsider"] {
            assert_eq!(post(&app, "/me", reader, json!({})).await.status(), StatusCode::OK);
        }
        assert_eq!(get(&app, &url, "member").await.status(), StatusCode::FORBIDDEN);
        let family = assert_json(post(&app, "/me/family", "owner", json!({"name":"Readers","displayName":" Parent "})).await, StatusCode::OK).await;
        assert_eq!(family["family"]["members"][0]["name"], "Parent");
        assert_eq!(post(&app, "/me/family/invitations", "member", json!({})).await.status(), StatusCode::FORBIDDEN);
        let invite = json_body(post(&app, "/me/family/invitations", "owner", json!({})).await).await;
        assert_eq!(invite["code"].as_str().unwrap().len(), 24);
        let join = json!({"code": invite["code"], "displayName":"Child"});
        for _ in 0..2 {
            let joined = assert_json(post(&app, "/me/family/join", "member", join.clone()).await, StatusCode::OK).await;
            assert_eq!(joined["family"]["members"].as_array().unwrap().len(), 2);
        }
        assert_eq!(post(&app, "/me/family/join", "outsider", join).await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(assert_json(post(&app, &format!("/books/{id}/claim"), "member", json!({})).await, StatusCode::OK).await["freeRemaining"], 0);

        let etag = format!("\"{}\"", "a".repeat(64));
        let partial = request(&app, Method::GET, &url, Some("member"), None, &[("range", "bytes=4-"), ("if-range", &etag)]).await;
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(partial.headers()[header::CONTENT_RANGE], "bytes 4-9/10");
        assert_eq!(to_bytes(partial.into_body(), 10).await.unwrap(), "456789");
        for (headers, expected) in [
            (vec![("range", "bytes=20-")], StatusCode::RANGE_NOT_SATISFIABLE),
            (vec![("range", "bytes=4-"), ("if-range", "\"other\"")], StatusCode::OK),
            (vec![("if-none-match", etag.as_str())], StatusCode::NOT_MODIFIED),
        ] {
            assert_eq!(request(&app, Method::GET, &url, Some("member"), None, &headers).await.status(), expected);
        }
        let expired = json_body(post(&app, "/me/family/invitations", "owner", json!({})).await).await;
        sqlx::query("UPDATE family_invitations SET expires_at=now()-interval '1 minute'").execute(&db).await.unwrap();
        assert_eq!(post(&app, "/me/family/join", "outsider", json!({"code":expired["code"],"displayName":"Other"})).await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(post(&app, "/me/family/leave", "member", json!({})).await.status(), StatusCode::OK);
        assert_eq!(get(&app, &url, "member").await.status(), StatusCode::FORBIDDEN);
        let mut joins = tokio::task::JoinSet::new();
        for i in 0..6 {
            let alias = format!("reader-{i}");
            assert_eq!(post(&app, "/me", &alias, json!({})).await.status(), StatusCode::OK);
            let invite = json_body(post(&app, "/me/family/invitations", "owner", json!({})).await).await;
            let app = app.clone();
            joins.spawn(async move {
                post(&app, "/me/family/join", &format!("reader-{i}"), json!({"code":invite["code"],"displayName":"Other"})).await.status()
            });
        }
        let mut joined = 0;
        while let Some(result) = joins.join_next().await {
            let status = result.unwrap();
            assert!(matches!(status, StatusCode::OK | StatusCode::CONFLICT));
            joined += usize::from(status == StatusCode::OK);
        }
        assert_eq!(joined, 5);
        assert_eq!(post(&app, "/me/family/leave", "owner", json!({})).await.status(), StatusCode::OK);

        let published = |version, sha: &str| Validated {
            publication: Publication { object: format!("packages/preview/v{version}/{sha}.bookpack"), sha256: sha.into(), size: 10 },
            id: "preview".into(), version,
            metadata: json!({"titles":{"en":"Title","ru":"Название"},"author":"Author","classification":{"audiences":["kids","teens"],"type":"novel"}}),
            excerpts: json!({"en":{"title":"Chapter","text":"Excerpt"},"ru":{"title":"Глава","text":"Отрывок"}}),
            cover: Some(("image/png", b"image bytes".to_vec())),
        };
        let sha = "c".repeat(64);
        jobs::register(&db, published(1, &sha)).await.unwrap();
        jobs::register(&db, published(1, &sha)).await.unwrap();
        assert!(jobs::register(&db, published(1, &"b".repeat(64))).await.is_err());
        sqlx::query("UPDATE books SET credit_price=3 WHERE id='preview'").execute(&db).await.unwrap();
        for language in ["en","ru"] {
            let catalog = json_body(get(&app, &format!("/catalog?language={language}"), "owner").await).await;
            let entry = catalog["books"].as_array().unwrap().iter().find(|entry| entry["id"] == "preview").unwrap();
            assert_eq!(entry["creditPrice"], 3);
            assert_eq!(entry["hasCover"], true);
            assert_eq!(entry["classification"]["type"], "novel");
            assert_eq!(entry["excerpt"], published(1, &sha).excerpts[language]);
        }
        let cover = format!("/books/preview/cover?sha256={sha}");
        let image = get(&app, &cover, "owner").await;
        assert_eq!(image.status(), StatusCode::OK);
        assert_eq!(image.headers()[header::CONTENT_TYPE], "image/png");
        assert_eq!(to_bytes(image.into_body(), 11).await.unwrap(), "image bytes");
        assert_eq!(get(&app, &cover.replace(&sha, &"d".repeat(64)), "owner").await.status(), StatusCode::NOT_FOUND);
        jobs::register(&db, published(2, &"b".repeat(64))).await.unwrap();
        assert_eq!(get(&app, &cover, "owner").await.status(), StatusCode::NOT_FOUND);
        assert!(jobs::register(&db, published(1, &sha)).await.is_err());
    }).await;
}

#[tokio::test]
#[ignore = "requires PostgreSQL"]
async fn postgres_direct_purchases_restore_acknowledgement_and_refunds() {
    with_postgres(|db| async move {
        seed_book(&db, "paid-book", 1).await;
        seed_book(&db, "free-book", 1).await;
        existing_reader(&db, "buyer").await;
        existing_reader(&db, "another").await;
        let root = TempDir::new().unwrap();
        let play = Arc::new(MockPlay::default());
        let app = app(db.clone(), &root, play.clone());
        let buy = "/books/paid-book/purchases";
        let token = json!({"token":"direct-purchase"});
        *play.purchase.lock().unwrap() = Some(("buyer".into(), PurchaseState::Pending, false));
        assert_eq!(assert_json(post(&app, buy, "buyer", token.clone()).await, StatusCode::OK).await, json!({"state":"pending","owned":false}));
        assert_eq!(*play.acknowledgements.lock().unwrap(), 0);
        *play.purchase.lock().unwrap() = Some(("buyer".into(), PurchaseState::Purchased, true));
        assert_eq!(post(&app, buy, "buyer", token.clone()).await.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(crate::ownership::owns_book(&db, "buyer", "paid-book").await.unwrap());
        assert!(!sqlx::query_scalar::<_,bool>("SELECT acknowledged FROM purchases WHERE token='direct-purchase'").fetch_one(&db).await.unwrap());
        *play.purchase.lock().unwrap() = Some(("buyer".into(), PurchaseState::Purchased, false));
        assert_eq!(json_body(get(&app, "/me/ownership", "buyer").await).await["bookIds"], json!(["paid-book"]));
        assert!(sqlx::query_scalar::<_,bool>("SELECT acknowledged FROM purchases WHERE token='direct-purchase'").fetch_one(&db).await.unwrap());
        let restore = assert_json(post(&app, "/me/book-purchases/restore", "buyer", json!({"token":"direct-purchase","productId":"paid-book"})).await, StatusCode::OK).await;
        assert_eq!(restore["owned"], true);
        assert_eq!(json_body(get(&app, "/me", "buyer").await).await["freeRemaining"], 3);
        assert_eq!(post(&app, buy, "another", token.clone()).await.status(), StatusCode::CONFLICT);

        assert_eq!(post(&app, "/books/free-book/claim", "buyer", json!({})).await.status(), StatusCode::OK);
        let event = json!({"packageName":"com.bluegrain.narrivoy","voidedPurchaseNotification":{"purchaseToken":"direct-purchase","refundType":1,"productType":2,"orderId":"void-direct"}});
        let envelope = json!({"message":{"messageId":"refund-event","data":STANDARD.encode(event.to_string())}});
        assert_eq!(post(&app, "/play/notifications", "buyer", envelope.clone()).await.status(), StatusCode::UNAUTHORIZED);
        for _ in 0..2 {
            assert_eq!(post(&app, "/play/notifications", "test-pubsub", envelope.clone()).await.status(), StatusCode::OK);
        }
        assert_eq!(json_body(get(&app, "/me/ownership", "buyer").await).await["bookIds"], json!(["free-book"]));
        assert_eq!(json_body(post(&app, buy, "buyer", token).await).await["state"], "revoked");
    }).await;
}

fn subscription(
    reader: Option<&str>,
    linked: Option<&str>,
    state: &str,
    lines: Vec<Value>,
    acknowledged: bool,
) -> Value {
    let mut result = json!({
        "subscriptionState": format!("SUBSCRIPTION_STATE_{state}"),
        "acknowledgementState": if acknowledged {"ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"} else {"ACKNOWLEDGEMENT_STATE_PENDING"},
        "lineItems":lines,
    });
    if let Some(reader) = reader {
        result["externalAccountIdentifiers"] = json!({"obfuscatedExternalAccountId":hash(reader)});
    }
    if let Some(linked) = linked {
        result["linkedPurchaseToken"] = json!(linked);
    }
    result
}

fn plan(product: &str, expiry: Option<&str>, order: Option<&str>) -> Value {
    let mut line = json!({"productId": product,"offerDetails":{"basePlanId":"monthly"},"autoRenewingPlan":{"autoRenewEnabled":true}});
    if let Some(expiry) = expiry {
        line["expiryTime"] = json!(expiry);
    }
    if let Some(order) = order {
        line["latestSuccessfulOrderId"] = json!(order);
    }
    line
}

#[tokio::test]
#[ignore = "requires PostgreSQL"]
async fn postgres_wallet_payment_retries_renewals_and_credit_redemption() {
    with_postgres(|db| async move {
        let root = TempDir::new().unwrap();
        tokio::fs::write(root.path().join("test.bookpack"), b"0123456789")
            .await
            .unwrap();
        let play = Arc::new(MockPlay::default());
        let app = app(db.clone(), &root, play.clone());
        seed_book(&db, "redeemed", 6).await;
        seed_book(&db, "member-book", 6).await;
        existing_reader(&db, "customer").await;
        existing_reader(&db, "other").await;
        let customer = "customer";
        let credit_route = "/me/wallet/credit-packs";
        let membership_route = "/me/wallet/membership";
        let pack = json!({"token":"legacy-pack"});
        assert_eq!(
            get(&app, "/books/member-book/package", customer)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        *play.pack.lock().unwrap() = Some((customer.into(), PurchaseState::Pending, false, true));
        assert_eq!(
            assert_json(
                post(&app, credit_route, customer, pack.clone()).await,
                StatusCode::OK
            )
            .await["balance"],
            0
        );
        assert_eq!(
            post(&app, credit_route, "other", pack.clone())
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        *play.pack.lock().unwrap() = Some((customer.into(), PurchaseState::Purchased, false, true));
        assert_eq!(
            post(&app, credit_route, customer, pack.clone())
                .await
                .status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        play.pack.lock().unwrap().as_mut().unwrap().3 = false;
        assert_eq!(
            assert_json(get(&app, "/me/wallet", customer).await, StatusCode::OK).await["balance"],
            10
        );
        assert!(play.pack.lock().unwrap().as_ref().unwrap().2);
        assert_eq!(
            json_body(post(&app, credit_route, customer, pack).await).await["balance"],
            10
        );
        assert_eq!(
            post(
                &app,
                "/books/redeemed/redeem",
                customer,
                json!({"creditPrice":5})
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        let mut redemptions = tokio::task::JoinSet::new();
        for _ in 0..4 {
            let app = app.clone();
            redemptions.spawn(async move {
                assert_json(
                    post(
                        &app,
                        "/books/redeemed/redeem",
                        customer,
                        json!({"creditPrice":6}),
                    )
                    .await,
                    StatusCode::OK,
                )
                .await
            });
        }
        while let Some(result) = redemptions.join_next().await {
            assert_eq!(result.unwrap()["balance"], 4);
        }
        assert_eq!(
            post(
                &app,
                "/books/member-book/redeem",
                customer,
                json!({"creditPrice":6})
            )
            .await
            .status(),
            StatusCode::PAYMENT_REQUIRED
        );

        let until = crate::db::timestamp(Utc::now() + TimeDelta::hours(1));
        let token = "test-subscription";
        let sub = json!({"token":token});
        let order = "GPA.1122-3344-5566-77889";
        let product = "narrivoy_membership";
        play.subscriptions.lock().unwrap().insert(
            token.into(),
            subscription(
                Some(customer),
                None,
                "ACTIVE",
                vec![plan(product, Some(&until), Some(order))],
                false,
            ),
        );
        let wallet = assert_json(
            post(&app, membership_route, customer, sub.clone()).await,
            StatusCode::OK,
        )
        .await;
        assert_eq!(wallet["balance"], 24);
        assert_eq!(wallet["memberUntil"], until);
        assert!(
            wallet["memberBookIds"]
                .as_array()
                .unwrap()
                .contains(&json!("member-book"))
        );
        assert!(
            !crate::ownership::owns_book(&db, customer, "member-book")
                .await
                .unwrap()
        );
        assert_eq!(
            get(&app, "/books/member-book/package", customer)
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(*play.acknowledgements.lock().unwrap(), 1);

        let latest = format!("{order}..1");
        play.subscriptions.lock().unwrap().insert(
            token.into(),
            subscription(
                Some(customer),
                None,
                "ACTIVE",
                vec![plan(product, Some(&until), Some(&latest))],
                true,
            ),
        );
        for _ in 0..2 {
            assert_eq!(
                json_body(get(&app, "/me/wallet", customer).await).await["balance"],
                64
            );
        }
        assert_eq!(
            *play.order_checks.lock().unwrap(),
            vec![vec![order.to_owned()], vec![format!("{order}..0"), latest]]
        );
        assert_eq!(
            json_body(
                post(
                    &app,
                    "/books/member-book/redeem",
                    customer,
                    json!({"creditPrice":6})
                )
                .await
            )
            .await["balance"],
            58
        );
        play.subscriptions.lock().unwrap().insert(
            token.into(),
            subscription(
                Some(customer),
                None,
                "EXPIRED",
                vec![plan(product, None, None)],
                true,
            ),
        );
        let wallet = json_body(get(&app, "/me/wallet", customer).await).await;
        assert_eq!(wallet["currentMembership"], Value::Null);
        assert_eq!(wallet["memberBookIds"], json!([]));
        assert_eq!(
            get(&app, "/books/member-book/package", customer)
                .await
                .status(),
            StatusCode::OK
        );
        crate::wallet::void(&db, "legacy-pack-order").await.unwrap();
        assert_eq!(
            json_body(get(&app, "/me/wallet", customer).await).await["balance"],
            60
        );
        assert_eq!(
            get(&app, "/books/member-book/package", customer)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert!(
            !crate::ownership::owns_book(&db, customer, "redeemed")
                .await
                .unwrap()
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "requires PostgreSQL"]
async fn postgres_signup_and_deferred_subscription_change() {
    with_postgres(|db| async move {
        let root = TempDir::new().unwrap();
        let play = Arc::new(MockPlay::default());
        let app = app(db.clone(), &root, play.clone());
        let reader = "signup";
        let mut sign_ins = tokio::task::JoinSet::new();
        for _ in 0..8 {
            let app = app.clone();
            sign_ins.spawn(async move {
                assert_json(post(&app, "/me", reader, json!({})).await, StatusCode::OK).await
            });
        }
        while let Some(result) = sign_ins.join_next().await {
            assert_eq!(result.unwrap()["freeRemaining"], 0);
        }
        let wallet = json_body(get(&app, "/me/wallet", reader).await).await;
        assert_eq!(wallet["balance"], 2);
        assert_eq!(wallet["creditPacks"][0]["credits"], 2);
        assert_eq!(wallet["memberships"][1]["credits"], 8);
        assert_eq!(wallet["creditPack"]["credits"], 10);
        assert_eq!(wallet["membership"]["credits"], 20);
        *play.pack.lock().unwrap() = Some((reader.into(), PurchaseState::Purchased, true, false));
        let pack = |token, product| json!({"token":token,"productId":product});
        let route = "/me/wallet/credit-packs";
        for (token, product, balance) in [
            ("small-pack", "narrivoy_credits_2", 4),
            ("large-pack", "narrivoy_credits_8", 12),
            ("small-pack", "narrivoy_credits_2", 12),
        ] {
            assert_eq!(
                assert_json(
                    post(&app, route, reader, pack(token, product)).await,
                    StatusCode::OK
                )
                .await["balance"],
                balance
            );
        }
        assert_eq!(
            post(
                &app,
                route,
                reader,
                pack("small-pack", "narrivoy_credits_8")
            )
            .await
            .status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );

        seed_book(&db, "redeemed", 1).await;
        let small = "narrivoy_membership_2";
        let large = "narrivoy_membership_8";
        let now = Utc::now();
        let first_end = crate::db::timestamp(now + TimeDelta::minutes(1));
        let next_end = crate::db::timestamp(now + TimeDelta::minutes(2));
        let expired = crate::db::timestamp(now - TimeDelta::seconds(1));
        let first_order = "GPA.1245-4231-6927-00554";
        let renewed_order = "GPA.1234-4321-5927-61554..0";
        let original = "original-subscription";
        let replacement = "replacement-subscription";
        let route = "/me/wallet/membership";
        let first = plan(small, Some(&first_end), Some(first_order));
        play.subscriptions.lock().unwrap().insert(
            original.into(),
            subscription(Some(reader), None, "ACTIVE", vec![first.clone()], true),
        );
        let wallet = json_body(post(&app, route, reader, json!({"token": original})).await).await;
        assert_eq!(wallet["balance"], 14);
        assert_eq!(
            wallet["currentMembership"],
            json!({"productId":small,"credits":2,"status":"active","nextCredits":null})
        );

        let future = plan(large, None, None);
        let mut deferred = first.clone();
        deferred["autoRenewingPlan"]["autoRenewEnabled"] = json!(false);
        deferred["deferredItemReplacement"] = json!({"productId":large});
        play.subscriptions.lock().unwrap().insert(
            replacement.into(),
            subscription(
                None,
                Some(original),
                "ACTIVE",
                vec![future.clone(), deferred],
                false,
            ),
        );
        let wallet = assert_json(
            post(&app, route, reader, json!({"token":replacement})).await,
            StatusCode::OK,
        )
        .await;
        assert_eq!(wallet["balance"], 14);
        assert_eq!(wallet["memberUntil"], first_end);
        assert_eq!(wallet["currentMembership"]["nextCredits"], 8);
        assert_eq!(*play.acknowledgements.lock().unwrap(), 1);
        assert_eq!(
            json_body(
                post(
                    &app,
                    "/books/redeemed/redeem",
                    reader,
                    json!({"creditPrice":1})
                )
                .await
            )
            .await["balance"],
            13
        );
        let mut ending = first;
        ending["autoRenewingPlan"]["autoRenewEnabled"] = json!(false);
        play.subscriptions.lock().unwrap().insert(
            replacement.into(),
            subscription(None, Some(original), "CANCELED", vec![future, ending], true),
        );
        let wallet = json_body(get(&app, "/me/wallet", reader).await).await;
        assert_eq!(wallet["currentMembership"]["status"], "ending");
        assert_eq!(wallet["memberUntil"], first_end);
        assert_eq!(wallet["balance"], 13);

        let paid = plan(large, Some(&next_end), Some(renewed_order));
        play.subscriptions.lock().unwrap().insert(
            replacement.into(),
            subscription(
                None,
                Some(original),
                "ACTIVE",
                vec![plan(small, Some(&expired), Some(first_order)), paid.clone()],
                true,
            ),
        );
        for _ in 0..2 {
            let wallet = json_body(get(&app, "/me/wallet", reader).await).await;
            assert_eq!(wallet["balance"], 21);
            assert_eq!(wallet["memberUntil"], next_end);
            assert_eq!(
                wallet["currentMembership"],
                json!({"productId":large,"credits":8,"status":"active","nextCredits":null})
            );
        }
        assert_eq!(
            *play.order_checks.lock().unwrap(),
            vec![vec![first_order], vec![renewed_order]]
        );
        play.subscriptions.lock().unwrap().insert(
            replacement.into(),
            subscription(None, Some(original), "EXPIRED", vec![paid], true),
        );
        let wallet = json_body(get(&app, "/me/wallet", reader).await).await;
        assert_eq!(wallet["currentMembership"], Value::Null);
        assert_eq!(wallet["memberBookIds"], json!([]));
        assert_eq!(wallet["balance"], 21);
        assert!(
            crate::ownership::owns_book(&db, reader, "redeemed")
                .await
                .unwrap()
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "requires PostgreSQL"]
async fn postgres_account_deletion_erases_ownership_and_retires_credits() {
    with_postgres(|db| async move {
        seed_book(&db, "first", 5).await;
        seed_book(&db, "second", 1).await;
        let root = TempDir::new().unwrap();
        let app = app(db.clone(), &root, Arc::default());
        let reader = "explicit-account";
        assert_eq!(
            get(&app, "/me", reader).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            get(&app, "/me/wallet", reader).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            post(&app, "/me", reader, json!({})).await.status(),
            StatusCode::OK
        );
        assert_eq!(
            json_body(get(&app, "/me/wallet", reader).await).await["balance"],
            2
        );
        crate::wallet::grant(&db, reader, "verified-order", 5)
            .await
            .unwrap();
        assert_eq!(
            json_body(
                post(
                    &app,
                    "/books/first/redeem",
                    reader,
                    json!({"creditPrice":5})
                )
                .await
            )
            .await["balance"],
            2
        );
        assert_eq!(
            json_body(get(&app, "/me/ownership", reader).await).await["bookIds"],
            json!(["first"])
        );
        assert_eq!(
            post(
                &app,
                "/me/family",
                reader,
                json!({"name":"Family", "displayName":"Reader"})
            )
            .await
            .status(),
            StatusCode::OK
        );

        for _ in 0..2 {
            let deleted = request(&app, Method::DELETE, "/me", Some(reader), None, &[]).await;
            assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
        }
        assert_eq!(
            get(&app, "/me", reader).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            post(&app, "/me", reader, json!({})).await.status(),
            StatusCode::OK
        );
        crate::wallet::grant(&db, reader, "verified-order", 5)
            .await
            .unwrap();
        assert_eq!(
            json_body(get(&app, "/me/wallet", reader).await).await["balance"],
            0
        );
        assert_eq!(
            json_body(get(&app, "/me/ownership", reader).await).await["bookIds"],
            json!([])
        );
        assert_eq!(
            json_body(get(&app, "/me/family", reader).await).await["family"],
            Value::Null
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "requires PostgreSQL"]
async fn postgres_reconciliation_reverses_missed_refunds_and_retries_failed_pages() {
    with_postgres(|db| async move {
        let reader = "refunded-reader";
        existing_reader(&db, reader).await;
        seed_book(&db, "redeemed", 1).await;
        let root = TempDir::new().unwrap();
        let play = Arc::new(MockPlay::default());
        let app = app(db.clone(), &root, play.clone());
        crate::wallet::grant(&db, reader, "refunded-order", 5).await.unwrap();
        assert_eq!(post(&app, "/books/redeemed/redeem", reader, json!({"creditPrice":1})).await.status(), StatusCode::OK);
        let page = json!({"voidedPurchases":[{"orderId":"refunded-order","purchaseToken":"purchased-token"}],
            "tokenPagination":{"nextPageToken":"page-2"}});
        *play.voided_pages.lock().unwrap() = [
            ("", Ok(page.clone())),
            ("page-2", Err(Error::http(503, "Play unavailable")))
        ].into();
        assert!(jobs::reconcile_voided(&db, play.as_ref()).await.is_err());
        assert!(!sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM play_voided_purchase_checkpoint)")
            .fetch_one(&db).await.unwrap());
        assert_eq!(json_body(get(&app, "/me/wallet", reader).await).await["balance"], 0);
        assert_eq!(json_body(get(&app, "/me/ownership", reader).await).await["bookIds"], json!([]));
        *play.voided_pages.lock().unwrap() = [
            ("", Ok(page)),
            ("page-2", Ok(json!({}))),
        ].into();
        jobs::reconcile_voided(&db, play.as_ref()).await.unwrap();
        assert!(sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM play_voided_purchase_checkpoint)")
            .fetch_one(&db).await.unwrap());
    }).await;
}

#[tokio::test]
#[ignore = "requires PostgreSQL"]
async fn postgres_administrators_can_share_grants_without_charges() {
    with_postgres(|db| async move {
        let root = TempDir::new().unwrap();
        let app = app(db.clone(), &root, Arc::default());
        let administrator = "administrator";
        let member = "family-member";
        for reader in [administrator, member] {
            assert_eq!(
                post(&app, "/me", reader, json!({})).await.status(),
                StatusCode::OK
            );
        }
        for book in ["first", "second"] {
            seed_book(&db, book, 4).await;
        }
        let invite = "admin@example.test";
        crate::ownership::ensure_reader(&db, "invite-reader")
            .await
            .unwrap();
        crate::admin::redeem_invite(&db, "invite-reader", invite)
            .await
            .unwrap();
        assert!(
            crate::account::is_admin(&db, "invite-reader")
                .await
                .unwrap()
        );
        sqlx::query("UPDATE readers SET is_admin = false WHERE id = 'invite-reader'")
            .execute(&db)
            .await
            .unwrap();
        crate::admin::redeem_invite(&db, "invite-reader", invite)
            .await
            .unwrap();
        assert!(
            !crate::account::is_admin(&db, "invite-reader")
                .await
                .unwrap()
        );
        let sales = "/admin/sales/api";
        assert_eq!(
            get(&app, sales, administrator).await.status(),
            StatusCode::FORBIDDEN
        );
        crate::admin::change_role(&db, "grant", &hash(administrator))
            .await
            .unwrap();
        let overview = assert_json(get(&app, sales, administrator).await, StatusCode::OK).await;
        assert_eq!(overview["books"][0]["creditsSpent"], 0);
        assert_eq!(
            json_body(get(&app, "/me", administrator).await).await["isAdmin"],
            true
        );
        let wallet = json_body(get(&app, "/me/wallet", administrator).await).await;
        assert_eq!(wallet["isAdmin"], true);
        assert_eq!(wallet["creditPacks"], json!([]));
        assert_eq!(wallet["memberships"], json!([]));

        assert_eq!(
            post(
                &app,
                "/me/family",
                administrator,
                json!({"name":"Readers","displayName":"Admin"})
            )
            .await
            .status(),
            StatusCode::OK
        );
        let invitation =
            json_body(post(&app, "/me/family/invitations", administrator, json!({})).await).await;
        assert_eq!(
            post(
                &app,
                "/me/family/join",
                member,
                json!({"code":invitation["code"],"displayName":"Reader"})
            )
            .await
            .status(),
            StatusCode::OK
        );
        assert_eq!(
            post(&app, "/books/first/claim", administrator, json!({}))
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            json_body(
                post(
                    &app,
                    "/books/second/redeem",
                    administrator,
                    json!({"creditPrice":99})
                )
                .await
            )
            .await["balance"],
            wallet["balance"]
        );
        assert_eq!(
            json_body(get(&app, sales, administrator).await).await,
            overview
        );
        let mut owned: Vec<String> = serde_json::from_value(
            json_body(get(&app, "/me/ownership", member).await).await["bookIds"].clone(),
        )
        .unwrap();
        owned.sort_unstable();
        assert_eq!(owned, ["first", "second"]);
        crate::admin::change_role(&db, "revoke", &hash(administrator))
            .await
            .unwrap();
        assert_eq!(
            get(&app, sales, administrator).await.status(),
            StatusCode::FORBIDDEN
        );
        let mut owned: Vec<String> = serde_json::from_value(
            json_body(get(&app, "/me/ownership", administrator).await).await["bookIds"].clone(),
        )
        .unwrap();
        owned.sort_unstable();
        assert_eq!(owned, ["first", "second"]);
    })
    .await;
}
