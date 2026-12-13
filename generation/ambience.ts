import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir, mkdtemp, rename, rm, rmdir} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {parseArgs, promisify} from 'node:util';
import {z} from 'zod';
import {language, narrationEdition, normalized, validateBook, type Book, type Edition} from '../shared/book.js';
import {atomicJson, hash, readJson} from '../shared/io.js';
import {renderAmbience} from './ambience-audio.js';

const slug = z.string().regex(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/);
const milliseconds = z.number().int().nonnegative();
const anchor = z.strictObject({
 phrase: z.string().trim().min(1),
 occurrence: z.number().int().positive().optional(),
 edge: z.enum(['start', 'end']),
 offsetMs: z.number().int().optional(),
});
const assetSchema = z.strictObject({
 path: z.string().trim().min(1),
 source: z.string().trim().min(1),
 license: z.string().trim().min(1),
});
const cueSchema = z.strictObject({
 id: slug,
 passageId: slug,
 evidence: z.string().trim().min(1),
 sound: slug,
 kind: z.enum(['loop', 'one-shot']),
 start: anchor,
 end: anchor.optional(),
 durationMs: milliseconds.positive().optional(),
 gainDb: z.number().min(-60).max(0),
 fadeInMs: milliseconds,
 fadeOutMs: milliseconds,
}).refine(cue => (cue.end === undefined) !== (cue.durationMs === undefined),
 'Specify exactly one of end and durationMs.');
const binding = {bookId: slug, bookVersion: z.number().int().positive(), language};
const annotationsSchema = z.strictObject({
 ...binding,
 sounds: z.record(slug, z.strictObject({description: z.string().trim().min(1), asset: assetSchema.optional()})),
 cues: z.array(cueSchema),
});
const takeSchema = z.strictObject({
 ...binding,
 passageId: slug,
 audio: z.string().trim().min(1),
 audioSha256: z.string().regex(/^[a-f0-9]{64}$/),
 durationMs: milliseconds.positive(),
 words: z.array(z.strictObject({id: z.string().min(1), start: milliseconds, end: milliseconds.positive()})).min(1),
});

type Annotations = z.infer<typeof annotationsSchema>;
type Passage = Edition['passages'][number];
type Anchor = z.infer<typeof anchor>;
type Cue = z.infer<typeof cueSchema>;

function resolveAnchor(passage: Passage, requested: Anchor, cueId: string) {
 const parts = normalized(requested.phrase);
 const words = passage.words.flatMap(word => normalized(word.text).map(text => ({text, word})));
 const matching = words.flatMap((_, index) =>
  parts.every((part, offset) => words[index + offset]?.text === part) ? [index] : []);
 if (!parts.length || !passage.text.includes(requested.phrase) || !matching.length) {
  throw new Error(`${cueId}: anchor "${requested.phrase}" is missing from ${passage.id}.`);
 }
 if (matching.length > 1 && requested.occurrence === undefined) {
  throw new Error(`${cueId}: anchor "${requested.phrase}" is ambiguous. Select its occurrence or use a longer phrase.`);
 }
 const index = matching[(requested.occurrence ?? 1) - 1];
 if (index === undefined) throw new Error(`${cueId}: anchor occurrence is out of range.`);
 const word = words[requested.edge === 'start' ? index : index + parts.length - 1].word;
 return {wordId: word.id, timeMs: word[requested.edge] + (requested.offsetMs ?? 0)};
}

function resolveCue(cue: Cue, passages: Passage[], durationMs: number, sounds: Annotations['sounds']) {
 const passageIndex = passages.findIndex(passage => passage.id === cue.passageId);
 const passage = passages[passageIndex];
 if (!passage || !passage.text.includes(cue.evidence)) {
  throw new Error(`${cue.id}: evidence must be an exact excerpt of an existing passage (${cue.passageId}).`);
 }
 if (!Object.hasOwn(sounds, cue.sound)) throw new Error(`${cue.id}: unknown sound ${cue.sound}.`);
 const start = resolveAnchor(passage, cue.start, cue.id);
 const end = cue.end ? resolveAnchor(passage, cue.end, cue.id) : undefined;
 const endMs = end?.timeMs ?? start.timeMs + cue.durationMs!;
 const boundary = passages[passageIndex + 1]?.words[0].start ?? durationMs;
 const earliest = passageIndex === 0 ? 0 : passage.words[0].start;
 if (start.timeMs < earliest || endMs > boundary || endMs <= start.timeMs) {
  throw new Error(`${cue.id}: cue must have a positive duration within passage ${passage.id}.`);
 }
 if (cue.fadeInMs + cue.fadeOutMs > endMs - start.timeMs) {
  throw new Error(`${cue.id}: fades exceed the resolved cue duration.`);
 }
 return {...cue, startWordId: start.wordId, endWordId: end?.wordId, startMs: start.timeMs, endMs};
}

function localFile(relativeTo: string, path: string) {
 if (/^[a-z][a-z0-9+.-]*:/i.test(path)) throw new Error(`Expected a local audio path, received "${path}".`);
 return resolve(relativeTo, path);
}

function assertBinding(book: {id: string; version: number}, input: {bookId: string; bookVersion: number}) {
 if (book.id !== input.bookId || book.version !== input.bookVersion) {
  throw new Error('The annotation or take belongs to a different book version.');
 }
}

async function fileHash(path: string) {
 const digest = createHash('sha256');
 for await (const chunk of createReadStream(path)) digest.update(chunk);
 return digest.digest('hex');
}

