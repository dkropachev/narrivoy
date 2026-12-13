use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use reqwest::{Client, Method, Url};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{Mutex, OnceCell};

use crate::{
    commerce::{self, CreditReceipt, MembershipOrder, MembershipReceipt},
    db::{Error, Result, setting},
    ownership::{Purchase, PurchaseState},
};

const PLAY_SCOPE: &str = "https://www.googleapis.com/auth/androidpublisher";
pub const STORAGE_SCOPE: &str = "https://www.googleapis.com/auth/devstorage.read_only";

#[async_trait]
pub trait Play: Send + Sync {
    async fn voided_purchases(&self, start: i64, end: i64, page: Option<&str>) -> Result<Value>;
    async fn verify(&self, product: &str, token: &str) -> Result<Purchase>;
    async fn acknowledge(&self, product: &str, token: &str) -> Result<()>;
    async fn credit_receipt(&self, product: &str, token: &str) -> Result<CreditReceipt>;
    async fn consume(&self, product: &str, token: &str) -> Result<()>;
    async fn membership_receipt(&self, token: &str) -> Result<MembershipReceipt>;
    async fn membership_orders(
        &self,
        product: &str,
        token: &str,
        orders: &[String],
    ) -> Result<Vec<MembershipOrder>>;
    async fn acknowledge_membership(&self, product: &str, token: &str) -> Result<()>;
}

#[async_trait]
pub trait Identity: Send + Sync {
    async fn reader(&self, token: &str) -> Result<String>;
    async fn verified_email(&self, _token: &str) -> Result<Option<String>> {
        Ok(None)
    }
    async fn notification(&self, token: &str) -> Result<()>;
}

#[derive(Clone)]
pub struct Google {
    pub http: Client,
    adc: Arc<OnceCell<Arc<dyn gcp_auth::TokenProvider>>>,
    metadata_tokens: Arc<Mutex<HashMap<&'static str, (Instant, String)>>>,
    keys: Arc<Mutex<Option<SigningKeys>>>,
    pub package: String,
    client_id: String,
    pubsub_audience: String,
    pubsub_email: String,
}

struct SigningKeys {
    expires: Instant,
    fetched: Instant,
    keys: HashMap<String, DecodingKey>,
}

#[derive(Deserialize)]
struct Claims {
    sub: String,
    iat: i64,
    exp: i64,
    email: Option<String>,
    email_verified: Option<bool>,
}

impl Google {
    pub fn new() -> anyhow::Result<Self> {
        Ok(Self {
            http: Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .read_timeout(Duration::from_secs(30))
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            adc: Arc::default(),
            metadata_tokens: Arc::default(),
            keys: Arc::default(),
            package: setting("ANDROID_PACKAGE", "com.bluegrain.narrivoy"),
            client_id: setting("GOOGLE_CLIENT_ID", ""),
            pubsub_audience: setting("PUBSUB_AUDIENCE", ""),
            pubsub_email: setting("PUBSUB_SERVICE_EMAIL", ""),
        })
    }

    pub async fn token(&self, scope: &'static str) -> Result<String> {
        let unavailable = || Error::http(503, "Google service credentials are unavailable");
        // Cloud Run's attached identity needs a scoped token for Android Publisher.
        if (std::env::var_os("K_SERVICE").is_some() || std::env::var_os("CLOUD_RUN_JOB").is_some())
            && std::env::var_os("GOOGLE_APPLICATION_CREDENTIALS").is_none()
        {
            let mut cache = self.metadata_tokens.lock().await;
            if let Some((_, token)) = cache
                .get(scope)
                .filter(|(expiry, _)| *expiry > Instant::now())
            {
                return Ok(token.clone());
            }
            #[derive(Deserialize)]
            struct Token {
                access_token: String,
                expires_in: u64,
            }
            let token: Token = self.http.get("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token")
                .header("Metadata-Flavor", "Google").query(&[("scopes", scope)])
                .timeout(Duration::from_secs(10)).send().await.map_err(|_| unavailable())?
                .error_for_status().map_err(|_| unavailable())?.json().await.map_err(|_| unavailable())?;
            cache.insert(
                scope,
                (
                    Instant::now() + Duration::from_secs(token.expires_in.saturating_sub(60)),
                    token.access_token.clone(),
                ),
            );
            return Ok(token.access_token);
        }
        let provider = self
            .adc
            .get_or_try_init(gcp_auth::provider)
            .await
            .map_err(|_| unavailable())?;
        Ok(provider
            .token(&[scope])
            .await
            .map_err(|_| unavailable())?
            .as_str()
            .to_owned())
    }

