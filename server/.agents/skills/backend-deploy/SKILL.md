---
name: backend-deploy
description: Prepare or deploy this project's reader API to Google Cloud Run, and publish completed book packages. Applies to backend hosting and release operations; book writing, narration, alignment and studio operation belong to generation skills.
---

Run commands from the repository root. Read `deploy/gcp/README.md` for the
deployment stages and `deploy/gcp/config.json` for the explicit personal account,
project and region. `deploy/gcp/manage.py` passes the account and project to every
gcloud command; avoid changing the user's global work configuration.

`prepare` provisions hosting prerequisites, `image` builds and pushes the API
image, and `deploy --google-client-id CLIENT_ID` creates the paid Cloud SQL
instance, applies the schema and deploys Cloud Run. Run stages within the user's
requested scope. Preparation alone does not authorize running a live deployment.

Use `publish PATH.bookpack` only for a completed book the user wants to publish.
It validates locally, uploads an immutable private object, and asks a Cloud Run
job to validate it again before updating the catalog. Generation tools, API
credentials for narration/translation, and this skill never go into the image.

Check `/health`, `/catalog?language=en`, anonymous package access and absence of
`/admin/` after deployment. Real Google sign-in and Play purchases require their
external configuration; provider mocks do not establish live billing readiness.
