use std::{env, time::Duration};

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;
use sqlx::{
    PgPool,
    postgres::{PgConnectOptions, PgPoolOptions},
};

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
pub struct Error {
    status: StatusCode,
    message: String,
}

impl Error {
    pub fn http(code: u16, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::from_u16(code).expect("valid HTTP status"),
            message: message.into(),
        }
    }

    pub fn internal(error: impl std::fmt::Display) -> Self {
        eprintln!("Reader API operation failed: {error}");
        Self::http(
            500,
            "Operation failed; inspect server configuration and retry",
        )
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.message.fmt(output)
    }
}

impl std::error::Error for Error {}

impl From<sqlx::Error> for Error {
    fn from(error: sqlx::Error) -> Self {
        // Database errors can include purchase tokens and other account data.
        Self::internal(match error {
            sqlx::Error::Database(_) => "database rejected the statement",
            sqlx::Error::RowNotFound => "required database row is missing",
            sqlx::Error::PoolTimedOut => "database pool timed out",
            _ => "database operation failed",
        })
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.status, Json(json!({"error": self.message}))).into_response()
    }
}

pub fn setting(key: &str, fallback: &str) -> String {
    env::var(key)
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| fallback.into())
}

pub fn pool() -> anyhow::Result<PgPool> {
    let options = if !setting("INSTANCE_CONNECTION_NAME", "").is_empty() {
        let instance = env::var("INSTANCE_CONNECTION_NAME")?;
        let mut options = PgConnectOptions::new()
            .socket(format!("/cloudsql/{instance}"))
            .username(&setting("DB_USER", "books"))
            .database(&setting("DB_NAME", "books"));
        if let Ok(password) = env::var("DB_PASSWORD") {
            options = options.password(&password);
        }
        options
    } else {
        setting(
            "DATABASE_URL",
            "postgres://books:books@localhost:55432/books",
        )
        .parse()?
    };
    Ok(PgPoolOptions::new()
        .max_connections(5)
        .acquire_timeout(Duration::from_secs(10))
        .idle_timeout(Duration::from_secs(30))
        .connect_lazy_with(options))
}

pub fn timestamp(value: chrono::DateTime<chrono::Utc>) -> String {
    value.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
