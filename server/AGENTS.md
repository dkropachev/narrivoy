# Backend API

This directory owns reader identity, catalog, ownership, families, Play purchase
verification, package delivery, database migrations and publication jobs.
It may import `shared/`; it must not import `generation/` or load its skills.

Use `.agents/skills/backend-deploy/SKILL.md` for Google Cloud preparation and
deployment. Local studio or book creation tasks belong in `generation/`.
Skills and local credentials must stay outside the runtime image.
