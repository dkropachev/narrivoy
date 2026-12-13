use std::sync::LazyLock;

use chrono::{DateTime, Utc};
use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};

use crate::{
    account,
    db::{Error, Result, timestamp},
    google::Play,
    ownership::{PurchaseState, grant_admin_book, hash, owns_book},
    wallet,
};

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    pub product_id: &'static str,
    pub credits: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_plan_id: Option<&'static str>,
}

const PACKS: [Offer; 3] = [
    Offer {
        product_id: "narrivoy_credits_2",
        credits: 2,
        base_plan_id: None,
    },
    Offer {
        product_id: "narrivoy_credits_8",
        credits: 8,
        base_plan_id: None,
    },
    Offer {
        product_id: "narrivoy_credits_10",
        credits: 10,
        base_plan_id: None,
    },
];
const MEMBERSHIPS: [Offer; 3] = [
    Offer {
        product_id: "narrivoy_membership_2",
        credits: 2,
        base_plan_id: Some("monthly"),
    },
    Offer {
        product_id: "narrivoy_membership_8",
        credits: 8,
        base_plan_id: Some("monthly"),
    },
    Offer {
        product_id: "narrivoy_membership",
        credits: 20,
        base_plan_id: Some("monthly"),
    },
];

pub fn pack(product: &str) -> Option<Offer> {
    PACKS.into_iter().find(|offer| offer.product_id == product)
}

pub fn membership(product: &str) -> Option<Offer> {
    MEMBERSHIPS
        .into_iter()
        .find(|offer| offer.product_id == product)
}

pub struct CreditReceipt {
    pub state: PurchaseState,
    pub account: Option<String>,
    pub order: Option<String>,
    pub consumed: bool,
}

pub struct MembershipReceipt {
    pub product: String,
    pub account: Option<String>,
    pub access_until: Option<DateTime<Utc>>,
    pub order: Option<String>,
    pub acknowledged: bool,
    pub ended: bool,
    pub status: &'static str,
    pub next_product: Option<String>,
    pub linked_token: Option<String>,
}

pub struct MembershipOrder {
    pub id: String,
    pub paid: bool,
    pub voided: bool,
}

const CURRENT_MEMBERSHIPS: &str = "FROM memberships m WHERE reader_id=$1 AND NOT settled
    AND NOT EXISTS (SELECT 1 FROM memberships successor WHERE successor.replaces_token=m.token)";

pub async fn access(db: &PgPool, reader: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT EXISTS (SELECT 1 {CURRENT_MEMBERSHIPS} AND access_until>now())"
    )))
    .bind(reader)
    .fetch_one(db)
    .await?)
}

pub async fn get_wallet(db: &PgPool, reader: &str) -> Result<Value> {
    let query = format!("SELECT product_id,status,next_product_id,
        CASE WHEN access_until>now() THEN access_until END AS until
        {CURRENT_MEMBERSHIPS} AND (access_until>now() OR status IN ('billing','pending'))
        ORDER BY (access_until>now()) DESC NULLS LAST,access_until DESC NULLS LAST,checked_at DESC LIMIT 1");
    let subscription = sqlx::query(sqlx::AssertSqlSafe(query))
        .bind(reader)
        .fetch_optional(db)
        .await?;
    let balance = wallet::balance(db, reader).await?;
    let admin = account::is_admin(db, reader).await?;
    let until = subscription
        .as_ref()
        .and_then(|row| row.get::<Option<DateTime<Utc>>, _>("until"));
    let books: Vec<String> = if until.is_some() {
        sqlx::query_scalar("SELECT id FROM books WHERE published AND membership_included")
            .fetch_all(db)
            .await?
    } else {
        vec![]
    };
    let current = subscription.map(|row| {
        let plan = row.get::<Option<&str>,_>("product_id").and_then(membership).unwrap_or(MEMBERSHIPS[2]);
        let next = row.get::<Option<&str>,_>("next_product_id").and_then(membership);
        json!({"productId": plan.product_id, "credits": plan.credits, "status": row.get::<&str,_>("status"),
            "nextCredits": next.map(|plan| plan.credits)})
    });
    Ok(
        json!({"balance": balance, "memberUntil": until.map(timestamp), "memberBookIds": books,
        "isAdmin": admin, "creditPacks": if admin { &[] } else { &PACKS[..2] },
        "memberships": if admin { &[] } else { &MEMBERSHIPS[..2] },
        "creditPackProductIds": PACKS.map(|pack| pack.product_id),
        "membershipProductIds": MEMBERSHIPS.map(|plan| plan.product_id),
        "creditPack": PACKS[2], "membership": MEMBERSHIPS[2], "currentMembership": current}),
    )
}

pub async fn redeem(db: &PgPool, reader: &str, book: &str, expected: i64) -> Result<Value> {
    let mut tx = db.begin().await?;
    wallet::lock_reader(&mut tx, reader).await?;
    let price: i32 = sqlx::query_scalar("SELECT credit_price FROM books WHERE id=$1 AND published")
        .bind(book)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Error::http(404, "Book is not published"))?;
    if account::is_admin(&mut *tx, reader).await? {
        grant_admin_book(&mut tx, reader, book).await?;
    } else if !owns_book(&mut *tx, reader, book).await? {
        if i64::from(price) != expected {
            return Err(Error::http(
                409,
                "The credit price changed. Refresh the shop and try again.",
            ));
        }
        wallet::spend(&mut tx, reader, book, price).await?;
    }
    let balance = wallet::balance(&mut *tx, reader).await?;
    tx.commit().await?;
    Ok(json!({"balance": balance}))
}