async function loadTimeline(directory: string, book: Book, annotations: Annotations, narrationId: string, takePath?: string) {
 assertBinding(book, annotations);
 const base = book.editions[annotations.language];
 if(!base)throw new Error(`Book has no ${annotations.language} edition.`);
 if (!takePath) {
  if (narrationId !== 'default' && !base.narrations?.some(narration => narration.id === narrationId)) {
   throw new Error(`Unknown ${annotations.language} narration: ${narrationId}.`);
  }
  const edition = narrationEdition(base, narrationId);
  return {id: narrationId, audio: join(directory, edition.audio), durationMs: edition.duration, passages: edition.passages};
 }
 const take = takeSchema.parse(await readJson(takePath));
 assertBinding(book, take);
 if (take.language !== annotations.language) throw new Error('Take language differs from annotations.');
 const passage = base.passages.find(item => item.id === take.passageId);
 if (!passage || passage.words.length !== take.words.length) throw new Error('Take must align every word in the passage.');
 let previousEnd = 0;
 const words = passage.words.map((word, index) => {
  const timing = take.words[index];
  if (timing.id !== word.id || timing.start < previousEnd || timing.end <= timing.start || timing.end > take.durationMs) {
   throw new Error(`Take timing is invalid for word ${word.id}.`);
  }
  previousEnd = timing.end;
  return {...word, ...timing};
 });
 return {
  id: 'local-take',
  audio: localFile(dirname(takePath), take.audio),
  audioSha256: take.audioSha256,
  durationMs: take.durationMs,
  passages: [{...passage, words}],
 };
}

const help = `Usage: npm run book:ambience -- BOOK_DIR ANNOTATIONS [--narration ID | --take PATH] [--output NEW_DIR]

Omit --output to resolve and print the cue timeline without generating audio.
Use --output to render ambience.wav and timeline.json into a new directory.
By default uses the aligned narration for the annotation language in BOOK_DIR/book.json.
Use --take for a reviewed, aligned local passage recording.`;

async function main() {
 const args = parseArgs({allowPositionals: true, options: {
  narration: {type: 'string'}, take: {type: 'string'}, output: {type: 'string'}, help: {type: 'boolean'},
 }});
 if (args.values.help) { console.log(help); return; }
 const [bookDirectory, annotationPath] = args.positionals;
 const {narration, take, output} = args.values;
 if (args.positionals.length !== 2 || (take && narration)) throw new Error(help);
 const directory = resolve(bookDirectory);
 const annotations = annotationsSchema.parse(await readJson(annotationPath));
 if (new Set(annotations.cues.map(cue => cue.id)).size !== annotations.cues.length) {
  throw new Error('Duplicate ambience cue ID.');
 }
 const book = validateBook(await readJson(join(directory, 'book.json')));
 const timeline = await loadTimeline(directory, book, annotations, narration ?? 'default', take);
 const selected = take ? annotations.cues.filter(cue => cue.passageId === timeline.passages[0].id) : annotations.cues;
 const cues = selected.map(cue => resolveCue(cue, timeline.passages, timeline.durationMs, annotations.sounds));
 const sounds = Object.fromEntries([...new Set(cues.map(cue => cue.sound))]
  .map(id => [id, annotations.sounds[id]]));
 const plan = {
  bookId: annotations.bookId, bookVersion: annotations.bookVersion, language: annotations.language,
  narration: {id: timeline.id, path: timeline.audio, durationMs: timeline.durationMs},
  bookTextSha256: hash(book.editions[annotations.language]!.passages.map(passage => ({id: passage.id, text: passage.text}))),
  sounds, cues,
 };
 if (!output) { console.log(JSON.stringify(plan, null, 2)); return; }
 const withoutAssets = Object.keys(sounds).filter(id => !sounds[id].asset);
 if (withoutAssets.length) throw new Error(`Missing audio assets: ${withoutAssets.join(', ')}.`);
 const narrationSha256 = await fileHash(timeline.audio);
 if (timeline.audioSha256 && narrationSha256 !== timeline.audioSha256) {
  throw new Error('Take audio differs from the aligned recording.');
 }
 const {stdout} = await promisify(execFile)('ffprobe', [
  '-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'a:0',
  '-show_entries', 'stream=duration', '-of', 'default=noprint_wrappers=1:nokey=1', timeline.audio,
 ]);
 const actualMs = Number.parseFloat(stdout) * 1000;
 if (!Number.isFinite(actualMs) || Math.abs(actualMs - timeline.durationMs) > 2) {
  throw new Error(`Narration duration differs from alignment (${actualMs} ms vs ${timeline.durationMs} ms).`);
 }
 const assetPaths = new Map(Object.entries(sounds).map(([id, {asset}]) =>
  [id, localFile(dirname(resolve(annotationPath)), asset!.path)]));
 const assetHashes = Object.fromEntries(await Promise.all([...assetPaths].map(async ([id, path]) =>
  [id, await fileHash(path)])));
 const destination = resolve(output);
 await mkdir(dirname(destination), {recursive: true});
 const staging = await mkdtemp(join(dirname(destination), '.ambience-'));
 try {
  await renderAmbience(cues.map(cue => ({...cue, assetPath: assetPaths.get(cue.sound)!})),
   timeline.durationMs, join(staging, 'ambience.wav'));
  await atomicJson(join(staging, 'timeline.json'), {
   ...plan, narration: {...plan.narration, sha256: narrationSha256},
   assetSha256: assetHashes, ambienceSha256: await fileHash(join(staging, 'ambience.wav')),
  });
  await mkdir(destination);
  try { await rename(staging, destination); }
  catch (error) { await rmdir(destination); throw error; }
 } finally {
  await rm(staging, {recursive: true, force: true});
 }
 console.log(destination);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
 main().catch(error => { console.error(String(error)); process.exitCode = 1; });
}
