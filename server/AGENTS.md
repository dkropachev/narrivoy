# Backend API

This directory owns reader identity, catalog, ownership, families, Play purchase
verification, package delivery, database migrations and publication jobs.
The reader API and Cloud Run jobs are built from the root Cargo manifest.
Local generation and its credentials stay outside this directory and image.

Use `.agents/skills/backend-deploy/SKILL.md` for Google Cloud preparation and
deployment. Local studio or book creation tasks belong in `generation/`.
Skills and local credentials must stay outside the runtime image.