    async fn claims(&self, token: &str, audience: &str) -> anyhow::Result<Claims> {
        let header = decode_header(token)?;
        anyhow::ensure!(
            header.alg == Algorithm::RS256,
            "Unexpected Google signing algorithm"
        );
        let kid = header
            .kid
            .ok_or_else(|| anyhow::anyhow!("Missing Google key ID"))?;
        let mut cache = self.keys.lock().await;
        let now = Instant::now();
        if cache.as_ref().is_none_or(|keys| {
            keys.expires <= now
                || (!keys.keys.contains_key(&kid)
                    && now.duration_since(keys.fetched) >= Duration::from_secs(30))
        }) {
            let response = self
                .http
                .get("https://www.googleapis.com/oauth2/v3/certs")
                .timeout(Duration::from_secs(10))
                .send()
                .await?
                .error_for_status()?;
            let age = response
                .headers()
                .get("cache-control")
                .and_then(|header| header.to_str().ok())
                .and_then(|value| {
                    value
                        .split(',')
                        .find_map(|part| part.trim().strip_prefix("max-age="))
                })
                .and_then(|value| value.parse::<u64>().ok())
                .unwrap_or(300)
                .min(86400);
            #[derive(Deserialize)]
            struct Key {
                kid: String,
                n: String,
                e: String,
            }
            #[derive(Deserialize)]
            struct KeyResponse {
                keys: Vec<Key>,
            }
            let mut keys = HashMap::new();
            for key in response.json::<KeyResponse>().await?.keys {
                keys.insert(key.kid, DecodingKey::from_rsa_components(&key.n, &key.e)?);
            }
            *cache = Some(SigningKeys {
                expires: now + Duration::from_secs(age),
                fetched: now,
                keys,
            });
        }
        let key = cache
            .as_ref()
            .and_then(|keys| keys.keys.get(&kid))
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("Unknown Google signing key"))?;
        drop(cache);
        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_audience(&[audience]);
        validation.set_issuer(&["accounts.google.com", "https://accounts.google.com"]);
        validation.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
        validation.leeway = 300;
        let claims = decode::<Claims>(token, &key, &validation)?.claims;
        let now = Utc::now().timestamp();
        anyhow::ensure!(
            !claims.sub.is_empty() && claims.iat <= now + 300 && claims.exp <= now + 86400,
            "Invalid Google token claims"
        );
        Ok(claims)
    }

    fn play_url(&self, suffix: &[&str]) -> Url {
        let mut url =
            Url::parse("https://androidpublisher.googleapis.com/androidpublisher/v3/applications/")
                .unwrap();
        url.path_segments_mut()
            .unwrap()
            .pop_if_empty()
            .push(&self.package)
            .extend(suffix);
        url
    }

    fn product_url(&self, product: &str, token: &str, operation: &str) -> Url {
        self.play_url(&[
            "purchases",
            "products",
            product,
            "tokens",
            &format!("{token}{operation}"),
        ])
    }

    async fn play_request(&self, url: Url, method: Method, missing: &str) -> Result<Value> {
        let unavailable = || Error::http(503, "Google Play verification is unavailable");
        let token = self.token(PLAY_SCOPE).await.map_err(|_| unavailable())?;
        let mut request = self
            .http
            .request(method.clone(), url)
            .bearer_auth(token)
            .timeout(Duration::from_secs(20));
        if method == Method::POST {
            request = request.json(&json!({}));
        }
        let response = request.send().await.map_err(|_| unavailable())?;
        match response.status().as_u16() {
            404 | 410 => Err(Error::http(422, missing)),
            status if (200..300).contains(&status) => {
                if method == Method::POST {
                    Ok(Value::Null)
                } else {
                    response.json().await.map_err(|_| unavailable())
                }
            }
            _ => Err(unavailable()),
        }
    }

    async fn commerce_request(&self, url: Url, method: Method) -> Result<Value> {
        self.play_request(url, method, "Google Play purchase record is unavailable")
            .await
    }
}

