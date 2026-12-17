# Narrivoy · Language from Books

<img src="branding/narrivoy/icon-512.png" alt="Narrivoy book-and-sail icon" width="80" height="80">

[![Checks](https://github.com/dkropachev/narrivoy/actions/workflows/ci.yml/badge.svg)](https://github.com/dkropachev/narrivoy/actions/workflows/ci.yml)

The Narrivoy icon is an open book shaped like a sail, with an amber bookmark suggesting an N. [Icon preview and downloads](branding/narrivoy/index.html) include store artwork and launcher mask checks. Android launcher resources and the local studio use this artwork.

The approved masters live in `branding/narrivoy/`. Run `python3 branding/narrivoy/export-assets.py` (requires ffmpeg) to refresh Android launcher/library resources, studio favicon/touch/shortcut icons, store and OAuth artwork, and the downloadable icon kit. Android's launch screen and task switcher use the launcher identity; the library header uses the same mark. The reading surface keeps its focus on the book.

Native Android story reader, Rust reader API, TypeScript book studio, and a reusable Codex generation pipeline. Reading language and explanation language are independent. A single ownership record unlocks every edition.

## Code and skill boundaries

- `server/` owns the Rust/Axum reader API, identity, families, purchases, storage and publication jobs. Its deployment skill is `server/.agents/skills/backend-deploy/`.
- `generation/` owns the local studio UI/API, generation worker, text/speech adapters and alignment. Its narration skill is `generation/.agents/skills/book-narration/`.
- `shared/` owns the TypeScript book schemas, package validation and file helpers used by local generation.
- `books/`, `artifacts/` and `.runtime/` remain local content, outputs and tool state. They are excluded from the API image along with all skills and generation code.

`cargo run --locked -- serve` starts the reader API. The local studio starts the same Rust API on loopback and forwards reader requests to it. Use a separate local database and `generation/.env` for the studio and worker; Generation runs and credentials stay on the workstation. The hosted back office forwards authenticated requests to that workstation. Finished `.bookpack` files enter the hosted catalog through the publication job.

Google Cloud preparation and deployment commands are in [deploy/gcp/README.md](deploy/gcp/README.md). The target is a dedicated personal-account project using Cloud Run, Cloud SQL and private Cloud Storage. Account, project and billing settings stay in ignored local configuration.

## CI and production deployment

GitHub Actions runs type checks, unit/database tests, deployment recovery tests, book validation and an isolated API image build. Pushes to `prod` run those checks, authenticate to Google Cloud through OIDC, build/push an immutable image, migrate, update Cloud Run, and verify the deployed endpoints. Initial infrastructure and Google OAuth setup must be completed first. See [CI/CD setup](deploy/gcp/CI-CD.md). Generation and its credentials remain on the local PC.

## Offline demo

Run `npm ci` and `npm run book:fixture`, then follow the [Android build instructions](#android). The fixture uses synthetic audio tones and exercises all three languages and narrator selection. Set `NARRIVOY_DEMO_BOOKPACK` to the path of your own validated package for a demo with recorded narration. Install the APK with `adb install -r android/app/build/outputs/apk/demo/debug/app-demo-debug.apk`.

## Run the reader API

Install Rust with rustup. The toolchain file selects Rust 1.94.1.

```sh
docker compose up -d postgres
cargo run --locked -- migrate
cargo run --locked -- serve
```

The API defaults to `http://127.0.0.1:3000` and the local PostgreSQL connection from `.env.example`. Export environment settings before starting it.

## Run the back office

Requires Rust, Node 24+, Docker, Java 17, Android SDK 36, and an authenticated Codex App Server runtime supporting the selected model and realtime speech.

```sh
npm ci
docker compose up -d postgres
cp generation/.env.example generation/.env
chmod 600 generation/.env
# Set GOOGLE_CLIENT_ID to the Narrivoy Google OAuth web client ID.
# Set generation API credentials locally; do not commit generation/.env.
node --env-file=generation/.env --import tsx generation/migrate.ts
node --env-file=generation/.env --import tsx generation/seed.ts
node --env-file=generation/.env --import tsx generation/studio-main.ts
# In another terminal:
node --env-file=generation/.env --import tsx generation/worker.ts
```

Open `/admin/` on the configured [production API origin](deploy/gcp/README.md#current-state) and sign in with your Narrivoy Google account. A standalone local studio can be opened at <http://localhost:3000/admin/>. **Book onboarding**, **Books**, and **Book sales** share this back office and sign-in. Mark that account as an administrator in the local database using the command below. The studio checks Codex when you open an editing section. If needed, select **Sign in to Codex**, open the browser sign-in link and enter the device code. ChatGPT device-code sign-in must be enabled for that account. Select a book to preview editions and scenes, inspect jobs, edit translations, generate, or publish. Source import accepts the manuscript JSON described in [Generate a book](#generate-a-book). Translation edits require text, narration and alignment regeneration. Use a new book version for source edits.

## Admin access and book sales

Open **Book sales** in the back office. Add the back-office origin to the authorized JavaScript origins on the Narrivoy Google OAuth client. The hosted back office reads production sales directly. A standalone local studio uses the local reader by default. Set `BACKOFFICE_SALES_ORIGIN` in `generation/.env` to the production API HTTPS origin for live sales. That setting uses the signed-in administrator’s Google credential against the production reader, which also checks its own administrator role. Apply `server/schema.sql` before granting any roles.

Sign in once to register the account. If it needs administrator access, the portal displays its Narrivoy account ID. From a trusted shell configured for the intended database, run `npm run admin:role -- grant ACCOUNT_ID` or `npm run admin:role -- revoke ACCOUNT_ID`. The hosted site checks the hosted reader’s administrator role before calling the workstation. A standalone local studio checks its own database.

The dashboard shows verified direct Google Play purchases, credit redemptions and reversals per title. Some redemptions use starter credits. For revenue and settlement amounts, use Play Console. Administrators can add any published book to their library without a wallet debit. These entitlements share with their family and stay in their library after role removal.

The server binds loopback by default. For deployment, use TLS and a reverse proxy, set `HOST` deliberately, keep PostgreSQL private, provision secrets separately, and run both server and worker under a process supervisor. Back up PostgreSQL, `books/`, and the package directory together. No data is published to an external host by local build commands.

### Connect an Android debug build to the local studio

Use the same Google OAuth web client ID for the local server and Android
build. Register the browser's HTTPS hostname as an authorized JavaScript
origin in Google Auth Platform. Google also supports localhost for development.

For a USB-connected test device, run these commands from the repository root
after starting the studio on port 3000 and configuring Java 17 and the
Android SDK.

```sh
export BACKEND_URL=http://127.0.0.1:3000
export GOOGLE_WEB_CLIENT_ID=your-web-client.apps.googleusercontent.com
export NARRIVOY_LOCAL_BUILD=true
adb reverse tcp:3000 tcp:3000
cd android
./gradlew :app:assembleProductionDebug
adb install -r app/build/outputs/apk/production/debug/app-production-debug.apk
```

**Narrivoy Local** has its own application ID. To sign in from that build,
register `com.bluegrain.narrivoy.local` and its debug signing certificate as
an Android OAuth client in the same Google project.

## Generate a book

Supply your manuscript in `books/example-book/source.json`. Set `id`, `version`, `title`, `author` and `language`. The format 1 generator expects six Spanish passages. Each passage has `id`, `title`, `text` and one entry in `beats` with `id`, `action`, `layerId` and an exact `phrase` from the passage. Use **Book onboarding** for EPUB or DOCX manuscripts.

Text generation uses **gpt-6.2-sol**, structured output, full-story context, bounded passage chunks and separate draft → validate calls. The transport is adapted from the adjacent translator's App Server adapter; provenance is recorded in `generation/codex-transport.ts`. Tools, network access and delegation are disabled in the inference runtime. API credentials use an isolated translation authentication directory. Speech has its own App Server process and credential; it does not add tools to the translator runtime.

Set `TRANSLATION_API_KEY` and `NARRATION_API_KEY` in the private `generation/.env` environment file. They may use the same project credential; the workers receive separate environment variables. Speech requires API-key authentication in the tested runtime. `NARRATION_VOICE` defaults to `cedar`. `CODEX_BINARY` selects the text executable; `NARRATION_CODEX_BINARY` independently selects speech. Pin compatible versions for the text and speech runtimes. Do not reuse a SQLite state directory across incompatible CLI versions; `CODEX_STATE_DIR` selects translation state.

```sh
node --env-file=generation/.env --import tsx generation/generate.ts books/example-book text
# Install micromamba separately, then create a local MFA environment:
micromamba create -y -p "$PWD/.runtime/mfa" -c conda-forge montreal-forced-aligner=3.3.9
python3 generation/setup-mfa.py
node --env-file=generation/.env --import tsx generation/generate.ts books/example-book speech
node --env-file=generation/.env --import tsx generation/generate.ts books/example-book align
npm run book:pack -- books/example-book
npm run book:validate -- artifacts/example-book-v1.bookpack
```

`all` runs text, speech and alignment in order. `generation/record.ts <book-dir> <es|en|ru>` can record already-approved passages independently. The project-local narration skill is [generation/.agents/skills/book-narration/SKILL.md](generation/.agents/skills/book-narration/SKILL.md).

Speech captures completed PCM audio, checks the returned spoken transcript word for word, and retries a failed passage at most three times. Alignment uses local Montreal Forced Aligner with matching dictionary/acoustic models downloaded directly from pinned upstream GitHub releases. Model URLs and SHA-256 values are retained in narration provenance. No remote model-hosting service is used for alignment.

Checkpoints bind input content, model settings and generation revision; completed matching work is reused. The worker uses database leases and heartbeats. An interrupted job becomes failed and can be retried. Generation uses a Linux kernel lock (`flock`), which releases automatically if its worker dies; the lock file itself can remain on disk. Independent `generation/record.ts` runs use a separate per-language lock: confirm the prior recorder is gone before removing an abandoned `work/record-<language>.lock`. Do not run an independent recorder concurrently with the pipeline speech stage. Changes to approved text invalidate explanations, speech and alignment.

Keep scene backgrounds, cover artwork and separate animation layers in the book’s `assets/` directory. Scene coordinates and cues travel inside the package and can be adjusted in the studio.

## Onboard a manuscript

In the hosted back office, open **Book onboarding** (`/admin/#onboarding`)
and sign in with your administrator account. **Submitted books** lists the
sourcing catalog with its editions and source links. Select a book to open its
existing run or prepare a manuscript upload. The list is stored in the hosted
database and is available when the generation worker is offline. Use **Catalog
statistics** to count titles by age range, intended readers, and pipeline stage.
The stages are retained from the last successful run refresh.

For manuscript processing, keep the studio worker running and connect Codex if
prompted. Upload the
manuscript, select the source language, and enter the target languages and
persona IDs. The run starts on the studio machine.
You can return to it from **Onboarding runs** to check progress, stop or resume
it, or open **Review Suno takes** to inspect rejected takes and their findings.
Eligible takes have a separate download approval control.

Once the bundle is verified, open **Review Studio** from Book status or the run.
Read the passage text and inspect the illustrations in each language. The last
text and illustration approval queues animation automatically. If animation
blocks, **Resume animation** continues from saved work.

**Final approval** opens after animation finishes, or directly after the first
review when the book has no motion to generate. Review each narration with
its synchronized illustrations, sound, and music. Add notes tied to a
passage and playback point. Review Studio displays still compositions when
the browser requests reduced motion. Approve each final edition to stage the
reader package.

Use **Bundle files** to inspect the production assets or download a ZIP.
After accepting all narrations, open **Stage reader package**, enter the author
and version, and select **Build and stage**. For a collection, enter a catalog title. The
studio packages the verified takes, synchronizes the words and artwork, mixes
the audio stems, and registers the book with cover art and excerpts. The next
Bookshop refresh picks it up in each available reading language. The browser
workflow supports Spanish, English, and Russian and requires a narration in the
manuscript language.

The browser uses the regular Codex profile described below. It checks Suno
through that profile. Set `BOOK_ONBOARD_ASR_PYTHON` or `BOOK_ONBOARD_ASR_MODEL`
in the studio environment to use a specific interpreter or local model.

`book:onboard` accepts UTF-8 text or Markdown, EPUB in spine order, and
searchable PDF. It detects story boundaries, retains source provenance, and
uses independent Codex sessions to draft and review story metadata. Approved
metadata defines scene ranges, performance directions, selected score briefs,
deliberate silence and visual continuity. Exact phrase anchors in each approved
translation drive cues inside scenes without changing recording passages.
Metadata also guides illustration layers, synthesized sound effects,
instrumental scores, and text-only Suno v6 narration. Both listening checks
must clear a take before Faster Whisper verifies it against the approved script.
The command assembles the narration and times the separate sound and music tracks.

Run from the repository root on Linux with Go 1.23 or newer, Node.js, Python
3.10 or newer, Poppler (`pdftotext` and `pdfimages`), and FFmpeg. Set up the
pinned Universal AI SDK runtime and authorize its private Codex profile. Sign
in to the `suno` MCP server in your regular local Codex profile and provide
`OPENAI_API_KEY` through your environment for image generation and audio review.

```sh
go run github.com/dkropachev/universal-ai-sdk/examples/setup@b8ed9bbdfda3d8402f749adc4f6bf0d9b3f1c699 \
  -dir .runtime/book-onboarding/sdk -providers codex -login codex
python3 -m venv .runtime/book-onboarding/asr
.runtime/book-onboarding/asr/bin/pip install -r generation/book-onboarding/requirements.txt
```

Add `-headless` to SDK setup for native device sign-in. Set
`BOOK_ONBOARD_SDK_DIR` if using an already prepared SDK directory. An example
`config.json` at the repository root is shown below.

```json
{
  "bookId": "example-book",
  "sourceLanguage": "es",
  "narrations": [
    {
      "language": "es",
      "persona": "darya"
    },
    {
      "language": "ru",
      "persona": "anton"
    }
  ],
  "asrPython": ".runtime/book-onboarding/asr/bin/python",
  "maxConcurrentAgents": 4
}
```

`maxConcurrentAgents` defaults to four and includes work waiting on providers.
Supply `approvedReferenceImages` as an optional array of PNG or JPEG paths.
Paths in the config resolve relative to that file. `asrModel` defaults to
`medium` and accepts a Faster Whisper model name or an existing local model
directory. To recheck rejected takes with a second recognizer, place an existing
Faster Whisper model in `.runtime/asr-model-large-v3` or set
`BOOK_ONBOARD_ASR_FALLBACK_MODEL` to its directory. The second recognizer follows
the same full-script and timing checks. `codexModel`, `imageModel`, and
`audioReviewModel` are optional model overrides.

Set `narrationProvider` to `codex` to use the workstation's signed-in Codex
voice through Google Chrome. Each take is independently transcribed and timed against the whole
approved passage. After repeated rejection of a long passage, a later attempt
can record its phrases separately and verify the assembled narration against
the same approved passage. Set `animatedScenes` to `true` to include reviewed motion
briefs in a CLI run. The first bundle contains complete still illustrations and
shot timings keyed to the verified narration. The studio generates motion from
those stills after editorial approval. This mode requires a source-language
narrator.

```sh
npm run book:onboard -- run manuscript.epub --config config.json
npm --silent run book:onboard -- status RUN_DIR
npm run book:onboard -- resume RUN_DIR
npm run book:onboard -- resume RUN_DIR --approve-download CLIP_ID
```

Each run lives under `.runtime/book-onboarding/runs/`. The command prints its
directory at startup. `status` shows review findings, provider IDs, hashes, and
any take awaiting approval to spend a Suno download credit. Review the clip ID
before explicitly approving it. Resume reuses verified outputs and reconciles a
pending Suno request with its retained idempotency key while the key is valid.
If a provider submission cannot be reconciled automatically, consult the saved
request and provider records before attempting another submission. A PDF page
with images but no selectable text requires inspection and may need OCR before
the workflow can proceed.

Production plans receive an initial review and up to eight fix rounds before
the run pauses for the remaining findings. Resume continues from the latest
verified review, with up to eight more fix rounds before the next pause. It
retries a timed-out checkpoint in the same round. Approved stories can generate
media while plans for later stories are reviewed in manuscript order. The run
manifest keeps book rules from reviewers and passes them to later plan authors,
fixers, and reviewers. It records the rules provided to each draft. Reviewers
use that snapshot for editorial conventions and check each draft against the
manuscript and production requirements. Approval carries forward when the
section, source, and surrounding review context are unchanged. Each fresh
session has a six-minute limit for startup and work.

Illustrations, sound effects and music cues receive up to two new candidate
reviews per run. If both candidates are rejected, resume to carry the findings
into a new candidate. Reviewed candidates and accepted media are retained.

`RUN_DIR/bundle/index.json` lists the available stories and any incomplete
story IDs. Paths in the index and cue timelines are relative to `bundle/`. The
bundle includes extracted source and provenance, approved metadata, PNGs,
and, for each narration pair, the full narration, sound, and music WAVs plus
the approved passage text and timing evidence. Verify the offline workflow
with `go -C generation/book-onboarding test -race ./...`.

### Back up and restore an onboarding run

Use restic 0.18 or later with a private off-machine repository and a recovery
password stored separately from the workstation. Set `RESTIC_REPOSITORY` and
`RESTIC_PASSWORD_FILE` in the backup environment. For a Google Cloud Storage
repository, set `GOOGLE_PROJECT_ID` and authenticate with application default
credentials or set `BOOK_ONBOARD_BACKUP_GCLOUD_ACCOUNT` to the configured gcloud
account. Run `init` once for a new repository.

```sh
python3 generation/book-onboarding/backup.py init
python3 generation/book-onboarding/backup.py backup
python3 generation/book-onboarding/backup.py snapshots RUN_ID
python3 generation/book-onboarding/backup.py --runs-dir /path/to/recovered-runs restore RUN_ID SNAPSHOT_ID
```

The backup command uses `BOOK_ONBOARD_RUNS_DIR` or the default onboarding runs
directory. It snapshots manuscripts, checkpoints, book rules, provider receipts
and media together. It skips active runs and retries them on the next scheduled
pass. Resume is available after a snapshot releases the run locks. Restic
retains changed snapshots until they are explicitly forgotten.

The included systemd user timer runs every 30 minutes. Install the script in
`~/.local/lib/narrivoy/onboarding-backup.py`, set the backup environment and
`BOOK_ONBOARD_RUNS_DIR` in `~/.config/narrivoy/onboarding-backup.env`, and install
the units from `generation/book-onboarding/systemd/` in `~/.config/systemd/user/`.
Use `systemctl --user enable --now narrivoy-onboarding-backup.timer` to schedule
it and `systemctl --user start narrivoy-onboarding-backup.service` for an immediate
snapshot. Check recent passes with `journalctl --user -u narrivoy-onboarding-backup.service`.

Use `latest` or omit the snapshot ID to restore the most recent version for a run.
Restore verifies the files and refuses to replace an existing run. To resume on a
replacement workstation, restore into the directory the studio uses for runs,
restore the configured local ASR tools and provider access, and select
**Resume run**. The backup covers onboarding runs. The reader catalog, published
packages and tool credentials have their own storage and recovery procedures.

### Use the regular signed-in Codex profile

Pass `--plain-codex` to `run` or `resume` to use the signed-in `codex` on
`PATH` and its built-in image tool. The run retains this selection on later
resumes. This mode uses the Codex profile's model for agent work and media
review. It uses no OpenAI API key or separate SDK profile.

```sh
npm run book:onboard -- run manuscript.epub --config config.json --plain-codex
npm run book:onboard -- resume RUN_DIR --plain-codex
```

The bundle identifies the audio review as waveform, spectrogram, and peak-level
inspection. Listen to the stems to judge audible seams and musical fit.
Faster Whisper still checks every Suno passage against the full approved script.

## Generate Suno narration from text locally

Suno narration uses the exact script and written delivery directions only. Never use an audio reference, saved voice, or Cover for narration. The prompt asks for native pronunciation, connected phrasing with brief breaths, and a silent background throughout. Onboarding applies the same rule to resumed work and generates fresh takes when an older checkpoint used a reference.

Run `book:narration` once the edition is ready in `reader-draft.json` or `book.json`. It uses the signed-in local Suno MCP connection. The command optionally reads persona names and written `deliveryNotes` from `audio/samples/personas.json`. Use `--catalog` for a different catalog or `--delivery` to supply written directions directly.

```sh
# Preview the request for one Russian passage.
npm run book:narration -- books/example-book --language ru --persona darya --passage s1
# Submit that passage to Suno.
npm run book:narration -- books/example-book --language ru --persona darya --passage s1 --generate
```

Omit `--passage` to process every passage in the selected edition. The default model is `v6`. Use `--model v6.1` for an audition on that model, `--attempt NAME` for a fresh batch, or `--target-seconds N` to give a clipped passage more room. The command records submissions under the book's ignored `work/suno-narration/` directory and resumes the same submission when rerun. The style review compares the applied style and exclusions with the saved request and checks for reported audio sources, saved voices, and backing music. Both listening checks must also pass before the CLI offers a take for playback. Onboarding verifies the downloaded waveform and full script.

Each audition saves its findings and playback links in `review.json`, including when every take is rejected. Read the review file to inspect those takes. The CLI checks the remaining passages after a rejected take and reports any passage that did not clear.

## Generate book ambience locally

Use the [book-ambience skill](.agents/skills/book-ambience/SKILL.md) and
[agent](.codex/agents/book-ambience.toml) to extract environmental sound cues from
an edition. The cue plan ties each sound to the passage that supports it. A
different narration can use the same plan with its own word timings.

```sh
npm run book:ambience -- books/example-book books/example-book/ambience/es.json
```

This prints the timed Spanish cue plan. Once the plan has local sound assets,
add `--output NEW_DIR` to render a separate WAV and its timing manifest.

## Book package

A `.bookpack` includes `book.json`, `source.json`, `narration.json`, WAV audio, artwork, and `checksums.json`. The original package format uses six scenes, three editions, MFA timing, and word explanations. The onboarding portal builds format 2 packages for the updated reader. They contain the available editions, Whisper word timings, and artwork for the manuscript's passages. Onboarding currently publishes without contextual word explanations. Runtime scene state is a pure function of the edition and playback position. Silent reading uses the visible passage's final composition. Reduced motion uses static compositions. Animation never advances on a separate wall clock.

Validation checks schemas, language/word coverage, unique IDs, timing order, beat and cue references, source preservation, audio hashes and duration, transcript evidence, archive paths, byte limits, and every file checksum. Publication creates an immutable content-addressed package and records its SHA-256 in the catalog. The Android installer verifies the catalog hash, all file checksums and references in staging, then switches an installation pointer. Interrupted downloads retain a `.partial` file and resume with HTTP Range and If-Range; incomplete packages never replace a working installation.

Set optional Bookshop categories in `source.json`, for example `"classification": {"audiences": ["kids"], "type": "short-story"}`. Generation carries them into `book.json` for publication. Audiences can include `kids`, `teens`, or `adults`. Book types are `short-story`, `novel`, and `nonfiction`. An unclassified title appears when the corresponding filter is set to All. Updating a published title’s classification follows the same versioning rules as any other package change.

## Android

```sh
cd android
# Set ANDROID_HOME or create local.properties with sdk.dir=/path/to/sdk.
JAVA_HOME=/path/to/jdk17 ./gradlew :app:assembleDemoDebug
# APK: app/build/outputs/apk/demo/debug/app-demo-debug.apk
```

The demo bundles the generated test fixture or the package at `NARRIVOY_DEMO_BOOKPACK` for offline use. The production build uses the configured catalog and entitlement checks.

```sh
./gradlew :app:assembleProductionRelease \
  -PBACKEND_URL=https://books.example.com \
  -PGOOGLE_WEB_CLIENT_ID=your-web-client.apps.googleusercontent.com
```

Production release output is unsigned until signed with your Play app signing/upload configuration. Configure Google sign-in for the Android application ID `com.bluegrain.narrivoy` and the upload/app-signing certificates. Use the web OAuth client ID as the backend token audience and Android `GOOGLE_WEB_CLIENT_ID`.

Tap **Bookshop** at the bottom of Books to browse covers, check prices, and open reading previews. Search by title or author and combine audience and book-type filters. Pull inward from either side edge to open Settings. A compact 55 dp strip keeps Listen/Pause, seeking, and speed available while reading; pull up from the bottom edge for narration and follow-word options. The reader has no top app bar and stays in portrait on phones. UI language (English, Spanish, or Russian) is independent of reading and explanation languages. The installed book is shown from local storage immediately; the bundled package is installed again only when its content hash changes.

Family owners can create a group of up to six accounts and issue single-use invitation codes that expire after seven days. Members share access to all permanently claimed and currently purchased books, while each device retains its own reading progress. Leaving or deleting a family removes shared access at the next successful ownership reconciliation; independently owned books remain available. Pending or revoked purchases are never shared. Apply `server/schema.sql` before running the updated backend. The offline demo exposes the new screens and local preferences/narration controls; purchases and cross-device family sharing require the configured HTTPS backend, Google identity, and Google Play setup described below.

When the app starts with an installed edition that needs a voice choice, it lets you listen to samples and pick a narrator. The app also asks when you open an edition for which you have yet to choose a voice. Open **Voice** in the reader’s bottom panel to switch during playback. The reader keeps your place using each recording’s word timings and remembers your choice for the edition.

Media3 provides narration playback and audio focus. Tapping a word pauses playback and its scene, and opens the contextual explanation sheet. Dismissal resumes only previously active playback, two seconds before the selected word. Backgrounding always pauses. Position and silent-reading passage are persisted per book and edition; language, speed, narration, auto-scroll and motion settings survive relaunch. Installed books remain available offline using the last reconciled ownership; signing into a different account clears the previous account's cached grants before reconciliation.

## Ownership and Google Play

Set `GOOGLE_CLIENT_ID`, `ANDROID_PACKAGE`, and `GOOGLE_APPLICATION_CREDENTIALS` for a service account authorized for the app in Play Console. The reader API can restore legacy non-consumable book receipts using each book's `product_id`. Redeem credits for books in Bookshop. Buy credit packs or manage membership in Settings. Upload a signed build to a Play testing track and configure license testers before testing real billing.

Reader identity is the verified Google ID-token subject. Registration adds two starter credits once. Existing accounts keep their previous allowance of up to three permanent free claims. Claims are independent of editions. Purchases are verified server-side against Google Play and bound to the app's obfuscated reader ID. Pending purchases grant nothing. Purchased rows are committed before acknowledgement; unacknowledged rows are retried by reconciliation. Restoration reuses the purchase token. Refunds that revoke a direct purchase preserve any permanent free claim.

Interactive sign-in registers a reader through `POST /me`. Background sign-in uses `GET /me` for an existing account. Readers can delete their account from Preferences or the backend's `/account-deletion` page. The public `/privacy` page describes what is collected and retained.

Configure authenticated Pub/Sub push to `/play/notifications`, with `PUBSUB_AUDIENCE` and `PUBSUB_SERVICE_EMAIL`. The handler verifies Google OIDC identity and package name, deduplicates message IDs, then reconciles authoritative Play state. Voided-purchase notifications revoke a known token immediately. The ten-minute job checks pending payments, active subscriptions and Play's voided orders to recover missed notifications. Ownership reads also reconcile direct book purchases. Google service outages fail closed for verification and preserve the last offline cache until a successful reconciliation. A refunded book already installed offline is withdrawn when the app next successfully reconciles.

### Credit packs and membership

The shop uses one credit balance for one-time packs and membership grants. A reader can redeem credits for permanent access to all editions of a book, and family members share redeemed books under the same rules as other owned books. Membership also grants temporary access to the member catalog. When membership ends, readers keep their unused credits and previously redeemed books. Refunds that revoke payment remove the credits from that order and withdraw any book redemption funded by them.

Open **Preferences → Credits** in Settings for credit packs and purchase restoration. Open **Preferences → Membership** to see your plan. Changes between paid plans take effect at the next renewal, when the new plan's payment grants its credits. **Cancel membership in Google Play** opens the subscription settings. Once Google Play confirms cancellation, the app shows when the account will return to Free.

| US price | Credits paid out | One-time product | Monthly subscription |
|---|---:|---|---|
| $1.00 | 2 | `narrivoy_credits_2` | `narrivoy_membership_2` |
| $4.00 | 8 | `narrivoy_credits_8` | `narrivoy_membership_8` |

1. Apply `npm run db:migrate` before updating the reader API and Android app. Re-register already-published bookpacks with their existing publication manifests to populate covers and excerpts.
2. Create each Play Console credit pack with a **Buy** option and multi-quantity disabled. The reader can buy the same pack again after the server verifies and consumes the purchase.
3. Create each subscription with the auto-renewing base plan `monthly` without a trial or introductory offer. Both memberships include the member catalog. Each paid subscription order grants the credit amount in the table. Match each pack to its corresponding subscription price in every market. The Android app displays the prices returned by Play. If you previously configured the 10-credit pack or the 20-credit subscription, stop offering them to new customers. The server still recognizes their receipts.
4. Give the service account the Play Console permissions to view financial data and orders and to manage orders and subscriptions. Configure real-time developer notifications for subscriptions and one-time products on the existing `/play/notifications` Pub/Sub push endpoint. Release to a Play testing track and use license testers to check checkout, renewal, switching in both directions, cancellation, restoration, and refunds. [Billing API setup](https://developers.google.com/android-publisher/getting_started) · [Real-time notifications](https://developer.android.com/google/play/billing/rtdn-reference)

Published books default to one credit and inclusion in the member catalog. Set `books.credit_price` and `books.membership_included` to change those terms for a title. Existing free claims and direct book receipts are still recognized. The credit ledger records a purpose and reference for each debit, so a future custom-book job can use the same balance.

## Build the Play release

Set `BACKEND_URL` to the deployed HTTPS API origin and `GOOGLE_WEB_CLIENT_ID`
to the Google OAuth web client ID. Supply the upload key through
`ANDROID_UPLOAD_KEYSTORE`, `ANDROID_UPLOAD_KEY_ALIAS`,
`ANDROID_UPLOAD_STORE_PASSWORD` and `ANDROID_UPLOAD_KEY_PASSWORD` in the
environment. Keep the keystore and passwords outside the repository.

```sh
android/gradlew -p android :app:bundleProductionRelease
jarsigner -verify android/app/build/outputs/bundle/productionRelease/app-production-release.aab
```

The GitHub checks build an unsigned production bundle with test configuration.
Use the signed bundle with the real configuration for Play's internal testing
track. On Play-distributed builds, verify sign-in with the app signing
certificate, check downloads and account deletion, and run the license tester
purchase and refund flows. The [backend deployment guide](deploy/gcp/README.md)
covers the public links and cloud setup.

## Verify

```sh
npm run typecheck
npm test
cargo test --locked
npm run test:db
node --env-file=generation/.env --import tsx generation/probe.ts --speech
node --import tsx tests/acceptance.ts
cd android
JAVA_HOME=/path/to/jdk17 ./gradlew :app:testProductionDebugUnitTest
```

Unit and PostgreSQL integration tests cover scene seeking/rewind, lookup resume, reduced motion, package integrity and truncation, checkpoint invalidation, concurrent free claims, pending/purchased/refunded states, restoration, acknowledgement recovery, ownership gates and range downloads. Acceptance validates the actual complete package and checks every word and cue in every edition. Emulator screenshots and runtime logs are kept in `artifacts/verification/` when produced. Google OAuth and purchase integration require external project/Play configuration; mocked provider tests do not establish live billing readiness.

## Local book review

Run `npm run book:onboarding` and open `http://127.0.0.1:4318/`. The studio uses
FFmpeg for previews and ships with the 140-title sourcing catalog. It uses an
updated catalog from `artifacts/book-acquisition/` when both sourcing CSVs are
present. It stores review decisions and versioned media under
`.runtime/book-onboarding/` and runs independently of the reader server
and its database. Select a sourced edition to import manuscript sections.

Choose a book and edition. Adding the first issue or selecting **Start review**
locks that narration for the review. Move between passages and listen to the
narration, sounds, and mix. When you add an issue, the studio attaches the current
passage, track, and playback point. Codex uses the note to decide which passage,
production area, and timing matter within that narration. **Fix with Codex**
creates a new version and leaves the proposed fix open for verification. Use
**Request another fix** to add follow-up feedback. Accept the
latest complete version of that narration after verifying the fixes. After
accepting, select **Review another narration** to start a separate review.
Acceptance records an editorial decision locally.

Sign in with the local Codex CLI for revisions. The studio can revise text,
adjust narration pace and level, and adjust or remove existing sound cues.
Fresh recordings use `NARRATION_API_KEY` from `generation/.env`. Sections with
timed sound require fresh word alignment before a replacement recording can
be previewed with those cues. The **Onboarding report** shows sourcing coverage
and review progress across the catalog.

To start with an existing book and its recorded narration, set
`ONBOARDING_BOOK_DIR` to the local book directory containing `book.json` and its
assets. For a prepared sound mix, set `ONBOARDING_AMBIENCE` to the
directory containing the matching `render/` output from `book:ambience`.

The default bind is loopback. For access on a trusted local network, set
`ONBOARDING_HOST` to this machine's private address and `ONBOARDING_TOKEN` to a
random URL-safe token of at least 32 characters. Open the resulting tokenized
URL printed by the server. Keep one studio process per data directory.
