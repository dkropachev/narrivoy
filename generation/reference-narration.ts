import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {z} from 'zod';
import {language, tokenize} from '../shared/book.js';
import {atomicJson, hash, readJson} from '../shared/io.js';
import {runLocked} from './lock.js';
import {SunoToolError, withSuno, type SunoCall} from './suno.js';
import {reviewSunoNarrationTake} from './suno-narration-review.js';

const projectRoot = resolve(import.meta.dirname, '..');
const defaultModel = 'v6';
const sunoModel = z.enum(['v6', 'v6.1']);
type SunoModel = z.infer<typeof sunoModel>;
const names = new Intl.DisplayNames(['en'], {type: 'language'});
const directions: Record<string, string> = {
 vale: 'Warm, engaging bedtime storyteller with gentle shifts in emphasis.',
 ember: 'Warm, lightly expressive storyteller. Read in connected phrases with a conversational rhythm.',
 darya: 'Gentle, close female storyteller with natural phrasing and brief breaths.',
 anton: 'Warm, resonant male storyteller with a relaxed baritone and clear, measured phrasing.',
};
const negativeStyle = 'background music, instruments, ambient pads, sound effects, echo, reverb, vocal doubling, singing, long pauses';
const slug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const clipId = z.uuid();
const songUrl = z.string().refine(value => {
 const prefix = 'https://suno.com/song/';
 return value.startsWith(prefix) && clipId.safeParse(value.slice(prefix.length)).success;
}, 'Expected an HTTPS Suno song URL');
const personaSchema = z.object({name: z.string().min(1), deliveryNotes: z.string().trim().max(1000).optional()});
const promptRequest = z.strictObject({
 model: sunoModel, lyrics: z.string().min(1), style: z.string().min(1), negative_style: z.string().min(1),
 duration: z.number().int().min(15).max(360), duration_strict: z.literal(false), title: z.string().min(1).max(256),
 idempotency_key: z.string().min(1).max(255),
});
const bookSchema = z.object({
 id: slug,
 version: z.number().int().positive(),
 editions: z.partialRecord(language, z.object({passages: z.array(z.object({
  id: slug,
  text: z.string().min(1).max(5000).refine(value => value.trim().length > 0),
 })).min(1)})),
});
const submitSchema = z.object({clip_ids: z.array(clipId).min(1).refine(ids => new Set(ids).size === ids.length)});
const clipsSchema = z.object({clips: z.array(z.object({
 id: clipId,
 status: z.string(),
 song_url: songUrl,
 metadata: z.object({model: sunoModel, duration: z.number().positive()}),
}))});

type Settings = {
 book: string;
 language: string;
 persona: string;
 catalog?: string;
 passage?: string;
 targetSeconds?: number;
 model?: string;
 deliveryNotes?: string;
 attempt?: string;
};