#[async_trait]
impl Identity for Google {
    async fn reader(&self, token: &str) -> Result<String> {
        if self.client_id.is_empty() {
            return Err(Error::http(503, "Google sign-in is not configured"));
        }
        self.claims(token, &self.client_id)
            .await
            .map(|claims| claims.sub)
            .map_err(|_| Error::http(401, "Invalid or expired Google ID token"))
    }

    async fn verified_email(&self, token: &str) -> Result<Option<String>> {
        let claims = self
            .claims(token, &self.client_id)
            .await
            .map_err(|_| Error::http(401, "Invalid or expired Google ID token"))?;
        Ok(claims.email.filter(|_| claims.email_verified == Some(true)))
    }

    async fn notification(&self, token: &str) -> Result<()> {
        if self.pubsub_audience.is_empty() || self.pubsub_email.is_empty() {
            return Err(Error::http(503, "Play notifications are not configured"));
        }
        let invalid = || Error::http(401, "Invalid notification identity");
        let claims = self
            .claims(token, &self.pubsub_audience)
            .await
            .map_err(|_| invalid())?;
        if claims.email_verified != Some(true)
            || claims.email.as_deref() != Some(&self.pubsub_email)
        {
            return Err(invalid());
        }
        Ok(())
    }
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

#[async_trait]
impl Play for Google {
    async fn voided_purchases(&self, start: i64, end: i64, page: Option<&str>) -> Result<Value> {
        let mut url = self.play_url(&["purchases", "voidedpurchases"]);
        {
            let mut query = url.query_pairs_mut();
            query
                .append_pair("type", "1")
                .append_pair("startTime", &start.to_string())
                .append_pair("endTime", &end.to_string());
            if let Some(page) = page {
                query.append_pair("token", page);
            }
        }
        self.commerce_request(url, Method::GET).await
    }

    async fn verify(&self, product: &str, token: &str) -> Result<Purchase> {
        let data = self
            .play_request(
                self.product_url(product, token, ""),
                Method::GET,
                "Purchase token is unavailable; entitlement not granted",
            )
            .await?;
        let state = PurchaseState::from_play(data["purchaseState"].as_i64())
            .ok_or_else(|| Error::http(503, "Google Play verification is unavailable"))?;
        Ok(Purchase {
            state,
            account: text(&data["obfuscatedExternalAccountId"]),
            acknowledged: data["acknowledgementState"] == 1,
        })
    }

    async fn acknowledge(&self, product: &str, token: &str) -> Result<()> {
        self.commerce_request(
            self.product_url(product, token, ":acknowledge"),
            Method::POST,
        )
        .await
        .map_err(|_| Error::http(503, "Purchase recorded; acknowledgement will be retried"))?;
        Ok(())
    }

    async fn credit_receipt(&self, product: &str, token: &str) -> Result<CreditReceipt> {
        let data = self
            .commerce_request(self.product_url(product, token, ""), Method::GET)
            .await?;
        let invalid = || Error::http(422, "Unexpected credit pack purchase");
        let state = PurchaseState::from_play(data["purchaseState"].as_i64()).ok_or_else(invalid)?;
        if data.get("quantity").is_some_and(|quantity| quantity != 1) {
            return Err(invalid());
        }
        Ok(CreditReceipt {
            state,
            account: text(&data["obfuscatedExternalAccountId"]),
            order: text(&data["orderId"]),
            consumed: data["consumptionState"] == 1,
        })
    }

    async fn consume(&self, product: &str, token: &str) -> Result<()> {
        self.commerce_request(self.product_url(product, token, ":consume"), Method::POST)
            .await?;
        Ok(())
    }

    async fn membership_receipt(&self, token: &str) -> Result<MembershipReceipt> {
        let data = self
            .commerce_request(
                self.play_url(&["purchases", "subscriptionsv2", "tokens", token]),
                Method::GET,
            )
            .await?;
        subscription_receipt(&data)
    }

