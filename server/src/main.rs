mod account;
mod account_pages;
mod admin;
mod api;
mod backoffice;
mod bookpack;
mod commerce;
mod db;
mod family;
mod google;
mod jobs;
mod ownership;
mod packages;
mod studio_worker;
#[cfg(test)]
mod tests;
mod wallet;

use std::{env, sync::Arc};

use anyhow::{Result, bail};
use google::Google;

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let command = match args.as_slice() {
        [command, operation, id] if command == "admin-role" => {
            return admin::change_role(&db::pool()?, operation, id).await;
        }
        [command, path] if command == "inspect-package" => return jobs::inspect(path).await,
        [command, flag] if command == "serve" && flag == "--local-reconciliation" => {
            return serve(true).await;
        }
        [] => return serve(false).await,
        [command] => command.as_str(),
        _ => bail!(
            "Expected serve, migrate, publish, reconcile, inspect-package PATH or admin-role grant|revoke ID"
        ),
    };
    if command == "serve" {
        return serve(false).await;
    }
    if matches!(command, "help" | "--help" | "-h") {
        println!(
            "narrivoy-api [serve|migrate|publish|reconcile|inspect-package PATH|admin-role grant|revoke ID]"
        );
        return Ok(());
    }
    match command {
        "migrate" => jobs::migrate(&db::pool()?).await,
        "publish" => jobs::publish(&db::pool()?, &Google::new()?).await,
        "reconcile" => jobs::reconcile(&db::pool()?, &Google::new()?).await,
        _ => bail!(
            "Expected serve, migrate, publish, reconcile, inspect-package PATH or admin-role grant|revoke ID"
        ),
    }
}

async fn serve(local_reconciliation: bool) -> Result<()> {
    let db = db::pool()?;
    sqlx::query("SELECT 1").execute(&db).await?;
    let google = Google::new()?;
    let reconciliation = if local_reconciliation {
        let db = db.clone();
        let google = google.clone();
        Some(tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(600)).await;
                if jobs::reconcile(&db, &google).await.is_err() {
                    eprintln!("Play reconciliation failed; will retry");
                }
            }
        }))
    } else {
        None
    };
    let app = api::router(api::App {
        db: db.clone(),
        packages: packages::Store::configured(google.clone()),
        android_package: google.package.clone(),
        play: Arc::new(google.clone()),
        identity: Arc::new(google),
        studio_worker: studio_worker::StudioWorker::configured()?,
    });
    let host = db::setting("HOST", "127.0.0.1");
    let port: u16 = db::setting("PORT", "3000").parse()?;
    let listener = tokio::net::TcpListener::bind((host.as_str(), port)).await?;
    println!("Book backend listening on {}", listener.local_addr()?);
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown())
        .await?;
    if let Some(task) = reconciliation {
        task.abort();
    }
    db.close().await;
    Ok(())
}

async fn shutdown() {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                .expect("install SIGTERM handler");
        tokio::select! { _ = terminate.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
    // Cloud Run allows ten seconds for a container to exit.
    tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_secs(9)).await;
        std::process::exit(1);
    });
}
