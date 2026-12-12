# Narrivoy CI/CD

The public repository contains source, completed book inputs/assets, branding,
tests and example configuration. APKs and finished packages are release assets.
Credentials, signing keys, runtime state, local cloud configuration, image
records and dependency/build caches are excluded from Git.

## On every change

`Checks` runs on pushes to `main`, on pull requests, and before release
preparation and production deployment. It installs locked Node dependencies,
type-checks, runs unit/PostgreSQL tests and deployment failure tests, compiles the
API, packs and validates the completed book, runs acceptance checks and builds the
Docker image.
It also checks the Android production variant and probes the built image for
unauthenticated access to private routes. It requires no signing, generation or
deployment credentials.

## One-time project setup

1. Copy `deploy/gcp/config.example.json` to `deploy/gcp/config.json`. Fill it in
   privately and authenticate the configured personal Google owner account and
   the intended GitHub account in gcloud and gh.
2. Run `python3 deploy/gcp/manage.py prepare` and complete the Google OAuth
   web/Android setup in [the deployment guide](README.md).
3. Build the backend with `python3 deploy/gcp/manage.py image`, then run the
   initial owner-managed deployment with
   `python3 deploy/gcp/manage.py deploy --google-client-id=YOUR_WEB_CLIENT_ID.apps.googleusercontent.com`.
   This creates the paid SQL instance and runtime resources. OAuth configuration
   and this infrastructure bootstrap are required before automatic releases.
4. Run `python3 deploy/gcp/github.py --repo OWNER/narrivoy`. This configures the
   GitHub `production` environment, its `prod` branch policy, deployment variables,
   a Google Workload Identity provider and a dedicated deployment service account.
5. Keep the Android upload key at `~/.config/narrivoy/android/play-upload.p12`
   and its password at `~/.config/narrivoy/android/play-upload.password`. Set
   permissions to `0700` for the directory and `0600` for both files. Run
   `python3 deploy/gcp/github.py --repo OWNER/narrivoy --release-preparation` to
   save the key and password as GitHub environment secrets and configure private
   candidate storage.

The federation condition checks numeric repository/owner IDs, `refs/heads/prod`,
and the exact deployment workflow path. Pull requests, forks and other branches
cannot use it. The deployer has Cloud Run developer access, writer access to the
API registry and permission to use the two runtime service accounts. It has no
owner, billing, SQL administrator, project IAM administrator or Secret Manager
access. No long-lived Google key is stored in GitHub. This follows Google's
[GitHub federation guidance](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines).

## Prepare a release candidate

Run `Prepare release` on `main` from GitHub Actions or use
`gh workflow run prepare-release.yml --ref main`. The workflow runs checks,
signs and verifies the Android APK and AAB, builds the reader API image into
the private `release-candidates` registry, and writes the Android packages and
their manifest to the private release bucket. The manifest gives the source
commit, immutable image digest and package checksums. It is uploaded last.

With an authorized Google Cloud account, retrieve `manifest.json`,
`Narrivoy.apk` and `Narrivoy.aab` from the bucket's
`candidates/<commit>/<run-id>-<attempt>/` directory. The workflow keeps these
files out of the public repository, GitHub Actions artifacts and GitHub Releases.
It has no Play Console access and performs no production deploy or database changes.

GitHub supplies the Android signing secrets to the signing step through the
`release-preparation` environment, which accepts only the `main` branch. A
separate Google federation pool restricts staging access to this manual workflow
on `main`. The staging identity can write to the candidate registry and create
objects in the release bucket. Production deploy credentials and runtime data
stay separate.

## Push to production

Use this only when production deployment is approved.

```sh
git switch prod
git merge main
git push origin prod
```

`Deploy production` starts automatically for every `prod` push. A manual run is
also available when selecting the `prod` branch. The workflow:

1. Runs the same checks as CI.
2. Obtains a short-lived Google identity through GitHub OIDC.
3. Checks that the initial service, jobs and Google client ID already exist.
   Missing setup fails here before pushing an image or changing infrastructure.
4. Builds only the reader API, pushes it to Artifact Registry and records its
   immutable digest with the source checksum.
5. Updates/runs the migration job, then creates a service revision without
   routing traffic to it. Failed migration leaves the service and other jobs
   on their previous images.
6. Routes traffic to the ready revision and checks health, catalog, anonymous
   access rejection, and the absence of the local studio. Failed checks restore
   traffic to the previous ready revision and fail the workflow.
7. Updates publication/reconciliation jobs after the service checks pass.

Production jobs are serialized and an active deployment is never canceled by a
new push. A newer queued push can supersede an older queued push according to
GitHub concurrency behavior. The workflow summary records the service URL,
revision, image digest and previous revision. Actions are pinned to commit SHAs.

Database migrations must remain compatible with the previous API and jobs while
traffic is moving. Traffic rollback does not reverse a database migration. A
job update failure after successful service checks leaves the new service live
and fails the workflow; retry the release to finish the remaining job updates.
Application releases preserve SQL, IAM, secrets, OAuth, service sizing and
notification configuration. Changes to those resources remain owner-managed.

Pushing source does not publish books to the production catalog. Completed
packages are published separately through `manage.py publish` after review.
Generation continues on the local PC. Android release signing and store uploads
are separate from this backend deployment workflow.