    async fn membership_orders(
        &self,
        product: &str,
        token: &str,
        ids: &[String],
    ) -> Result<Vec<MembershipOrder>> {
        let plan =
            commerce::membership(product).ok_or_else(|| Error::http(422, "Unknown membership"))?;
        let mut verified = Vec::with_capacity(ids.len());
        let mut url = self.play_url(&["orders:batchGet"]);
        url.query_pairs_mut()
            .extend_pairs(ids.iter().map(|id| ("orderIds", id)));
        let payload = self.commerce_request(url, Method::GET).await?;
        for id in ids {
            let invalid = || Error::http(503, "Google Play did not confirm the membership order");
            let order = payload["orders"]
                .as_array()
                .and_then(|orders| orders.iter().find(|order| order["orderId"] == *id))
                .ok_or_else(invalid)?;
            if order["purchaseToken"] != token
                || !order["lineItems"].as_array().is_some_and(|items| {
                    items.iter().any(|item| {
                        item["productId"] == plan.product_id
                            && item["subscriptionDetails"]["basePlanId"].as_str()
                                == plan.base_plan_id
                    })
                })
            {
                return Err(invalid());
            }
            let state = order["state"].as_str().unwrap_or_default();
            if matches!(state, "PENDING" | "STATE_UNSPECIFIED") {
                return Err(Error::http(503, "Membership payment is still processing"));
            }
            let units = order["total"]["units"]
                .as_str()
                .and_then(|units| units.parse::<i64>().ok())
                .or_else(|| order["total"]["units"].as_i64())
                .unwrap_or(0);
            let paid = matches!(state, "PROCESSED" | "PARTIALLY_REFUNDED" | "PENDING_REFUND")
                && (units > 0 || order["total"]["nanos"].as_i64().unwrap_or(0) > 0);
            verified.push(MembershipOrder {
                id: id.clone(),
                paid,
                voided: state == "REFUNDED",
            });
        }
        Ok(verified)
    }

    async fn acknowledge_membership(&self, product: &str, token: &str) -> Result<()> {
        self.commerce_request(
            self.play_url(&[
                "purchases",
                "subscriptions",
                product,
                "tokens",
                &format!("{token}:acknowledge"),
            ]),
            Method::POST,
        )
        .await?;
        Ok(())
    }
}

fn expiry(item: &Value) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(item["expiryTime"].as_str()?)
        .ok()
        .map(|date| date.to_utc())
}

pub(crate) fn subscription_receipt(data: &Value) -> Result<MembershipReceipt> {
    let line = data["lineItems"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| {
            item["productId"]
                .as_str()
                .and_then(commerce::membership)
                .is_some_and(|plan| {
                    item["offerDetails"]["basePlanId"].as_str() == plan.base_plan_id
                        && item["autoRenewingPlan"].is_object()
                })
        })
        .rev()
        .max_by_key(|item| expiry(item))
        .ok_or_else(|| Error::http(422, "Purchase is not the Narrivoy membership"))?;
    let state = data["subscriptionState"].as_str().unwrap_or_default();
    let next_product = text(&line["deferredItemReplacement"]["productId"]);
    let paid = matches!(
        state,
        "SUBSCRIPTION_STATE_ACTIVE"
            | "SUBSCRIPTION_STATE_IN_GRACE_PERIOD"
            | "SUBSCRIPTION_STATE_CANCELED"
    );
    let status = match state {
        "SUBSCRIPTION_STATE_PENDING" => "pending",
        "SUBSCRIPTION_STATE_CANCELED" => "ending",
        "SUBSCRIPTION_STATE_ACTIVE"
            if line["autoRenewingPlan"]["autoRenewEnabled"] == false && next_product.is_none() =>
        {
            "ending"
        }
        "SUBSCRIPTION_STATE_ACTIVE" => "active",
        _ => "billing",
    };
    Ok(MembershipReceipt {
        product: line["productId"].as_str().unwrap().into(),
        account: text(&data["externalAccountIdentifiers"]["obfuscatedExternalAccountId"]),
        access_until: if paid { expiry(line) } else { None },
        order: text(&line["latestSuccessfulOrderId"]),
        acknowledged: data["acknowledgementState"] == "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        ended: matches!(
            state,
            "SUBSCRIPTION_STATE_EXPIRED" | "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED"
        ),
        status,
        next_product,
        linked_token: text(&data["linkedPurchaseToken"]),
    })
}
