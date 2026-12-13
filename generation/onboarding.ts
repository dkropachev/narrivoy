import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import {access, mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join, resolve} from 'node:path';
import {z} from 'zod';
import {validateBook} from '../shared/book.js';
import {atomicJson, readJson} from '../shared/io.js';
import {loadCatalog, type Candidate} from './onboarding-catalog.js';
import {generatedVoice, prepareBook, recordClip, type Clip} from './onboarding-media.js';
import {issueKind, revise, type Issue} from './onboarding-revision.js';
import {CodexClient} from './codex-transport.js';

type Version = {number: number; created: string; summary: string; generator: string; clips: Clip[]; complete: boolean; issueId?: string};
type Narration = {lang: string; voice: string};
type Acceptance = {version: number; at: string; narration?: Narration};
type Review = {versions: Version[]; issues: Issue[]; narration?: Narration; accepted?: Acceptance; priorAcceptances?: Acceptance[]};
const now = () => new Date().toISOString();
const latest = (review?: Review) => review?.versions.at(-1);
const empty = (): Review => ({versions: [], issues: []});

function status(review?: Review) {
 if (review?.accepted) return 'Accepted';
 if (review?.issues.some(issue => issue.status === 'open')) return 'Fixes requested';
 if (latest(review)) return 'In review';
 return 'Sourced';
}

const issueId = z.string().uuid();
const command = z.discriminatedUnion('action', [
 z.object({action: z.literal('issue'), version: z.number().int().positive(), clipId: z.string().max(64),
  kind: issueKind, note: z.string().trim().min(3).max(1800), areaSelection: z.literal('automatic').optional(),
  passageSelection: z.enum(['automatic', 'selected']).default('automatic'),
  atMs: z.number().int().nonnegative().nullable()}),
 z.object({action: z.literal('start-review'), lang: z.string().regex(/^[a-z]{2,3}$/u)}),
 z.object({action: z.enum(['revise', 'verify', 'dismiss']), issueId}),
 z.object({action: z.literal('reopen-issue'), issueId, note: z.string().trim().max(1800).optional()}),
 z.object({action: z.literal('accept'), version: z.number().int().positive()}),
 z.object({action: z.enum(['reopen-book', 'another-review'])}),
 z.object({action: z.literal('import'), lang: z.string().regex(/^[a-z]{2,3}$/u),
  label: z.string().trim().min(1).max(100), text: z.string().trim().min(1).max(12000)}),
 z.object({action: z.literal('record'), clipId: z.string().max(64)}),
 z.object({action: z.literal('complete'), complete: z.boolean()}),
]);

