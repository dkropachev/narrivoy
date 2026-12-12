import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {z} from 'zod';
import {language, tokenize} from '../shared/book.js';
import {atomicJson, hash, readJson} from '../shared/io.js';
import {runLocked} from './lock.js';
import {withSuno, type SunoCall} from './suno.js';

const projectRoot = resolve(import.meta.dirname, '..');
const defaultCatalog = join(projectRoot, 'books/la-luz-del-faro/audio/samples/personas.json');
const model = 'v6';
const style = 'Spoken-word narration';
const slug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const clipId = z.uuid();
const songUrl = z.string().refine(value => {
 const prefix = 'https://suno.com/song/';
 return value.startsWith(prefix) && clipId.safeParse(value.slice(prefix.length)).success;
}, 'Expected an HTTPS Suno song URL');
const referenceSchema = z.object({sourceUrl: songUrl, backingMusic: z.boolean().optional()});
const personaSchema = referenceSchema.extend({
 name: z.string().min(1),
 pauseBaselineFile: z.string().optional(),
 alternateReferences: z.array(referenceSchema).optional(),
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
 metadata: z.object({model: z.literal(model), duration: z.number().positive()}),
}))});

type Settings = {
 book: string;
 language: string;
 referenceLanguage?: string;
 persona: string;
 catalog?: string;
 passage?: string;
 reference?: 'voice-only' | 'quiet-backing';
 targetSeconds?: number;
 audioInfluence?: number;
 attempt?: string;
};

async function readOptional(path: string): Promise<unknown> {
 try { return await readJson(path); }
 catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export async function planReferenceNarration(settings: Settings) {
 const bookDirectory = resolve(settings.book);
 const targetLanguage = language.parse(settings.language);
 const referenceLanguage = language.parse(settings.referenceLanguage ?? targetLanguage);
 const personaId = slug.parse(settings.persona);
 const attempt = settings.attempt === undefined ? undefined : slug.parse(settings.attempt);
 const targetSeconds = settings.targetSeconds === undefined ? undefined : z.number().int().min(15).max(360).parse(settings.targetSeconds);
 const audioInfluence = z.number().min(0).max(1).parse(settings.audioInfluence ?? 0.95);
 const catalog = z.partialRecord(language, z.record(slug, z.unknown())).parse(
  await readJson(resolve(settings.catalog ?? defaultCatalog)),
 );
 const candidate = catalog[referenceLanguage]?.[personaId];
 if (!candidate) throw new Error(`Persona ${personaId} is missing from the ${referenceLanguage} catalog.`);
 const persona = personaSchema.safeParse(candidate);
 if (!persona.success) throw new Error(`Persona ${personaId} needs an approved Suno audio reference.`);
 if (persona.data.pauseBaselineFile) throw new Error(`Upload the approved edit for ${persona.data.name} to Suno and add that clip to a local persona catalog before using it as a reference.`);
 const references = [persona.data, ...(persona.data.alternateReferences ?? [])];
 const reference = settings.reference === undefined ? references[0] :
  references.find(item => item.backingMusic === (settings.reference === 'quiet-backing'));
 if (!reference) throw new Error(`${persona.data.name} has no ${settings.reference} reference.`);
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
  if (estimatedDuration > 360) throw new Error(`Passage ${passage.id} is too long for one Suno cover. Split it into shorter passages first.`);
  const duration = targetSeconds ?? estimatedDuration;
  const request = referenceCoverRequest(reference.sourceUrl, passage.text,
   [book.id, targetLanguage, persona.data.name, passage.id].join(' · '), duration, audioInfluence);
  const binding = {book: book.id, version: book.version, targetLanguage, referenceLanguage, persona: personaId, passage: passage.id, attempt, request};
  const fingerprint = hash(binding);
  return {
   ...binding,
   sourceUrl: reference.sourceUrl,
   output: join(bookDirectory, 'work/suno-reference', targetLanguage, personaId, passage.id, fingerprint),
   request: {...request, idempotency_key: `narrivoy-reference-${fingerprint}`},
  };
 });
}

export function referenceCoverRequest(sourceUrl: string, text: string, title: string, duration: number, audioInfluence = 0.95) {
 return {
  id: songUrl.parse(sourceUrl).slice('https://suno.com/song/'.length),
  model, lyrics: text, style, controls: {audio_influence: audioInfluence}, duration,
  title: title.slice(0, 256),
 };
}

type PassagePlan = Pick<Awaited<ReturnType<typeof planReferenceNarration>>[number],
 'output' | 'passage' | 'request' | 'sourceUrl' | 'persona'> & {targetLanguage: string};