fn wrong_account() -> Error {
    Error::http(403, "Purchase account does not match reader")
}

async fn receipt_owner(
    db: &PgPool,
    reader: Option<&str>,
    account: Option<&str>,
    prior: Option<&str>,
) -> Result<Option<String>> {
    if let Some(known) = reader.or(prior) {
        if Some(hash(known).as_str()) != account && (prior != Some(known) || account.is_some()) {
            return Err(wrong_account());
        }
        return Ok(Some(known.to_owned()));
    }
    match account {
        Some(account) => Ok(
            sqlx::query_scalar("SELECT id FROM readers WHERE play_account_id=$1")
                .bind(account)
                .fetch_optional(db)
                .await?,
        ),
        None => Ok(None),
    }
}

pub async fn record_pack(
    db: &PgPool,
    play: &dyn Play,
    token: &str,
    product: Option<&str>,
    reader: Option<&str>,
) -> Result<()> {
    let offer = pack(product.unwrap_or(PACKS[2].product_id))
        .ok_or_else(|| Error::http(422, "Unknown credit pack"))?;
    let prior: Option<(String, String, bool)> = sqlx::query_as(
        "SELECT reader_id,product_id,settled FROM credit_pack_purchases WHERE token=$1",
    )
    .bind(token)
    .fetch_optional(db)
    .await?;
    if let Some((owner, product, settled)) = &prior {
        if reader.is_some_and(|reader| owner != reader) {
            return Err(wrong_account());
        }
        if product != offer.product_id {
            return Err(Error::http(422, "Purchase does not match the credit pack"));
        }
        if *settled {
            return Ok(());
        }
    }
    let receipt = play.credit_receipt(offer.product_id, token).await?;
    let Some(owner) = receipt_owner(
        db,
        reader,
        receipt.account.as_deref(),
        prior.as_ref().map(|row| row.0.as_str()),
    )
    .await?
    else {
        return Ok(());
    };
    let (stored_owner, stored_product, settled): (String, String, bool) = sqlx::query_as(
        "INSERT INTO credit_pack_purchases(token,reader_id,product_id) VALUES($1,$2,$3)
        ON CONFLICT(token) DO UPDATE SET token=excluded.token RETURNING reader_id,product_id,settled")
        .bind(token).bind(&owner).bind(offer.product_id).fetch_one(db).await?;
    if stored_owner != owner {
        return Err(wrong_account());
    }
    if stored_product != offer.product_id {
        return Err(Error::http(422, "Purchase does not match the credit pack"));
    }
    if settled {
        return Ok(());
    }
    match receipt.state {
        PurchaseState::Pending => return Ok(()),
        PurchaseState::Revoked => {
            if let Some(order) = receipt.order {
                wallet::void(db, &order).await?;
            }
        }
        PurchaseState::Purchased => {
            let order = receipt.order.ok_or_else(|| {
                Error::http(503, "Google Play did not return the credit pack order")
            })?;
            wallet::grant(db, &owner, &order, offer.credits).await?;
            // A concurrent device or notification may have consumed the same token.
            if !receipt.consumed
                && let Err(error) = play.consume(offer.product_id, token).await
                && !play.credit_receipt(offer.product_id, token).await?.consumed
            {
                return Err(error);
            }
        }
    }
    sqlx::query("UPDATE credit_pack_purchases SET settled=true WHERE token=$1")
        .bind(token)
        .execute(db)
        .await?;
    Ok(())
}

fn orders_to_check(latest: &str, previous: Option<&str>) -> Result<Vec<String>> {
    static SEQUENCE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(GPA\.[0-9]{4}-[0-9]{4}-[0-9]{4}-[0-9]{5})(?:\.\.([0-9]+))?$").unwrap()
    });
    if previous == Some(latest) {
        return Ok(vec![]);
    }
    let (Some(end), start) = (
        SEQUENCE.captures(latest),
        previous.and_then(|id| SEQUENCE.captures(id)),
    ) else {
        return Ok(vec![latest.into()]);
    };
    let base = &end[1];
    if previous.is_some() && start.as_ref().is_none_or(|start| &start[1] != base) {
        return Ok(vec![latest.into()]);
    }
    let history_error = || Error::http(503, "Membership order history requires reconciliation");
    let index = |captures: &regex::Captures<'_>| -> Result<i64> {
        captures.get(2).map_or(Ok(-1), |value| {
            value.as_str().parse().map_err(|_| history_error())
        })
    };
    let from = match start {
        Some(start) => index(&start)?.checked_add(1).ok_or_else(history_error)?,
        None => -1,
    };
    let to = index(&end)?;
    if i128::from(to) - i128::from(from) > 120 {
        return Err(history_error());
    }
    Ok((from..=to)
        .map(|i| {
            if i < 0 {
                base.to_owned()
            } else {
                format!("{base}..{i}")
            }
        })
        .collect())
}

