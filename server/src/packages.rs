use std::path::{Component, Path, PathBuf};

use axum::body::Body;
use reqwest::{Client, StatusCode, Url, header};
use serde::Deserialize;
use tokio::{
    fs::{self, File},
    io::{AsyncReadExt, AsyncSeekExt, SeekFrom},
};
use tokio_util::io::ReaderStream;

use crate::{
    db::{Error, Result, setting},
    google::{Google, STORAGE_SCOPE},
};

#[derive(Clone)]
pub enum Store {
    Local(PathBuf),
    Cloud { bucket: String, google: Google },
}

pub enum PackageFile {
    Local { file: File, size: u64 },
    Cloud { object: CloudObject, google: Google },
}

pub struct CloudObject {
    pub size: u64,
    generation: String,
    url: Url,
}

#[derive(Deserialize)]
struct Metadata {
    size: String,
    generation: String,
}

impl Store {
    pub fn configured(google: Google) -> Self {
        let bucket = setting("PACKAGE_BUCKET", "");
        if bucket.is_empty() {
            Self::Local(setting("PACKAGE_ROOT", "artifacts").into())
        } else {
            Self::Cloud { bucket, google }
        }
    }

    pub async fn open(&self, path: &str) -> Result<PackageFile> {
        match self {
            Self::Local(root) => {
                let outside = || Error::internal("Package path is outside the package directory");
                let path = Path::new(path);
                if path.as_os_str().is_empty()
                    || path
                        .components()
                        .any(|part| !matches!(part, Component::Normal(_)))
                {
                    return Err(outside());
                }
                let root = fs::canonicalize(root)
                    .await
                    .map_err(|_| Error::internal("Package directory is unavailable"))?;
                let path = fs::canonicalize(root.join(path))
                    .await
                    .map_err(|_| Error::internal("Package is unavailable"))?;
                if path == root || !path.starts_with(root) {
                    return Err(outside());
                }
                let file = File::open(path)
                    .await
                    .map_err(|_| Error::internal("Package is unavailable"))?;
                let metadata = file
                    .metadata()
                    .await
                    .map_err(|_| Error::internal("Package size is unavailable"))?;
                if !metadata.is_file() {
                    return Err(Error::internal("Package is not a file"));
                }
                Ok(PackageFile::Local {
                    file,
                    size: metadata.len(),
                })
            }
            Self::Cloud { google, bucket } => {
                let object = CloudObject::open(google, bucket, path).await?;
                Ok(PackageFile::Cloud {
                    object,
                    google: google.clone(),
                })
            }
        }
    }
}

impl CloudObject {
    pub async fn open(google: &Google, bucket: &str, path: &str) -> Result<Self> {
        let token = google.token(STORAGE_SCOPE).await?;
        Self::open_with(&google.http, &token, bucket, path).await
    }

    async fn open_with(http: &Client, token: &str, bucket: &str, path: &str) -> Result<Self> {
        let mut url = Url::parse("https://storage.googleapis.com/storage/v1/b/").unwrap();
        url.path_segments_mut()
            .unwrap()
            .pop_if_empty()
            .extend([bucket, "o", path]);
        let metadata: Metadata = http
            .get(url.clone())
            .bearer_auth(token)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|_| Error::internal("Cloud package metadata is unavailable"))?
            .json()
            .await
            .map_err(|_| Error::internal("Invalid cloud package metadata"))?;
        let size = metadata
            .size
            .parse()
            .map_err(|_| Error::internal("Invalid cloud package size"))?;
        Ok(Self {
            size,
            generation: metadata.generation,
            url,
        })
    }

    pub async fn download(
        &self,
        google: &Google,
        range: Option<(u64, u64)>,
    ) -> Result<reqwest::Response> {
        let token = google.token(STORAGE_SCOPE).await?;
        self.download_with(&google.http, &token, range).await
    }

    async fn download_with(
        &self,
        http: &Client,
        token: &str,
        range: Option<(u64, u64)>,
    ) -> Result<reqwest::Response> {
        let mut request = http
            .get(self.url.clone())
            .bearer_auth(token)
            .query(&[("alt", "media"), ("generation", self.generation.as_str())])
            .header(header::ACCEPT_ENCODING, "identity");
        if let Some((start, end)) = range {
            request = request.header(header::RANGE, format!("bytes={start}-{end}"));
        }
        let response = request
            .send()
            .await
            .map_err(|_| Error::internal("Cloud package download failed"))?;
        if let Some((start, end)) = range {
            let expected = format!("bytes {start}-{end}/{}", self.size);
            if response.status() != StatusCode::PARTIAL_CONTENT
                || response
                    .headers()
                    .get(header::CONTENT_RANGE)
                    .and_then(|value| value.to_str().ok())
                    != Some(&expected)
            {
                return Err(Error::internal("Cloud package range mismatch"));
            }
        } else if response.status() != StatusCode::OK {
            return Err(Error::internal("Cloud package is unavailable"));
        }
        Ok(response)
    }
}

impl PackageFile {
    pub fn size(&self) -> u64 {
        match self {
            Self::Local { size, .. } => *size,
            Self::Cloud { object, .. } => object.size,
        }
    }

