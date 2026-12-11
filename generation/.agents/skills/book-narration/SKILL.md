---
name: book-narration
description: Generate and validate recorded narration for this project's Spanish, English and Russian book editions on the local generation machine through the separate Codex App Server speech worker.
---

Run commands from the repository root. This skill applies only to local generation; backend deployment and reader API changes do not require it.

Use `npm run book:generate -- books/la-luz-del-faro speech` after text generation. Read `generation/narration.ts` for the installed protocol implementation. Translation uses `gpt-6.2-sol`; speech uses the runtime's realtime voice model, independently of translation.

Use warm, clear adult storytelling with natural sentence pauses. Keep Inés consistent (ee-NESS in Spanish). Preserve the approved edition verbatim; do not read headings, directions, IDs or markup. Work one passage at a time to bound regeneration. A passage is the checkpoint and retry unit.

Speech must own its App Server process. Supply an API credential as `NARRATION_API_KEY` outside source control; ChatGPT authentication does not support this runtime's realtime speech. Never send this credential to the translation adapter or print it. Keep the translator's tool-free runtime unchanged.

Capture PCM from output audio notifications, retaining sample rate and channels. Wait for completed assistant transcript, stop the session, and compare normalized spoken words to the requested text. Reject missing audio, changed format, truncated streams, mismatching transcripts and timeouts. Retry a failed chunk at most three times. Do not substitute silence or estimated timings when credentials or speech are unavailable.

After speech, run alignment using local Montreal Forced Aligner 3.3.9 and matching upstream release dictionary/acoustic models. `generation/align.py` maps aligned normalized tokens back to stable displayed word IDs, rejects missing/OOV words and writes millisecond timings. Review pronunciation and listening quality in both English and Russian. Run package validation before publishing. Checksums alone do not establish narration quality.

Checkpoints bind model, voice, source, translation and implementation revision. Restarting reuses completed matching chunks; changed inputs require regeneration. The generation kernel lock releases automatically when the worker exits. Independent recorder locks require checking the prior process before removing an abandoned `work/record-<language>.lock`.