export async function createOnboarding(options: {root?: string; host?: string; token?: string; bookDirectory?: string} = {}) {
 const root = resolve(options.root ?? '.runtime/book-onboarding');
 const host = options.host ?? '127.0.0.1';
 const token = options.token ?? '';
 if (host !== '127.0.0.1' && !/^[a-zA-Z0-9_-]{32,128}$/u.test(token)) {
  throw new Error('A private network bind requires a strong ONBOARDING_TOKEN.');
 }
 const prefix = token ? '/' + token : '';
 const media = {root, ambience: resolve(process.env.ONBOARDING_AMBIENCE ?? join(root, 'ambience'))};
 const catalog = await loadCatalog(resolve('artifacts/book-acquisition'), resolve('generation/onboarding-data'));
 const dataPath = join(root, 'reviews.json');
 const client = new CodexClient();
 const reviews: Record<string, Review> = await readJson(dataPath).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
  return {};
 });
 await mkdir(join(root, 'media'), {recursive: true});
 if (options.bookDirectory) {
  const directory = resolve(options.bookDirectory);
  const book = validateBook(await readJson(join(directory, 'book.json')));
  if (catalog.some(candidate => candidate.id === book.id)) throw new Error('The prepared book ID already exists in the sourcing catalog.');
  catalog.unshift({id: book.id, title: book.editions[book.sourceLanguage]!.title, author: book.author,
   age: '', readers: '', subject: 'Prepared book', editions: Object.values(book.editions).map(edition => ({
    lang: edition.language, title: edition.title, translator: '', rights: '', url: '',
   })), prepared: true});
  if (!reviews[book.id]) {
   reviews[book.id] = {issues: [], versions: [{number: 1, created: now(), complete: true,
    summary: 'Imported the prepared book with its existing narration.',
    generator: 'Book package v' + book.version, clips: await prepareBook(media, directory, book)}]};
   await atomicJson(dataPath, reviews);
  }
 }
 let busy: {book: string; label: string} | null = null;
 const app = Fastify({bodyLimit: 80_000});
 app.addHook('onClose', async () => client.close());
 app.addHook('onRequest', async (request, reply) => {
  const authority = request.headers.host?.replace(/:\d+$/u, '');
  if (authority !== host && !(host === '127.0.0.1' && authority === 'localhost')) {
   return reply.code(403).send({error: 'Open the studio using its local address.'});
  }
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if (request.method === 'POST' && (request.headers.origin !== 'http://' + request.headers.host ||
      request.headers['x-narrivoy-review'] !== '1')) {
   return reply.code(403).send({error: 'Open the live studio to change a review.'});
  }
 });
 const view = () => ({
  catalog: catalog.map(book => ({...book, status: status(reviews[book.id]), version: latest(reviews[book.id])?.number,
   accepted: reviews[book.id]?.accepted?.version, open: reviews[book.id]?.issues.filter(issue => issue.status === 'open').length ?? 0})),
  busy, speech: !!process.env.NARRATION_API_KEY,
 });
 const commit = async (id: string, review: Review) => {
  await atomicJson(dataPath, {...reviews, [id]: review});
  reviews[id] = review;
 };
 function next(review: Review, clips: Clip[], summary: string, generator: string, complete: boolean, issue?: Issue) {
  review.versions.push({number: (latest(review)?.number ?? 0) + 1, created: now(), clips, summary, generator, complete, issueId: issue?.id});
 }
 const detail = (book: Candidate) => ({book, review: reviews[book.id] ?? empty(), busy, speech: !!process.env.NARRATION_API_KEY});
 app.get(prefix + '/api/workspace', async (_request, reply) => reply.header('Cache-Control', 'no-store').send(view()));
 app.get<{Params: {id: string}}>(prefix + '/api/books/:id', async (request, reply) => {
  const book = catalog.find(item => item.id === request.params.id);
  if (!book) return reply.code(404).send({error: 'Book not found.'});
  return reply.header('Cache-Control', 'no-store').send(detail(book));
 });
 app.post<{Params: {id: string}}>(prefix + '/api/books/:id', async (request, reply) => {
  const book = catalog.find(item => item.id === request.params.id);
  if (!book) return reply.code(404).send({error: 'Book not found.'});
  const parsed = command.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({error: 'Check the issue or section details.'});
  if (busy) return reply.code(409).send({error: 'Wait for the active studio operation to finish.'});
  const operation = parsed.data;
  const review = structuredClone(reviews[book.id] ?? empty());
  const head = latest(review);
  const issue = 'issueId' in operation ? review.issues.find(item => item.id === operation.issueId) : undefined;
  const conflict = (error: string) => reply.code(409).send({error});
  if (review.accepted && !['reopen-book', 'another-review'].includes(operation.action)) {
   return conflict('Reopen this accepted version before editing.');
  }
  const clip = 'clipId' in operation ? head?.clips.find(item => item.id === operation.clipId) : undefined;
  const activeNarration = review.narration;
  const matchesNarration = (item: Clip) => !!activeNarration && item.lang === activeNarration.lang &&
   (!item.voice || item.voice === activeNarration.voice);
  const narrationFor = (lang: string): Narration | undefined => {
   const voices = new Set(head?.clips.filter(item => item.lang === lang && item.narration && item.voice)
    .map(item => item.voice!) ?? []);
   if (voices.size === 1) return {lang, voice: [...voices][0]};
  };
  if (issue && issue.lang !== activeNarration?.lang) return conflict('Open the narration this issue belongs to.');
  switch (operation.action) {
   case 'start-review': {
    if (activeNarration) return conflict('This review is already locked to its narration.');
    const narration = narrationFor(operation.lang);
    if (!narration) return conflict('Choose an edition with a single prepared narrator.');
    review.narration = narration;
    break;
   }
   case 'issue': {
    if (!head || head.number !== operation.version || !clip) return conflict('Open the latest version and select a section.');
    const narration = activeNarration ?? narrationFor(clip.lang);
    if (!narration) return conflict('Choose an edition with a single prepared narrator.');
    if (clip.lang !== narration.lang || (clip.voice && clip.voice !== narration.voice)) {
     return conflict('Choose a passage in the narration under review.');
    }
    review.narration = narration;
    review.issues.push({id: randomUUID(), version: head.number, clipId: clip.id, lang: clip.lang, section: clip.label,
     kind: operation.kind, note: operation.note, passageSelection: operation.passageSelection, areaSelection: operation.areaSelection,
     atMs: operation.passageSelection === 'selected' || !clip.narration || operation.atMs === null
      ? null : Math.min(operation.atMs, clip.durationMs ?? 0),
     status: 'open', created: now()});
    break;
   }
   case 'revise': {
    if (!head || !activeNarration || !issue || issue.status !== 'open') return conflict('Choose an open issue in this narration.');
    const attachment = review.versions.find(version => version.number === issue.version)?.clips.find(item => item.id === issue.clipId);
    if (!attachment || !matchesNarration(attachment)) return conflict('The issue passage is missing from this narration.');
    const passages = head.clips.filter(matchesNarration);
    const lastTarget = passages.find(item => item.id === issue.resolvedClipId);
    busy = {book: book.id, label: 'Codex is preparing a revision'};
    void (async () => {
     try {
      const result = await revise(client, media, book.title, activeNarration.voice, passages, attachment, issue, lastTarget);
      next(review, head.clips.map(item => item.id === result.clip.id ? result.clip : item),
       result.summary, result.generator, head.complete, issue);
      issue.resolvedIn = latest(review)!.number;
      issue.resolvedClipId = result.clip.id;
      issue.resolvedKind = result.kind;
      issue.scope = result.scope;
      issue.usedPlaybackTime = result.usesPlaybackTime;
      issue.status = 'proposed';
      delete issue.error;
      await commit(book.id, review);
     } catch (error) {
      const failed = structuredClone(reviews[book.id]);
      failed.issues.find(item => item.id === issue.id)!.error =
       (error instanceof Error ? error.message : 'Revision failed. Try again.').replace(/sk-[A-Za-z0-9_-]+/gu, '[redacted]').slice(0, 1000);
      await commit(book.id, failed);
     } finally { busy = null; }
    })().catch(error => console.error('Could not save review revision:', error));
    return reply.code(202).send(detail(book));
   }
   case 'verify':
    if (!issue || issue.status !== 'proposed') return conflict('Review a proposed fix before marking it verified.');
    issue.status = 'verified';
    break;
   case 'reopen-issue':
    if (!issue || !['verified', 'proposed'].includes(issue.status)) return conflict('Choose a proposed or verified fix.');
    issue.status = 'open';
    if (operation.note) (issue.followUps ??= []).push(operation.note);
    delete issue.error;
    break;
   case 'dismiss':
    if (!issue || issue.status !== 'open') return conflict('Choose an open issue to withdraw.');
    issue.status = 'dismissed';
    break;
   case 'accept':
    if (!head || !activeNarration || head.number !== operation.version || !head.complete ||
        head.clips.some(item => item.lang === activeNarration.lang && (!matchesNarration(item) || !item.narration)) ||
        review.issues.some(item => item.lang === activeNarration.lang && (item.status === 'open' || item.status === 'proposed'))) {
     return conflict('Accept the latest complete version after checking each fix in this narration.');
    }
    review.accepted = {version: head.number, at: now(), narration: activeNarration};
    break;
   case 'reopen-book':
    if (!review.accepted) return conflict('This book is already open for review.');
    delete review.accepted;
    break;
   case 'another-review':
    if (!review.accepted) return conflict('Accept this narration before starting another review.');
    (review.priorAcceptances ??= []).push(review.accepted);
    delete review.accepted;
    delete review.narration;
    break;
   case 'import':
    if (book.prepared) return conflict('This book already has a prepared manuscript.');
    if (activeNarration && operation.lang !== activeNarration.lang) return conflict('This review is already locked to its narration.');
    if (!book.editions.some(edition => edition.lang === operation.lang)) return conflict('Choose a sourced edition.');
    next(review, [...(head?.clips ?? []), {id: randomUUID(), lang: operation.lang,
     text: operation.text, label: operation.label, cues: []}], 'Imported section ' + operation.label + '.', 'Local import', false);
    break;
   case 'record':
    if (!head || !clip || clip.narration) return conflict('Choose a section without a narration take.');
    if (activeNarration && (!matchesNarration(clip) || activeNarration.voice !== generatedVoice())) {
     return conflict('A fresh take must use the narrator under review.');
    }
    busy = {book: book.id, label: 'Recording narration'};
    try {
     const recorded = await recordClip(media, clip, '');
     next(review, head.clips.map(item => item.id === clip.id ? recorded : item),
      'Recorded narration for ' + clip.label + '.', 'Codex speech', head.complete);
     await commit(book.id, review);
    } catch (error) {
     return reply.code(422).send({error: (error as Error).message.replace(/sk-[A-Za-z0-9_-]+/gu, '[redacted]').slice(0, 1000)});
    } finally { busy = null; }
    return detail(book);
   case 'complete':
    if (!head || head.complete === operation.complete || book.prepared) return conflict('Import sections before changing manuscript coverage.');
    next(review, head.clips, operation.complete ? 'Marked the imported manuscript complete.' : 'Reopened manuscript intake.', 'Reviewer', operation.complete);
    break;
  }
  busy = {book: book.id, label: 'Saving review'};
  try { await commit(book.id, review); }
  finally { busy = null; }
  return detail(book);
 });
 await app.register(staticFiles, {root: join(root, 'media'), prefix: prefix + '/media/', decorateReply: false});
 await app.register(staticFiles, {root: resolve('generation/onboarding'), prefix: prefix + '/', index: 'index.html'});
 return app;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
 try { await access('generation/.env'); process.loadEnvFile('generation/.env'); }
 catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
 const host = process.env.ONBOARDING_HOST ?? '127.0.0.1';
 const token = process.env.ONBOARDING_TOKEN;
 const app = await createOnboarding({host, token, root: process.env.ONBOARDING_DATA_DIR, bookDirectory: process.env.ONBOARDING_BOOK_DIR});
 const url = await app.listen({host, port: Number(process.env.ONBOARDING_PORT ?? 4318)});
 console.log('Narrivoy review studio ' + url + '/' + (token ? token + '/' : ''));
 for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void app.close());
}