    pub async fn stream(self, range: Option<(u64, u64)>) -> Result<Body> {
        match self {
            Self::Local { mut file, size } => {
                let length = if let Some((start, end)) = range {
                    file.seek(SeekFrom::Start(start))
                        .await
                        .map_err(|_| Error::internal("Could not seek package"))?;
                    end - start + 1
                } else {
                    size
                };
                Ok(Body::from_stream(ReaderStream::new(file.take(length))))
            }
            Self::Cloud { google, object } => Ok(Body::from_stream(
                object.download(&google, range).await?.bytes_stream(),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use axum::{
        Router,
        extract::{Query, State},
        http::HeaderMap,
        routing::get,
    };
    use serde_json::Value;

    use super::*;

    async fn object_server(
        State(proper_range): State<bool>,
        Query(query): Query<std::collections::HashMap<String, String>>,
        headers: HeaderMap,
    ) -> (
        StatusCode,
        [(header::HeaderName, &'static str); 1],
        &'static str,
    ) {
        assert_eq!(query["generation"], "123456");
        assert_eq!(query["alt"], "media");
        assert_eq!(headers[header::RANGE], "bytes=4-7");
        assert_eq!(headers[header::AUTHORIZATION], "Bearer test");
        if proper_range {
            (
                StatusCode::PARTIAL_CONTENT,
                [(header::CONTENT_RANGE, "bytes 4-7/10")],
                "4567",
            )
        } else {
            (
                StatusCode::PARTIAL_CONTENT,
                [(header::CONTENT_RANGE, "bytes 0-3/10")],
                "0123",
            )
        }
    }

    #[tokio::test]
    async fn cloud_download_pins_the_generation_and_checks_returned_range() {
        for proper_range in [true, false] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
            let task = tokio::spawn(async move {
                axum::serve(
                    listener,
                    Router::new()
                        .route("/", get(object_server))
                        .with_state(proper_range),
                )
                .await
                .unwrap();
            });
            let object = CloudObject {
                size: 10,
                generation: "123456".into(),
                url,
            };
            let result = object
                .download_with(&Client::new(), "test", Some((4, 7)))
                .await;
            if proper_range {
                assert_eq!(result.unwrap().bytes().await.unwrap(), "4567");
            } else {
                assert!(result.is_err());
            }
            task.abort();
        }
    }

    #[tokio::test]
    #[ignore = "requires an explicitly configured private, versioned Cloud Storage bucket"]
    async fn private_gcs_generations_and_ranges() {
        let account = std::env::var("TEST_GCP_ACCOUNT").expect("set TEST_GCP_ACCOUNT explicitly");
        let bucket =
            std::env::var("TEST_PACKAGE_BUCKET").expect("set TEST_PACKAGE_BUCKET explicitly");
        let output = std::process::Command::new("gcloud")
            .args([
                "auth",
                "print-access-token",
                &format!("--account={account}"),
            ])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "could not get a test account access token"
        );
        let token = String::from_utf8(output.stdout).unwrap();
        let token = token.trim();
        let http = Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap();
        let path = format!("verification/{}.bookpack", uuid::Uuid::new_v4());
        let mut upload = Url::parse("https://storage.googleapis.com/upload/storage/v1/b/").unwrap();
        upload
            .path_segments_mut()
            .unwrap()
            .pop_if_empty()
            .extend([bucket.as_str(), "o"]);
        upload
            .query_pairs_mut()
            .append_pair("uploadType", "media")
            .append_pair("name", &path);
        let save = |bytes: &'static str, precondition: &str| {
            let response = http
                .post(upload.clone())
                .bearer_auth(token)
                .query(&[("ifGenerationMatch", precondition)])
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .body(bytes)
                .send();
            async move {
                let payload: Value = response.await?.error_for_status()?.json().await?;
                anyhow::Ok(
                    payload["generation"]
                        .as_str()
                        .ok_or_else(|| anyhow::anyhow!("missing generation"))?
                        .to_owned(),
                )
            }
        };
        let mut created = Vec::new();
        let result = async {
            created.push(save("0123456789", "0").await?);
            let pinned = CloudObject::open_with(&http, token, &bucket, &path).await?;
            anyhow::ensure!(pinned.size == 10, "wrong package size");
            anyhow::ensure!(
                pinned
                    .download_with(&http, token, Some((4, 7)))
                    .await?
                    .bytes()
                    .await?
                    == "4567",
                "wrong range bytes"
            );
            created.push(save("abcdefghij", &created[0]).await?);
            let latest = CloudObject::open_with(&http, token, &bucket, &path).await?;
            anyhow::ensure!(
                pinned
                    .download_with(&http, token, None)
                    .await?
                    .bytes()
                    .await?
                    == "0123456789",
                "old version unavailable"
            );
            anyhow::ensure!(
                latest
                    .download_with(&http, token, None)
                    .await?
                    .bytes()
                    .await?
                    == "abcdefghij",
                "wrong current version"
            );
            anyhow::Ok(())
        }
        .await;
        let mut url = Url::parse("https://storage.googleapis.com/storage/v1/b/").unwrap();
        url.path_segments_mut()
            .unwrap()
            .pop_if_empty()
            .extend([bucket.as_str(), "o", &path]);
        for generation in created {
            http.delete(url.clone())
                .bearer_auth(token)
                .query(&[("generation", generation)])
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
        }
        result.unwrap();
    }
}