async function readOptional(path: string): Promise<unknown> {
 try { return await readJson(path); }
 catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export async function planSunoNarration(settings: Settings) {
 const bookDirectory = resolve(settings.book);
 const targetLanguage = language.parse(settings.language);
 const personaId = slug.parse(settings.persona);
 const attempt = settings.attempt === undefined ? undefined : slug.parse(settings.attempt);
 const targetSeconds = settings.targetSeconds === undefined ? undefined : z.number().int().min(15).max(360).parse(settings.targetSeconds);
 const model = sunoModel.parse(settings.model ?? defaultModel);
 const rawCatalog = settings.catalog ? await readJson(resolve(settings.catalog)) :
  await readOptional(join(bookDirectory, 'audio/samples/personas.json'));
 const catalog = z.partialRecord(language, z.record(slug, z.unknown())).parse(rawCatalog ?? {});
 const candidate = catalog[targetLanguage]?.[personaId];
 const persona = candidate === undefined ? undefined : personaSchema.parse(candidate);
 const draft = await readOptional(join(bookDirectory, 'reader-draft.json'));
 const book = bookSchema.parse(draft ?? await readJson(join(bookDirectory, 'book.json')));
 const edition = book.editions[targetLanguage];
 if (!edition) throw new Error(`This book has no ${targetLanguage} edition. Generate its text first.`);
 if (new Set(edition.passages.map(p => p.id)).size !== edition.passages.length) throw new Error('Passage IDs must be unique.');
 const passages = settings.passage === undefined ? edition.passages : edition.passages.filter(p => p.id === settings.passage);
 if (!passages.length) throw new Error(`Passage ${settings.passage} is missing from the ${targetLanguage} edition.`);
 return passages.map(passage => {
  // Allow headroom for a finished reading. Suno can still stop before this target.
  const estimatedDuration = Math.max(40, Math.ceil(tokenize(passage.text).length * 60 / 90) + 8);
  if (estimatedDuration > 360) throw new Error(`Passage ${passage.id} is too long for one Suno generation. Split it into shorter passages first.`);
  const duration = targetSeconds ?? estimatedDuration;
  const request = promptNarrationRequest(targetLanguage, personaId, passage.text,
   [book.id, targetLanguage, persona?.name ?? personaId, passage.id].join(' · '), duration,
   settings.deliveryNotes ?? persona?.deliveryNotes, model);
  const binding = {book: book.id, version: book.version, targetLanguage, persona: personaId, passage: passage.id, attempt, request};
  const fingerprint = hash(binding);
  return {
   ...binding,
   output: join(bookDirectory, 'work/suno-narration', targetLanguage, personaId, passage.id, fingerprint),
   request: {...request, idempotency_key: `narrivoy-narration-${fingerprint}`},
  };
 });
}

export function promptNarrationRequest(targetLanguage: string, persona: string, text: string, title: string, duration: number,
 deliveryNotes?: string, model: SunoModel = defaultModel) {
 let languageName = targetLanguage;
 try { languageName = names.of(targetLanguage) ?? targetLanguage; }
 catch (error) { if (!(error instanceof RangeError)) throw error; }
 const tone = Object.hasOwn(directions, persona) ? directions[persona] : '';
 const delivery = deliveryNotes?.trim().slice(0, 1000);
 return {
  model, lyrics: text, style: [
   `Spoken audiobook narration by a native ${languageName} speaker, with natural word stress.`, tone,
   'Read every word in connected phrases at a steady conversational pace, with brief breaths as needed.',
   'One close-miked voice. Keep the background silent throughout, including under the voice.',
   delivery ? `Performance direction for pacing and expression only: ${delivery}` : '',
  ].filter(Boolean).join(' '), negative_style: negativeStyle, duration, duration_strict: false as const,
  title: title.slice(0, 256),
 };
}

type PassagePlan = Pick<Awaited<ReturnType<typeof planSunoNarration>>[number],
 'output' | 'passage' | 'request' | 'persona'> & {targetLanguage: string};

export async function generateSunoPassage(plan: PassagePlan, call: SunoCall) {
 const planned = promptRequest.parse(plan.request);
 const checkModel = (clip: z.infer<typeof clipsSchema>['clips'][number]) => {
  if (clip.metadata.model !== planned.model) throw Error(`Expected Suno ${planned.model} for ${clip.id}.`);
  return clip;
 };
 const requestPath = join(plan.output, 'request.json');
 const submittedPath = join(plan.output, 'submission.json');
 const outputPath = join(plan.output, 'takes.json');
 const saved = await readOptional(outputPath);
 if (saved !== undefined) return clipsSchema.parse(saved).clips.map(checkModel);

 let submission = await readOptional(submittedPath);
 if (submission === undefined) {
  const prior = await readOptional(requestPath);
  let request = planned;
  if (prior === undefined) {
   await atomicJson(requestPath, {...plan, startedAt: Date.now()});
  } else {
   const {startedAt, request: retained} = z.object({
    startedAt: z.number().int().nonnegative(), request: z.unknown().optional(),
   }).parse(prior);
   if (Date.now() - startedAt >= 24 * 60 * 60 * 1000) {
    throw new Error(`The previous submission for ${plan.passage} is unconfirmed and its retry key has expired. Check Suno for the original take before resubmitting.`);
   }
   // A prompt update must not change the request behind an unconfirmed idempotency key.
   request = promptRequest.parse(retained);
   if (request.model !== planned.model) throw Error('The retained narration request has a different Suno model.');
  }
  submission = submitSchema.parse(await call('audio-create', request));
  await atomicJson(submittedPath, submission);
 }
 const {clip_ids: ids} = submitSchema.parse(submission);
 const {clips} = clipsSchema.parse(await call('audio-wait', {ids, until: 'complete'}));
 const ordered = ids.map(id => {
  const clip = clips.find(take => take.id === id);
  if (!clip || clip.status !== 'complete' || !clip.song_url.endsWith(`/${id}`)) {
   throw new Error(`Suno did not return a completed take for ${id}.`);
  }
  return checkModel(clip);
 });
 await atomicJson(outputPath, {
  passage: plan.passage, language: plan.targetLanguage,
  persona: plan.persona, reviewStatus: 'pending', clips: ordered,
 });
 return ordered;
}

export async function reviewSunoPassageTake(call: SunoCall, clipId: string, output: string, reviewPath: string, signal?: AbortSignal) {
 const {request} = z.object({request: promptRequest}).parse(await readJson(join(output, 'request.json')));
 return reviewSunoNarrationTake(call, clipId, reviewPath, request, signal);
}

export async function reviewSunoPassageTakes(call: SunoCall, plan: PassagePlan,
 clips: Awaited<ReturnType<typeof generateSunoPassage>>, signal?: AbortSignal) {
 const path = join(plan.output, 'review.json');
 const takes = clips.map(clip => ({
  id: clip.id, playbackUrl: clip.song_url, model: clip.metadata.model, seconds: clip.metadata.duration,
  status: 'pending' as 'pending' | 'rejected' | 'listening-cleared' | 'review-error',
  findings: [] as string[], notes: [] as string[],
 }));
 const save = () => atomicJson(path, {passage: plan.passage, language: plan.targetLanguage, persona: plan.persona, takes});
 await save();
 for (const take of takes) {
  signal?.throwIfAborted();
  const receipt = join(plan.output, `voice-review-${take.id}.json`);
  try {
   const {findings, notes} = await reviewSunoPassageTake(call, take.id, plan.output, receipt, signal);
   take.status = findings.length ? 'rejected' : 'listening-cleared';
   take.findings = findings;
   take.notes = notes;
  } catch (error) {
   signal?.throwIfAborted();
   take.status = 'review-error';
   take.findings = [error instanceof Error ? error.message : String(error)];
   if (error instanceof SunoToolError) {
    await save();
    throw error;
   }
  }
  await save();
 }
 return {path, takes};
}

const help = `Usage: npm run book:narration -- BOOK --language es|en|ru --persona ID [options]

  --catalog PATH                     Local persona catalog (default: BOOK/audio/samples/personas.json)
  --delivery NOTES                   Written delivery directions for the narrator
  --model v6|v6.1                    Suno model (default: v6)
  --passage ID                       Process one passage (default: all passages)
  --target-seconds N                 Override the estimated clip length (15–360)
  --attempt NAME                     Give a fresh batch a name so it can be resumed separately
  --generate                         Submit text to Suno and review the applied style, pacing, and background audio

Without --generate, prints the plan without contacting Suno.`;

async function main() {
 const args = parseArgs({allowPositionals: true, options: {
  language: {type: 'string'},
  persona: {type: 'string'},
  catalog: {type: 'string'},
  passage: {type: 'string'},
  delivery: {type: 'string'},
  model: {type: 'string'},
  'target-seconds': {type: 'string'},
  attempt: {type: 'string'},
  generate: {type: 'boolean'},
  'lock-held': {type: 'boolean'},
  help: {type: 'boolean'},
 }});
 const options = args.values;
 if (options.help) { console.log(help); return; }
 const [book] = args.positionals;
 if (args.positionals.length !== 1 || !options.language || !options.persona) throw new Error(help);
 const plan = await planSunoNarration({
  book, language: options.language, persona: options.persona, catalog: options.catalog, passage: options.passage,
  model: options.model, deliveryNotes: options.delivery,
  targetSeconds: options['target-seconds'] === undefined ? undefined : Number(options['target-seconds']),
  attempt: options.attempt,
 });
 if (!options.generate) { console.log(JSON.stringify(plan, null, 2)); return; }
 const controller = new AbortController();
 const abort = () => controller.abort(new Error('Narration interrupted. Rerun the same command to resume.'));
 process.once('SIGINT', abort);
 process.once('SIGTERM', abort);
 try {
  if (!options['lock-held']) {
   const {targetLanguage, persona} = plan[0];
   const lock = join(resolve(book), 'work/suno-narration', targetLanguage, persona, 'generation.lock');
   const child = await runLocked(lock,
    process.execPath, ['--import', 'tsx', import.meta.filename, ...process.argv.slice(2), '--lock-held'], controller.signal);
   process.stdout.write(child.stdout);
   process.stderr.write(child.stderr);
   return;
  }
  await withSuno(projectRoot, controller.signal, async call => {
   const usage = z.object({allowed_models: z.array(z.string())}).parse(await call('account-usage', {}));
   const model = plan[0].request.model;
   if (!usage.allowed_models.includes(model)) throw new Error(`Suno ${model} is unavailable on this account.`);
   const blocked: string[] = [];
   for (const passage of plan) {
    const clips = await generateSunoPassage(passage, call);
    const {path, takes} = await reviewSunoPassageTakes(call, passage, clips, controller.signal);
    console.log(`${passage.targetLanguage}/${passage.passage}`);
    console.log(`  Review saved to ${path}`);
    let clear = 0;
    for (const take of takes) {
     for (const note of take.notes) console.error(`  Style note for ${take.id}: ${note}`);
     if (take.status !== 'listening-cleared') {
      console.error(`  ${take.status === 'rejected' ? 'Rejected' : 'Could not review'} ${take.id}: ${take.findings.join(' ')}`);
      continue;
     }
     clear++;
     console.log(`  ${take.playbackUrl} (${take.seconds}s, waveform and script checks pending)`);
    }
    if (!clear) blocked.push(passage.passage);
   }
   if (blocked.length) throw Error(`No Suno take cleared the style and listening checks for ${blocked.join(', ')}. See the saved reviews.`);
  });
 } finally {
  process.off('SIGINT', abort);
  process.off('SIGTERM', abort);
 }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
 try { await main(); }
 catch (error) {
  const failure = error as {stdout?: string; stderr?: string; message?: string};
  if (failure.stdout) process.stdout.write(failure.stdout);
  console.error(failure.stderr?.trim() || failure.message || String(error));
  process.exitCode = 1;
 }
}
