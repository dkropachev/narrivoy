use std::time::Duration;

use axum::{
    body::{Body, to_bytes},
    extract::{Request, State},
    http::{HeaderValue, Method, StatusCode, header},
    response::Response,
};
use reqwest::{Client, Url};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    account,
    api::{App, Subject},
    db::{Error, Result, setting},
    ownership,
};

const WORKER_TOKEN: &str = "x-narrivoy-worker-token";
const ACCOUNT_ID: &str = "x-narrivoy-account-id";
const REQUEST_LIMIT: usize = 18 * 1024 * 1024;
const RUN_LIST_PATH: &str = "onboarding";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Intake {
    book_id: String,
    source_language: String,
    metadata: Option<IntakeMetadata>,
}

#[derive(Deserialize)]
struct IntakeMetadata {
    title: String,
    author: String,
    age: String,
    readers: String,
    subject: String,
}

impl Intake {
    fn validate(&self) -> Result<()> {
        let valid_metadata = self.metadata.as_ref().is_none_or(|metadata| {
            !metadata.title.trim().is_empty()
                && [&metadata.title, &metadata.author, &metadata.subject]
                    .iter()
                    .all(|value| value.chars().count() <= 160)
                && metadata.age.chars().count() <= 40
                && matches!(
                    metadata.readers.as_str(),
                    "" | "Boys / men" | "Girls / women" | "All readers"
                )
        });
        if !valid_metadata {
            return Err(Error::http(400, "Enter valid manuscript attributes"));
        }
        Ok(())
    }

    fn attributes(self) -> Value {
        let mut values = json!({"sourceLanguage": self.source_language});
        if let Some(metadata) = self.metadata {
            for (name, value) in [
                ("title", metadata.title),
                ("author", metadata.author),
                ("age", metadata.age),
                ("readers", metadata.readers),
                ("subject", metadata.subject),
            ] {
                values[name] = json!(value.trim());
            }
        }
        values
    }
}

#[derive(Clone)]
pub struct StudioWorker {
    base: Url,
    token: HeaderValue,
    client: Client,
}

impl StudioWorker {
    pub fn configured() -> anyhow::Result<Option<Self>> {
        let origin = setting("NARRIVOY_STUDIO_WORKER_URL", "");
        let token = setting("NARRIVOY_STUDIO_WORKER_TOKEN", "");
        if origin.is_empty() && token.is_empty() {
            return Ok(None);
        }
        let base = Url::parse(&origin)?;
        anyhow::ensure!(
            base.scheme() == "https"
                && base.host_str().is_some()
                && base.username().is_empty()
                && base.password().is_none()
                && base.path() == "/narrivoy-worker/"
                && base.query().is_none()
                && base.fragment().is_none(),
            "NARRIVOY_STUDIO_WORKER_URL must be an HTTPS URL ending in /narrivoy-worker/"
        );
        anyhow::ensure!(
            token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit()),
            "NARRIVOY_STUDIO_WORKER_TOKEN must be a 64-character hexadecimal token"
        );
        let mut token = HeaderValue::from_str(&token)?;
        token.set_sensitive(true);
        let client = Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(8))
            .read_timeout(Duration::from_secs(120))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()?;
        Ok(Some(Self {
            base,
            token,
            client,
        }))
    }
}

