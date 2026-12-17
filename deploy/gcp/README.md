# Narrivoy backend deployment

Deployment targets a dedicated personal-account Google Cloud project. Copy
`config.example.json` to ignored `config.json` and fill in your own account,
project, project number, billing account, bucket, region and public privacy
contact email. Commands run from
the repository root and always select that configured account and project;
the global gcloud configuration remains unchanged. Keep this file private.
`NARRIVOY_DEPLOY_CONFIG` can select a different private JSON file.

Use **Narrivoy** as the project display name. Set `service` and
`sql_instance` to the existing resource names when configuring an existing
deployment. Runtime identities, jobs and the database password secret use
`resource_prefix` when supplied. Otherwise they use the configured service
name with its trailing `-api` removed.

## Current state

The production project is `narrivoy`. Use `python3 deploy/gcp/manage.py status`
to inspect the configured project's current resources. The `prepare` and
`image` stages prepare cloud resources and record the pushed image's exact
registry digest and source checksum in `deploy/gcp/image.json`. See
[Move production to the Narrivoy hostname](CI-CD.md#move-production-to-the-narrivoy-hostname)
for the existing deployment's name migration.

## Code and skills

| Location | Responsibility | Ships in API image |
| --- | --- | --- |
| `server/` | Reader API, identity, families, ownership, Play verification, storage, migrations, publication jobs | Compiled runtime code only |
| `server/.agents/skills/backend-deploy/` | Backend preparation, deployment and completed-package publication instructions | No |
| `generation/` | Local studio UI and API, generation worker, text and speech adapters, alignment, package creation | No |
| `generation/.agents/skills/book-narration/` | Local narration instructions | No |
| `shared/` | TypeScript book schemas, local package validation and file helpers | No |
| `books/`, `artifacts/`, `.runtime/` | Local authoring inputs, generated books, tools, checkpoints and credentials | No |

The reader API and Cloud Run jobs use a single Rust binary. The local studio
uses the same reader schema and proxies reader routes to the Rust API. The reader
schema excludes generation job tables; `generation/migrate.ts` adds those only to the local studio
database. Local studio and worker configuration lives in `generation/.env`.

```text
Local PC: generation + studio + narration skill
                      |
              validated .bookpack
                      |
               private Cloud Storage
                      |
           Cloud Run publication job
                      |
            Cloud SQL published catalog
                      |
Android --> Cloud Run reader API --> private package bytes
```

Cloud Run serves the Narrivoy back office at `/admin/` on the existing reader
service. It serves sales directly and forwards authenticated book and onboarding
operations to the studio worker on the workstation. Manuscripts, generated
assets, Codex sessions, and narration credentials are stored on the workstation.
Downloads pass through ownership checks
and preserve range requests; Cloud Storage objects remain private. Object
versions are pinned while streaming. Cloud Run's temporary filesystem is not
used for durable books. This follows the [Cloud Run runtime contract](https://docs.cloud.google.com/run/docs/container-contract).

## Finish Google sign-in setup

The production project uses Firebase Authentication provisioning to create its
Google OAuth clients. Narrivoy verifies Google ID tokens directly with the
provisioned web client ID. Use the same ID for the backend and Android builds.

For a new project or to inspect the production clients, select the configured
project in [Google Auth Platform](https://console.cloud.google.com/auth/overview)
with the project owner's account.

1. Configure the app branding as Narrivoy, use `branding/narrivoy/icon-120.png` for the app logo, and use the personal account as support and developer contact.
2. Choose an external audience. During testing, add the intended test accounts.
3. In Clients, create an OAuth client of type **Web application** named `Narrivoy backend`. Retain its client ID ending in `.apps.googleusercontent.com`. The backend verifies ID tokens; it does not need the client secret.
4. For Android sign-in, create the corresponding Android OAuth client in the same project for `com.bluegrain.narrivoy` and the signing certificate SHA-1. Use the web client ID as the Android `GOOGLE_WEB_CLIENT_ID` too. Release signing is separate from the supplied demo certificate.
5. After deploying, add the API's HTTPS origin to the web client's authorized JavaScript origins for account deletion. Use the Play **app signing** certificate SHA-1 for Android builds delivered by Google Play.

For production, use the configured Cloud Run service’s HTTPS URL as the API
origin in the Android build and for browser sign-in. Find it in the Cloud Run
console or in the output of `python3 deploy/gcp/manage.py status`. The upload certificate
registered during provisioning covers the APK signed locally. Add the Play
app-signing SHA-1 to the same project when Play assigns it.

See [Google's Credential Manager integration guide](https://developer.android.com/identity/sign-in/credential-manager-siwg) for the web-client audience and Android client setup.

## Preparation and image updates

Local deployment uses Python 3, authenticated gcloud, and Podman or Docker.
Local publication also uses Rust to validate the package before upload. The
Linux amd64 image builds with a pinned Rust toolchain and runs the compiled
reader binary as a non-root user. All skills, generation code, books and local credentials are excluded by
the Docker build context and final image copy rules.

```sh
python3 deploy/gcp/manage.py prepare
python3 deploy/gcp/manage.py image
```

`prepare` checks personal ownership, links the configured personal billing
account, enables APIs, and prepares storage, repository and identities. It stops
on failed reads instead of treating them as missing resources. `image` builds
locally, pushes with an ephemeral registry login, and records the digest. It does
not deploy the service. Registry storage and any stored book objects can incur
small charges even before a live deployment.

## Deploy when requested

After creating the web client ID:

```sh
python3 deploy/gcp/manage.py deploy \
  --google-client-id=YOUR_WEB_CLIENT_ID.apps.googleusercontent.com
```

To provision just the database and its runtime secret ahead of OAuth, run
`python3 deploy/gcp/manage.py database` after `prepare`. This starts recurring
Cloud SQL charges. The full deployment reuses the database.

This stage creates a paid PostgreSQL 17 Cloud SQL instance, a database password
in Secret Manager, the application database/user, migration/publication/
reconciliation jobs, and the Cloud Run service. It runs migrations before
starting the service. The bootstrap sends the password to Secret Manager
through stdin and to the Cloud SQL Admin API over HTTPS. The service and jobs use attached service
accounts; no Google service-account key file is shipped. The SQL connection uses
Cloud Run's authenticated Unix socket integration, with no authorized public
client networks. See [Cloud Run to Cloud SQL connections](https://docs.cloud.google.com/sql/docs/postgres/connect-run).

The initial database uses the small `db-f1-micro` Enterprise tier in one zone,
10 GB of storage with automatic growth, daily backups retained for seven days,
point-in-time recovery and deletion protection. This is an initial low-traffic
configuration without multi-zone availability. Cloud SQL continues to cost money
while idle. Increase the database tier and availability before relying on it for
larger production traffic.

The API uses at most three service instances, five database connections per
instance, and a minimum of zero instances. Scheduled reconciliation runs in a
separate Cloud Run job every ten minutes, so correctness does not depend on an
idle API container's CPU. Database advisory locking prevents overlapping global
reconciliation jobs. The script also configures an authenticated Pub/Sub push
subscription for Google Play notifications.
Give the API and job runtime identities app access in Play
Console with the order and subscription permissions needed for purchase
verification and reconciliation. The separate Play management service account
does not grant these runtime identities access.

The command prints the HTTPS service URL. Re-running it reuses named resources;
failed steps stop the release and can be retried. It refuses to deploy if backend
source inputs differ from the image's recorded checksum. Keep the password
secret and SQL user's password synchronized when rotating credentials outside
this script. Changes to existing SQL tier or backup settings require an explicit
instance update; rerunning the release does not reset them.

Use the deployed `/privacy` and `/account-deletion` URLs in the Play Console
App content forms. The public privacy inbox comes from `privacy_contact_email`
in the private configuration. For an existing service, update its
`PRIVACY_CONTACT_EMAIL` environment variable to change the contact. Update the
Play support email independently if the storefront should use the same inbox.

## Publish a finished book

Keep generation and studio databases local. After generating, reviewing and
validating the desired book, explicitly publish its completed package:

```sh
python3 deploy/gcp/manage.py publish artifacts/example-book-v1.bookpack
```

The command snapshots the package, verifies its contents and narration evidence,
uploads immutable private package/manifest objects, then executes a publication
job. The job verifies package size, SHA-256 and internal contents again before
updating the catalog transactionally. Retrying the same publication is safe.
Changed content at an already published version, or a version downgrade, is
rejected. Existing ownership remains bound to the book ID across versions.

Use `--upload-only` to stage a private package without changing the catalog.
Repeating the command after deployment reuses matching immutable objects.
Aborted uploads leave no catalog entry; never replace or remove an object that
is referenced by a published book.

## Play Console and Android

For paid books, grant the attached API and job service accounts
appropriate access to this app's purchases in Play Console. Configure the app's
real-time developer notifications topic as
`projects/YOUR_PROJECT_ID/topics/play-purchases`. The deployment grants the
Google Play notification publisher access to that topic. Product IDs, testing
track, license testers, upload/app signing and live purchase verification remain
Play Console tasks. Use the product ID configured for the published book.

Use **Narrivoy** as the public app name and `branding/narrivoy/icon-512.png` for the Play Store listing icon. The store artwork has no baked-in rounded mask. `icon-1024.png` is prepared for a future App Store listing; there is no iOS target in this workspace. These store listings and the Google OAuth consent screen have not been submitted or configured by this preparation.

Build production Android with the deployed HTTPS URL and the same web client ID:

```sh
cd android
./gradlew :app:assembleProductionRelease \
  -PBACKEND_URL=https://YOUR_SERVICE_URL \
  -PGOOGLE_WEB_CLIENT_ID=YOUR_WEB_CLIENT_ID.apps.googleusercontent.com
```

## Verification and recovery

```sh
npm run typecheck
cargo build --locked --release
cargo test --locked
npm test
# Start a disposable PostgreSQL instance, then use its explicit URL:
TEST_DATABASE_URL=postgres://books:books@127.0.0.1:55433/books npm run test:db
TEST_GCP_ACCOUNT=YOUR_PERSONAL_GOOGLE_ACCOUNT \
  TEST_PACKAGE_BUCKET=YOUR_PRIVATE_PACKAGE_BUCKET npm run test:storage
npm run book:fixture
npm run book:validate -- artifacts/narrivoy-fixture-v1.bookpack
node --import tsx tests/acceptance.ts
python3 deploy/gcp/manage.py status
```

Unit tests cover API/studio separation and the local package adapter. PostgreSQL
integration covers publication retries/versioning, concurrent free claims,
purchase/refund handling, families, access gates and streaming ranges. The live
GCS test writes a small unique temporary object, verifies range reads and reads
of a pinned older object version, then deletes the test versions. Package
acceptance validates the supplied Spanish, English and Russian book.

After deployment, check `/health`, `/catalog?language=en`, anonymous download
rejection, the back-office sign-in page, and anonymous back-office API rejection. Exercise actual Google sign-in on a signed
Android build, then complete a test purchase/refund with a Play license tester.
Local provider tests and private bucket tests do not establish live OAuth or
Play billing readiness. The Cloud SQL and Cloud Run deployment stage cannot be
verified end to end until those resources are deployed.

Cloud Run revisions retain image digests for application rollback. Keep the
previous digest before a release. Restore Cloud SQL from its backups or
point-in-time recovery when data rollback is needed. Private packages are
immutable and the bucket has object versioning; keep them alongside the
corresponding database catalog state. Local authoring inputs, checkpoints,
pronunciation overrides and generation credentials need their own PC backups.
