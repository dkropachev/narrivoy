---
name: book-ambience
description: Design and render a separate environmental sound track for a narrated book. Use when asked to extract story sound cues, generate or source sound effects, or synchronize ambience to passage text and narration.
---

Run from the repo root. Delegate the requested book or passages to the project agent `book-ambience` with the edition language, narration ID or local take, and output destination. The agent follows this file directly when delegated. Use the existing book edition and reviewed narration. Audio assets and working renders belong in local `work/` or `.runtime/`.

1. Read the complete assigned passage plus nearby passages for continuity. Write a small cue plan with verbatim excerpts from the target edition. Use a recurring sound ID when the same place or object returns. Choose an environmental recording long enough to cover the scene in one pass when available. Keep its natural variation and use a seamless loop only if the cue outlasts the recording. Use one-shots for actions the story actually depicts. Listen from the character's perspective. A distant horn through a closed window and the same horn outdoors may need different treatments of the same recording.
2. Distinguish present action, dialogue, memory and hypothetical events. Silence is appropriate when the scene is quiet or dialogue needs room. For example, the grandfather's warning about possible fog in *La luz del faro* stays indoors. The first ship horn belongs at the explicitly heard horn in the next passage. The two short reply blasts use the same horn later. Treat implied Foley, such as fabric while settling to sleep, as a sound design choice and keep it discreet.
3. Generate or source each distinct sound as a standalone voice-free file. Use local synthesis for sound behaviors it can reproduce convincingly. For physical sounds, use appropriate recordings with a reusable license, or an authorized sound-effects provider. Record the source, license and any edits. When using ElevenLabs for sound effects, follow its sound-effects skill. Keep the book text and narration local and use only the sound brief for a provider request. Follow the user's authorization for external services and credit use. Check the actual audio for unwanted speech, music, hard loop seams and events at the wrong distance.
4. Resolve text anchors with `book:ambience`, supply the local files, and render the separate WAV. Check the mix with the selected voice. If the bed loops, listen on both sides of the seam and check whether any swell or distinct sound gives away the loop. Check scene transitions and explicit story events for abrupt onsets, masking, clipping, and displaced cues. Retiming the same annotations for another narration uses that narration's word timings. For a different language, replace excerpts and anchors with exact wording from the target edition and reuse sound assets where the story supports it.

## Annotation file

See [Faro's Spanish annotations](../../../books/la-luz-del-faro/ambience/es.json) for an example. The JSON contains `bookId`, `bookVersion`, `language`, a `sounds` map, and a `cues` array.

- Each sound has a `description` suitable for making or finding the asset. Add `asset: {path, source, license}` when the local recording is ready. Resolve relative paths from the annotation file. Record a file-specific source and license, including for generated or locally recorded audio.
- Each cue has a unique `id`, `passageId`, exact `evidence` from that passage, a `sound` key, and a `kind` of `loop` or `one-shot`.
- Set `start` and either `end` or `durationMs`. A text anchor has an exact `phrase`, `edge` set to `start` or `end`, and optional `offsetMs`. Use an unambiguous phrase or give its 1-based `occurrence` within the passage. Anchor bed endings to text whenever possible. Use `durationMs` for the physical sound length of a one-shot. Use a small offset only to place a cue intentionally before or after the word.
- Set `gainDb` between -60 and 0 relative to the source audio and use `fadeInMs` and `fadeOutMs` within the cue duration. Audition to set gain for the actual source. A loop repeats only inside its resolved window. Reuse the same sound at separate anchors for counted events instead of looping it.

```sh
npm run book:ambience -- BOOK_DIR ANNOTATIONS.json [--narration ID]
npm run book:ambience -- BOOK_DIR ANNOTATIONS.json [--narration ID] --output NEW_DIR
```

The first command resolves anchors to word IDs and milliseconds. The second requires local audio files and FFmpeg, then writes `ambience.wav` and `timeline.json` with the cue timings and audio hashes. The narration is a distinct track. For an approved local passage take, use `--take PATH` in place of `--narration`. The take file contains `bookId`, `bookVersion`, `language`, `passageId`, `audio` (a local path), `audioSha256`, `durationMs`, and ordered `words: [{id,start,end}]` for every displayed word of the passage. Bind reviewed alignment to the recording's hash. Obtain timing from the actual recording and preserve the edition's word IDs, including when a different voice uses longer pauses.