export async function generateReferencePassage(plan: PassagePlan, call: SunoCall) {
 const requestPath = join(plan.output, 'request.json');
 const submittedPath = join(plan.output, 'submission.json');
 const outputPath = join(plan.output, 'takes.json');
 const saved = await readOptional(outputPath);
 if (saved !== undefined) return clipsSchema.parse(saved).clips;

 let submission = await readOptional(submittedPath);
 if (submission === undefined) {
  const prior = await readOptional(requestPath);
  if (prior === undefined) {
   await atomicJson(requestPath, {...plan, startedAt: Date.now()});
  } else {
   const {startedAt} = z.object({startedAt: z.number().int().nonnegative()}).parse(prior);
   if (Date.now() - startedAt >= 24 * 60 * 60 * 1000) {
    throw new Error(`The previous submission for ${plan.passage} is unconfirmed and its retry key has expired. Check Suno for the original take before resubmitting.`);
   }
  }
  submission = submitSchema.parse(await call('audio-covers-create', plan.request));
  await atomicJson(submittedPath, submission);
 }
 const {clip_ids: ids} = submitSchema.parse(submission);
 const {clips} = clipsSchema.parse(await call('audio-wait', {ids, until: 'complete'}));
 const ordered = ids.map(id => {
  const clip = clips.find(take => take.id === id);
  if (!clip || clip.status !== 'complete' || !clip.song_url.endsWith(`/${id}`)) {
   throw new Error(`Suno did not return a completed v6 take for ${id}.`);
  }
  return clip;
 });
 await atomicJson(outputPath, {
  passage: plan.passage, language: plan.targetLanguage, reference: plan.sourceUrl,
  persona: plan.persona, reviewStatus: 'pending', clips: ordered,
 });
 return ordered;
}

const help = `Usage: npm run book:narration -- BOOK --language es|en|ru --persona ID [options]

  --reference-language es|en|ru     Language of the approved source audio (default: --language)
  --reference voice-only|quiet-backing  Use a specific saved reference (default: preferred)
  --catalog PATH                     Use another local persona catalog
  --passage ID                       Process one passage (default: all passages)
  --target-seconds N                 Override the estimated clip length (15–360)
  --audio-influence N                Set reference audio strength (default: 0.95)
  --attempt NAME                     Give a fresh batch a name so it can be resumed separately
  --generate                         Submit to Suno v6 and save take links under BOOK/work/

Without --generate, prints the plan without contacting Suno.`;

async function main() {
 const args = parseArgs({allowPositionals: true, options: {
  language: {type: 'string'},
  'reference-language': {type: 'string'},
  persona: {type: 'string'},
  catalog: {type: 'string'},
  passage: {type: 'string'},
  reference: {type: 'string'},
  'target-seconds': {type: 'string'},
  'audio-influence': {type: 'string'},
  attempt: {type: 'string'},
  generate: {type: 'boolean'},
  'lock-held': {type: 'boolean'},
  help: {type: 'boolean'},
 }});
 const options = args.values;
 if (options.help) { console.log(help); return; }
 const [book] = args.positionals;
 if (args.positionals.length !== 1 || !options.language || !options.persona) throw new Error(help);
 const reference = options.reference === undefined ? undefined : z.enum(['voice-only', 'quiet-backing']).parse(options.reference);
 const plan = await planReferenceNarration({
  book, language: options.language, referenceLanguage: options['reference-language'],
  persona: options.persona, catalog: options.catalog, passage: options.passage, reference,
  targetSeconds: options['target-seconds'] === undefined ? undefined : Number(options['target-seconds']),
  audioInfluence: options['audio-influence'] === undefined ? undefined : Number(options['audio-influence']),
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
   const lock = join(resolve(book), 'work/suno-reference', targetLanguage, persona, 'generation.lock');
   const child = await runLocked(lock,
    process.execPath, ['--import', 'tsx', import.meta.filename, ...process.argv.slice(2), '--lock-held'], controller.signal);
   process.stdout.write(child.stdout);
   return;
  }
  await withSuno(projectRoot, controller.signal, async call => {
   const usage = z.object({allowed_models: z.array(z.string())}).parse(await call('account-usage', {}));
   if (!usage.allowed_models.includes(model)) throw new Error('Suno v6 is unavailable on this account.');
   for (const passage of plan) {
    const clips = await generateReferencePassage(passage, call);
    console.log(`${passage.targetLanguage}/${passage.passage}: ${join(passage.output, 'takes.json')}`);
    for (const clip of clips) console.log(`  ${clip.song_url} (${clip.metadata.duration}s)`);
   }
  });
 } finally {
  process.off('SIGINT', abort);
  process.off('SIGTERM', abort);
 }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
 try { await main(); }
 catch (error) {
  const failure = error as {stderr?: string; message?: string};
  console.error(failure.stderr?.trim() || failure.message || String(error));
  process.exitCode = 1;
 }
}