pub async fn forward(
    State(app): State<App>,
    Subject(reader): Subject,
    request: Request,
) -> Result<Response> {
    if !account::is_admin(&app.db, &reader).await? {
        return Err(Error::http(
            403,
            "This Google account does not have administrator access",
        ));
    }

    let (parts, incoming) = request.into_parts();
    let path = parts
        .uri
        .path()
        .strip_prefix("/admin/api/")
        .unwrap_or_default();
    let mut segments = path.split('/');
    let group = segments.next().unwrap_or_default();
    if !matches!(group, "books" | "onboarding" | "jobs" | "codex")
        || !segments.all(|segment| {
            !segment.is_empty()
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
        || !matches!(parts.method, Method::GET | Method::POST | Method::PUT)
    {
        return Err(Error::http(404, "Route not found"));
    }

    let unavailable = || {
        Error::http(
            503,
            "The workstation is unavailable. Check that the studio is running and try again.",
        )
    };
    let worker = app.studio_worker.as_ref().ok_or_else(unavailable)?;
    let mut destination = worker.base.join(path).map_err(Error::internal)?;
    destination.set_query(parts.uri.query());
    let track_runs = group == RUN_LIST_PATH && path == RUN_LIST_PATH && parts.method == Method::GET;
    let track_detail = group == RUN_LIST_PATH
        && path
            .strip_prefix("onboarding/")
            .is_some_and(|id| !id.contains('/'))
        && parts.method == Method::GET;
    let submit = path == RUN_LIST_PATH && parts.method == Method::POST;
    let observed_at = chrono::Utc::now();
    let mut outgoing = worker
        .client
        .request(parts.method, destination)
        .header(WORKER_TOKEN, &worker.token)
        .header(ACCOUNT_ID, ownership::hash(reader));
    if let Some(content_type) = parts.headers.get(header::CONTENT_TYPE) {
        outgoing = outgoing.header(header::CONTENT_TYPE, content_type);
    }
    let body = to_bytes(incoming, REQUEST_LIMIT)
        .await
        .map_err(|_| Error::http(413, "Request body is too large"))?;
    let intake = if submit {
        let intake: Intake = serde_json::from_slice(&body)
            .map_err(|_| Error::http(400, "Invalid manuscript submission"))?;
        intake.validate()?;
        Some(intake)
    } else {
        None
    };
    if !body.is_empty() {
        outgoing = outgoing.body(body);
    }

    let upstream = outgoing.send().await.map_err(|_| unavailable())?;
    let status = upstream.status();
    if status.is_redirection()
        || status == StatusCode::UNAUTHORIZED
        || status == StatusCode::BAD_GATEWAY
    {
        return Err(unavailable());
    }
    let content_type = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !matches!(
        content_type.split(';').next().unwrap_or_default(),
        "application/json"
            | "text/plain"
            | "image/png"
            | "audio/wav"
            | "application/zip"
            | "application/octet-stream"
    ) {
        return Err(unavailable());
    }
    let mut response = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; sandbox",
        );
    if let Some(disposition) = upstream.headers().get(header::CONTENT_DISPOSITION) {
        response = response.header(header::CONTENT_DISPOSITION, disposition);
    }
    if (track_runs || track_detail || submit)
        && status.is_success()
        && content_type.starts_with("application/json")
    {
        let bytes = upstream.bytes().await.map_err(|_| unavailable())?;
        if let Ok(payload) = serde_json::from_slice::<Value>(&bytes) {
            if let Some(intake) = intake
                && let Some(id) = payload.get("id").and_then(Value::as_str)
            {
                let book_id = intake.book_id.clone();
                let attributes = intake.attributes();
                let mut source = json!({"title": book_id, "author": "", "age": "", "readers": "", "subject": "", "editions": []});
                source
                    .as_object_mut()
                    .expect("default source object")
                    .extend(attributes.as_object().expect("attributes object").clone());
                sqlx::query(
                    "INSERT INTO onboarding_submissions (book_id, source, run_id, stage, observed_at)
                     VALUES ($1,$2,$3,'queued',$4)
                     ON CONFLICT (book_id) DO UPDATE SET source=onboarding_submissions.source || $5,
                       run_id=EXCLUDED.run_id, stage='queued', milestones=NULL, observed_at=EXCLUDED.observed_at
                     WHERE onboarding_submissions.observed_at IS NULL OR onboarding_submissions.observed_at <= EXCLUDED.observed_at",
                )
                .bind(book_id).bind(source).bind(id).bind(observed_at).bind(attributes)
                .execute(&app.db).await?;
            } else if track_runs
                && let Some(runs) = payload.get("runs").filter(|runs| runs.is_array())
            {
                sqlx::query(
                    "UPDATE onboarding_submissions AS submission
                     SET run_id=latest.run_id, stage=latest.stage, observed_at=$2,
                       milestones=COALESCE(latest.milestones, CASE WHEN submission.run_id=latest.run_id THEN submission.milestones END)
                     FROM (
                        SELECT DISTINCT ON (item->>'bookId')
                         item->>'bookId' AS book_id, item->>'id' AS run_id, item->>'stage' AS stage,
                         CASE WHEN jsonb_typeof(item->'milestones')='object' THEN item->'milestones' END AS milestones
                        FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS runs(item, position)
                        WHERE item->>'stage' IN ('queued','running','awaiting-approval','blocked','review')
                          AND item->>'id' ~ '^[a-z0-9-]{1,112}$'
                        ORDER BY item->>'bookId', position
                     ) AS latest
                     WHERE submission.book_id=latest.book_id
                       AND (submission.observed_at IS NULL OR submission.observed_at <= $2)",
                )
                .bind(runs)
                .bind(observed_at)
                .execute(&app.db)
                .await?;
            } else if track_detail
                && let (Some(id), Some(stage), Some(milestones)) = (
                    payload.get("id").and_then(Value::as_str),
                    payload.get("stage").and_then(Value::as_str),
                    payload
                        .get("milestones")
                        .filter(|milestones| milestones.is_object()),
                )
            {
                sqlx::query(
                    "UPDATE onboarding_submissions SET stage=$2, milestones=$3, observed_at=$4
                     WHERE run_id=$1 AND $2 IN ('queued','running','awaiting-approval','blocked','review')
                       AND (observed_at IS NULL OR observed_at <= $4)",
                )
                .bind(id).bind(stage).bind(milestones).bind(observed_at)
                .execute(&app.db).await?;
            }
        }
        return response.body(Body::from(bytes)).map_err(Error::internal);
    }
    response
        .body(Body::from_stream(upstream.bytes_stream()))
        .map_err(Error::internal)
}
