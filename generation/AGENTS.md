# Local book generation

This directory owns the book studio, generation worker, text and speech adapters,
alignment tools, prompts, and generation skills under `.agents/skills/`.
Run its commands from the repository root. Book inputs and outputs remain in
`books/` and `artifacts/`; `.runtime/` contains local tools and private state.

Keep generation dependencies out of `server/`. The backend accepts completed,
validated `.bookpack` files through the publication workflow. It never invokes
generation skills or receives translation/narration credentials.