pub async fn record_membership(
    db: &PgPool,
    play: &dyn Play,
    token: &str,
    reader: Option<&str>,
) -> Result<()> {
    let checked_at = Utc::now();
    let prior: Option<(String, Option<String>, bool)> =
        sqlx::query_as("SELECT reader_id,last_order_id,settled FROM memberships WHERE token=$1")
            .bind(token)
            .fetch_optional(db)
            .await?;
    if let Some((owner, _, settled)) = &prior {
        if reader.is_some_and(|reader| owner != reader) {
            return Err(wrong_account());
        }
        if *settled {
            return Ok(());
        }
    }
    let receipt = play.membership_receipt(token).await?;
    let offer =
        membership(&receipt.product).ok_or_else(|| Error::http(422, "Unknown membership"))?;
    let linked: Option<(String, Option<String>)> = match &receipt.linked_token {
        Some(linked) => {
            sqlx::query_as("SELECT reader_id,last_order_id FROM memberships WHERE token=$1")
                .bind(linked)
                .fetch_optional(db)
                .await?
        }
        None => None,
    };
    let prior_owner = prior
        .as_ref()
        .map(|row| row.0.as_str())
        .or_else(|| linked.as_ref().map(|row| row.0.as_str()));
    let Some(owner) = receipt_owner(db, reader, receipt.account.as_deref(), prior_owner).await?
    else {
        return Ok(());
    };
    if linked.as_ref().is_some_and(|row| row.0 != owner) {
        return Err(wrong_account());
    }

    let linked_order = linked.as_ref().and_then(|row| row.1.as_deref());
    let previous = prior
        .as_ref()
        .and_then(|row| row.1.as_deref())
        .or(linked_order);
    let order = receipt
        .order
        .as_deref()
        .filter(|id| receipt.next_product.is_none() && Some(*id) != linked_order);
    if let Some(order) = order {
        let orders = if receipt.linked_token.is_some() && previous.is_none() {
            vec![order.into()]
        } else {
            orders_to_check(order, previous)?
        };
        if !orders.is_empty() {
            for order in play
                .membership_orders(offer.product_id, token, &orders)
                .await?
            {
                if order.voided {
                    wallet::void(db, &order.id).await?;
                } else if order.paid {
                    wallet::grant(db, &owner, &order.id, offer.credits).await?;
                }
            }
        }
    }
    let replacement = receipt
        .linked_token
        .as_deref()
        .filter(|_| !receipt.ended && receipt.status != "pending");
    sqlx::query("INSERT INTO memberships(token,reader_id,access_until,last_order_id,settled,checked_at,product_id,status,next_product_id,replaces_token)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT(token) DO UPDATE SET access_until=excluded.access_until,last_order_id=COALESCE(excluded.last_order_id,memberships.last_order_id),
        settled=excluded.settled,checked_at=excluded.checked_at,product_id=excluded.product_id,status=excluded.status,next_product_id=excluded.next_product_id,
        replaces_token=COALESCE(excluded.replaces_token,memberships.replaces_token)
        WHERE NOT memberships.settled AND memberships.checked_at <= excluded.checked_at AND memberships.reader_id=excluded.reader_id")
        .bind(token).bind(&owner).bind(receipt.access_until).bind(order).bind(receipt.ended).bind(checked_at)
        .bind(offer.product_id).bind(receipt.status).bind(receipt.next_product).bind(replacement)
        .execute(db).await?;
    if receipt.access_until.is_some() && !receipt.acknowledged {
        play.acknowledge_membership(offer.product_id, token).await?;
    }
    Ok(())
}

pub async fn reconcile(db: &PgPool, play: &dyn Play, reader: Option<&str>) -> Result<()> {
    let packs: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT token,reader_id,product_id FROM credit_pack_purchases WHERE NOT settled AND ($1::text IS NULL OR reader_id=$1)")
        .bind(reader).fetch_all(db).await?;
    let plans: Vec<(String, String)> = sqlx::query_as(
        "SELECT token,reader_id FROM memberships WHERE NOT settled AND ($1::text IS NULL OR reader_id=$1)")
        .bind(reader).fetch_all(db).await?;
    let mut failed = false;
    for (token, reader, product) in packs {
        failed |= record_pack(db, play, &token, Some(&product), Some(&reader))
            .await
            .is_err();
    }
    for (token, reader) in plans {
        failed |= record_membership(db, play, &token, Some(&reader))
            .await
            .is_err();
    }
    if failed {
        return Err(Error::http(
            503,
            "Some Google Play payments could not be checked. Please try again.",
        ));
    }
    Ok(())
}
