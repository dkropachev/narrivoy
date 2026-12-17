import assert from 'node:assert/strict';
import {execFile, spawnSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {atomicJson, readJson} from '../shared/io.js';
import {generateSunoPassage, planSunoNarration, promptNarrationRequest, reviewSunoPassageTake, reviewSunoPassageTakes} from '../generation/reference-narration.js';
import {SunoToolError,type SunoCall} from '../generation/suno.js';
import {reviewSunoNarrationAudio, sunoReviewPolicy} from '../generation/suno-narration-review.js';

const source = '00000000-0000-4000-8000-000000000011';
const take = '00000000-0000-4000-8000-000000000012';
const song = (id: string) => `https://suno.com/song/${id}`;
const clearedListening = {echo: 'none', reverb: 'none', doubledVoice: 'none', backgroundMusic: 'none', soundEffects: 'none', distractingPauses: 'none'};

async function plan(t: TestContext) {
 const book = await mkdtemp(join(tmpdir(), 'narrivoy-reference-test-'));
 t.after(() => rm(book, {recursive: true, force: true}));
 const catalog = join(book, 'audio/samples/personas.json');
 await atomicJson(catalog, {en: {darya: {name: 'Darya', deliveryNotes: 'Warm and measured.', sourceUrl: song(source)}}});
 await atomicJson(join(book, 'reader-draft.json'), {
  id: 'book', version: 1,
  editions: {
   en: {passages: [{id: 's1', text: 'Please check the window.'}]},
   es: {passages: [{id: 's1', text: 'Comprueba que la ventana siga abierta.'}]},
  },
 });
 const settings = {book, persona: 'darya'};
 return {settings, English: (await planSunoNarration({...settings, language: 'en'}))[0]};
}

test('uses written narration directions and the exact words of each target edition', async t => {
 const {settings, English} = await plan(t);
 const [Spanish] = await planSunoNarration({...settings, language: 'es'});
 assert.deepEqual(English.request, {
  model: 'v6', lyrics: 'Please check the window.',
  style: English.request.style, negative_style: English.request.negative_style, duration: 40, duration_strict: false,
  title: 'book · en · Darya · s1', idempotency_key: English.request.idempotency_key,
 });
 assert.match(English.request.style, /connected phrases.*brief breaths.*background silent throughout, including under the voice/);
 assert.doesNotMatch(English.request.style, /\bdry\b|clean pauses|unhurried/);
 assert.match(English.request.negative_style, /background music.*echo.*reverb.*vocal doubling.*long pauses/);
 assert.match(English.request.style, /native English.*Warm and measured/);
 assert.match(Spanish.request.style, /native Spanish/);
 assert.ok(!JSON.stringify(English).includes(source));
 assert.equal(Spanish.request.lyrics, 'Comprueba que la ventana siga abierta.');
 assert.notEqual(English.request.idempotency_key, Spanish.request.idempotency_key);
 const [newAttempt] = await planSunoNarration({...settings, language: 'en', targetSeconds: 60, model: 'v6.1', attempt: 'longer'});
 assert.equal(newAttempt.request.duration, 60);
 assert.equal(newAttempt.request.model, 'v6.1');
 assert.notEqual(newAttempt.output, English.output);
});

test('resumes a known submission after a failed wait and caches only complete v6 takes', async t => {
 const {English} = await plan(t);
 const tools: string[] = [];
 const complete = {id: take, status: 'complete', song_url: song(take), metadata: {model: 'v6', duration: 26.52}};
 let waits = 0;
 const call: SunoCall = async (tool, args) => {
  tools.push(tool);
  if (tool === 'audio-create') return {clip_ids: [take]};
  assert.deepEqual(args, {ids: [take], until: 'complete'});
  if (++waits === 1) throw new Error('connection lost');
  if (waits === 2) return {clips: [{...complete, metadata: {...complete.metadata, model: 'v6.1'}}]};
  return {clips: [complete]};
 };
 await assert.rejects(generateSunoPassage(English, call), /connection lost/);
 await assert.rejects(generateSunoPassage(English, call), /v6/);
 assert.deepEqual(await generateSunoPassage(English, call), [complete]);
 assert.deepEqual(await generateSunoPassage(English, call), [complete]);
 assert.deepEqual(tools, ['audio-create', 'audio-wait', 'audio-wait', 'audio-wait']);
});

test('reuses the stored request after an uncertain submission', async t => {
 const {English} = await plan(t);
 const requests: object[] = [];
 const call: SunoCall = async (tool, args) => {
  assert.equal(tool, 'audio-create');
  requests.push(args);
  throw new Error('submission outcome unknown');
 };
 await assert.rejects(generateSunoPassage(English, call), /outcome unknown/);
 await assert.rejects(generateSunoPassage({...English, request: {
  ...English.request, style: 'An updated prompt', idempotency_key: 'new-key',
 }}, call), /outcome unknown/);
 assert.deepEqual(requests, [English.request, English.request]);
 await atomicJson(join(English.output, 'request.json'), {startedAt: 0});
 await assert.rejects(generateSunoPassage(English, call), /retry key has expired/);
 assert.equal(requests.length, 2);
});

test('rejects reference and voice fields in fresh or retained Suno requests before submitting', async t => {
 const {English} = await plan(t);
 const call: SunoCall = async () => {throw Error('A provider call is not expected');};
 for (const field of [{reference_audio_ids: [source]}, {voice_id: source}, {id: source}, {controls: {audio_influence: 0.82}}]) {
  const request = {...English.request, ...field};
  await assert.rejects(generateSunoPassage({...English, request}, call), /Unrecognized key/);
  await atomicJson(join(English.output, 'request.json'), {startedAt: Date.now(), request});
  await assert.rejects(generateSunoPassage(English, call), /Unrecognized key/);
 }
});


test('keeps an onboarding language tag when display names do not support it', () => {
 const request = promptNarrationRequest('en-gb-oed', 'darya', 'A sentence.', 'Story', 40);
 assert.match(request.style, /native en-gb-oed speaker/);
});

test('resumes the listening request and rejects echo, reverb, and uncertain doubling', async t => {
 const {English} = await plan(t);
 const path = join(English.output, 'review.json');
 const calls: string[] = [];
 const listenId = 'test-listen-id';
 const call: SunoCall = async (tool, args) => {
  calls.push(tool);
  if (tool === 'audio-listen') {
   assert.match((args as {question: string}).question, /delayed repeats.*reverb.*doubling/);
   return {id: listenId, audio_id: take, status: 'processing'};
  }
  assert.equal(tool, 'audio-listen-wait');
  assert.deepEqual(args, {id: listenId});
  if (calls.length === 2) throw Error('connection lost');
  return {id: listenId, audio_id: take, status: 'complete', answer: [
   'The report follows.',
   '```json',
   JSON.stringify({...clearedListening, echo: 'audible', reverb: 'audible', doubledVoice: 'uncertain'}),
   '```',
  ].join('\n')};
 };
 await assert.rejects(reviewSunoNarrationAudio(call, take, path), /connection lost/);
 const rejected = ['Audible echo in narration.', 'Audible reverb in narration.', 'Could not rule out vocal doubling in narration.'];
 assert.deepEqual(await reviewSunoNarrationAudio(call, take, path), rejected);
 assert.deepEqual(await reviewSunoNarrationAudio(call, take, path), rejected);
 assert.deepEqual(calls, ['audio-listen', 'audio-listen-wait', 'audio-listen-wait']);
});

test('requires clearance for pacing and background sound on the right clip', async t => {
 const {English} = await plan(t);
 for (const [key, answer, expected] of [
  ['clean', JSON.stringify(clearedListening), []],
  ['music', JSON.stringify({...clearedListening, backgroundMusic: 'audible'}), ['Audible background music in narration.']],
  ['effects', JSON.stringify({...clearedListening, soundEffects: 'audible'}), ['Audible sound effects or background ambience in narration.']],
  ['pacing', JSON.stringify({...clearedListening, distractingPauses: 'audible'}), ['Distracting pauses in narration.']],
  ['uncertain', JSON.stringify({...clearedListening, distractingPauses: 'uncertain'}), ['Could not verify that narration pauses flow naturally.']],
  ['without-pacing', JSON.stringify({...clearedListening, distractingPauses: undefined}), ['Suno returned an incomplete voice-effects verdict.']],
  ['without-effects', JSON.stringify({...clearedListening, soundEffects: undefined}), ['Suno returned an incomplete voice-effects verdict.']],
  ['unknown', 'The voice sounds fine.', ['Suno returned an unreadable voice-effects verdict.']],
 ] as const) {
  let request = 0;
  const call: SunoCall = async () => ({id: `${key}-${++request}`, audio_id: take, status: 'complete', answer});
  assert.deepEqual(await reviewSunoNarrationAudio(call, take, join(English.output, key+'.json')), expected);
 }
 const wrongClip: SunoCall = async () => ({
  id: 'wrong', audio_id: source, status: 'complete', answer: JSON.stringify(clearedListening),
 });
 assert.deepEqual(await reviewSunoNarrationAudio(wrongClip, take, join(English.output, 'wrong.json')),
  ['Suno listened to a different clip.']);
 const wrongReview: SunoCall = async (tool) => tool === 'audio-listen'
  ? {id: 'original', audio_id: take, status: 'processing'}
  : {id: 'unrelated', audio_id: take, status: 'complete', answer: JSON.stringify(clearedListening)};
 assert.deepEqual(await reviewSunoNarrationAudio(wrongReview, take, join(English.output, 'wrong-review.json')),
  ['Suno returned a different audio review.']);
});

test('rechecks old reviews and blocks defects found by the second pass', async t => {
 const {English} = await plan(t);
 const path = join(English.output, 'rechecked.json');
 await atomicJson(path, {clipId: take, listenId: 'old', startedAt: Date.now(), version: 3, findings: []});
 const questions: string[] = [];
 const call: SunoCall = async (tool, args) => {
  assert.equal(tool, 'audio-listen');
  questions.push((args as {question: string}).question);
  if (questions.length === 1) {
   return {id: 'screen', audio_id: take, status: 'complete', answer: JSON.stringify(clearedListening)};
  }
  assert.match(questions[1], /faint chime.*drawn-out gaps.*backgroundMusic, soundEffects, distractingPauses/);
  return {id: 'quiet', audio_id: take, status: 'complete', answer: JSON.stringify({...clearedListening, backgroundMusic: 'audible', soundEffects: 'uncertain', distractingPauses: 'audible'})};
 };
 const expected = ['Audible background music in narration.', 'Could not rule out sound effects or background ambience in narration.', 'Distracting pauses in narration.'];
 assert.deepEqual(await reviewSunoNarrationAudio(call, take, path), expected);
 assert.deepEqual(await reviewSunoNarrationAudio(call, take, path), expected);
 assert.equal(questions.length, 2);

 const duplicate: SunoCall = async () => ({id: 'same', audio_id: take, status: 'complete', answer: JSON.stringify(clearedListening)});
 assert.deepEqual(await reviewSunoNarrationAudio(duplicate, take, join(English.output, 'duplicate.json')),
  ['Suno did not supply a separate quiet-background review.']);
});

test('a later run can review a take after repeated Suno analysis errors', async t => {
 const {English} = await plan(t);
 const path = join(English.output, 'analysis-outage.json');
 let requests = 0;
 const call: SunoCall = async (tool, args) => {
  if (tool === 'audio-listen') return {id: `listen-${++requests}`, audio_id: take, status: 'processing'};
  assert.equal(tool, 'audio-listen-wait');
  assert.deepEqual(args, {id: `listen-${requests}`});
  return requests <= 2
   ? {id: `listen-${requests}`, audio_id: take, status: 'error', error: 'analysis unavailable'}
   : {id: `listen-${requests}`, audio_id: take, status: 'complete', answer: JSON.stringify(clearedListening)};
 };
 assert.match((await reviewSunoNarrationAudio(call, take, path))[0], /failed after retry/);
 assert.equal(requests, 2);
 assert.deepEqual(await reviewSunoNarrationAudio(call, take, path), []);
 assert.equal(requests, 4);
});

test('withholds a malformed per-clip analysis and surfaces account-wide failures', async t => {
 const {English} = await plan(t);
 const path = join(English.output, 'bad-envelope.json');
 assert.deepEqual(await reviewSunoNarrationAudio(async () => ({status: 'unknown'}), take, path),
  ['Suno supplied an invalid listening response.']);
 await assert.rejects(reviewSunoNarrationAudio(async () => {
  throw new SunoToolError('audio-listen', JSON.stringify({reason: 'quota_exceeded'}));
 }, take, path), /quota_exceeded/);
});

test('rechecks only the listening pass that returned an unusable verdict', async t => {
 const {English} = await plan(t);
 const path = join(English.output, 'bad-quiet-verdict.json');
 let requests = 0;
 const call: SunoCall = async tool => {
  assert.equal(tool, 'audio-listen');
  return {
   id: `analysis-${++requests}`, audio_id: take, status: 'complete',
   answer: requests === 2 ? 'The voice sounds fine.' : JSON.stringify(clearedListening),
  };
 };
 assert.deepEqual(await reviewSunoNarrationAudio(call, take, path), ['Suno returned an unreadable voice-effects verdict.']);
 assert.equal(requests, 2);
 assert.deepEqual(await reviewSunoNarrationAudio(call, take, path), []);
 assert.equal(requests, 3);
});

for (const malformed of [false, true]) test(malformed
 ? 'resuming after a malformed wait response starts a new review'
 : 'resuming after a missing listening request starts a new review', async t => {
 const {English} = await plan(t);
 const path = join(English.output, 'lost-listen.json');
 const missing: SunoCall = async (tool, args) => {
  if (tool === 'audio-listen') return {id: 'lost', audio_id: take, status: 'processing'};
  assert.deepEqual(args, {id: 'lost'});
  if (malformed) return {id: 'lost', audio_id: take, status: 'complete', answer: {}};
  throw new SunoToolError(tool, JSON.stringify({reason: 'not_found'}));
 };
 assert.deepEqual(await reviewSunoNarrationAudio(missing, take, path),
  [malformed ? 'Suno supplied an invalid listening response.' : 'Suno could not find the clip or its listening request.']);
 let requests = 0;
 const recovered: SunoCall = async tool => {
  assert.equal(tool, 'audio-listen');
  return {id: `replacement-${++requests}`, audio_id: take, status: 'complete', answer: JSON.stringify(clearedListening)};
 };
 assert.deepEqual(await reviewSunoNarrationAudio(recovered, take, path), []);
 assert.equal(requests, 2);
});

test('retries a listening request when Suno has too many questions pending', async t => {
 const {English} = await plan(t);
 let requests = 0;
 const call: SunoCall = async (tool, args) => {
  assert.equal(tool, 'audio-listen');
  assert.equal((args as {id: string}).id, take);
  if (++requests === 1) throw new SunoToolError(tool, JSON.stringify({
   reason: 'concurrency_limit_exceeded', retry_after_seconds: 0.001,
  }));
  return {id: `listen-${requests}`, audio_id: take, status: 'complete', answer: JSON.stringify(clearedListening)};
 };
 assert.deepEqual(await reviewSunoNarrationAudio(call, take, join(English.output, 'busy.json')), []);
 assert.equal(requests, 3);
});

test('reviews the applied Suno style against the saved request before listening clearance', async t => {
 const {English} = await plan(t);
 const request = {
  ...English.request,
  style: 'Read in native English. Use a dry booth, clean pauses, and an unhurried pace. Keep the background silent between phrases.',
 };
 await atomicJson(join(English.output, 'request.json'), {request});
 const path = join(English.output, 'review.json');
 const calls: string[] = [];
 const settings = {style: request.style, negative_style: request.negative_style.split(', ').reverse().join(',')};
 const call: SunoCall = async (tool, args) => {
  calls.push(tool);
  if (tool === 'audio-retrieve') {
   assert.deepEqual(args, {id: take});
   return {id: take, metadata: settings};
  }
  assert.equal(tool, 'audio-listen');
  return {id: `review-${calls.length}`, audio_id: take, status: 'complete', answer: JSON.stringify(clearedListening)};
 };
 const review = await reviewSunoPassageTake(call, take, English.output, path);
 assert.deepEqual(review.findings, []);
 assert.match(review.notes.join(' '), /slower delivery.*recording treatment.*under the voice unspecified.*general audio generation/);
 assert.deepEqual(calls, ['audio-retrieve', 'audio-listen', 'audio-listen']);
 assert.deepEqual(await readJson(`${path}.style`), {
  clipId: take, requested: {style: request.style, negative_style: request.negative_style}, applied: settings,
  findings: [], notes: review.notes,
 });
});

test('blocks Suno style drift, missing exclusions, references, and enabled backing before listening', async t => {
 const {English} = await plan(t);
 await atomicJson(join(English.output, 'request.json'), {request: English.request});
 const path = join(English.output, 'review.json');
 const call: SunoCall = async tool => {
  assert.equal(tool, 'audio-retrieve');
  return {id: take, metadata: {style: 'Different delivery', reference_audio_ids: [source], backing_music: true}};
 };
 const review = await reviewSunoPassageTake(call, take, English.output, path);
 assert.deepEqual(review.findings, [
  'Suno returned a narration style different from the submitted style.',
  'Suno returned style exclusions different from the submitted exclusions.',
  'Suno reports an audio source or saved voice on a text-only take.',
  'Suno reports that backing music was enabled.',
 ]);
 const wrongClip: SunoCall = async () => ({id: source, metadata: {}});
 assert.deepEqual((await reviewSunoPassageTake(wrongClip, take, English.output, path)).findings,
  ['Suno returned style settings for a different clip.']);
});

test('keeps an audition review when no Suno take clears and a review is unavailable', async t => {
 const {English} = await plan(t);
 await atomicJson(join(English.output, 'request.json'), {request: English.request});
 const clips = [source, take].map(id => ({id, song_url: song(id), status: 'complete', metadata: {model: 'v6' as const, duration: 28}}));
 const call: SunoCall = async (tool, args) => {
  const {id} = args as {id: string};
  if (tool === 'audio-retrieve') {
   if (id === source) throw Error('Suno review connection lost');
   return {id, metadata: {style: English.request.style, negative_style: English.request.negative_style}};
  }
  assert.equal(tool, 'audio-listen');
  return {id: 'listening', audio_id: take, status: 'complete', answer: JSON.stringify({...clearedListening, backgroundMusic: 'audible'})};
 };
 const {path, takes} = await reviewSunoPassageTakes(call, English, clips);
 assert.deepEqual(takes.map(({status, playbackUrl, findings}) => ({status, playbackUrl, findings})), [
  {status: 'review-error', playbackUrl: song(source), findings: ['Suno review connection lost']},
  {status: 'rejected', playbackUrl: song(take), findings: ['Audible background music in narration.']},
 ]);
 assert.deepEqual(await readJson(path), {language: 'en', persona: 'darya', passage: 's1', takes});
});

async function mockSuno(book: string) {
 const bin = join(book, 'bin');
 await mkdir(bin);
 await writeFile(join(bin, 'codex'), `#!/usr/bin/env node
const {createInterface} = require('node:readline');
const {readFileSync, writeFileSync, existsSync} = require('node:fs');
const settingsFile = ${JSON.stringify(join(bin, 'applied-settings.json'))};
const applied = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')) : {};
const early = ${JSON.stringify(take)}, later = ${JSON.stringify(source)};
const clear = ${JSON.stringify(clearedListening)};
let batch = 0;
createInterface({input: process.stdin}).on('line', line => {
 const {id, method, params} = JSON.parse(line);
 if (id === undefined) return;
 let result = method === 'thread/start' ? {thread: {id: 'fake'}} : {};
 if (method === 'mcpServer/tool/call') {
  const args = params.arguments;
  if (params.tool === 'account-usage' && process.env.NARRIVOY_TEST_SUNO_UNAVAILABLE) {
   result = {isError: true, content: [{type: 'text', text: 'Suno temporarily unavailable'}]};
  } else {
   let value;
   switch (params.tool) {
    case 'account-usage': value = {allowed_models: ['v6']}; break;
    case 'audio-create': {
     if (process.env.NARRIVOY_TEST_SUNO_RESUMING) throw Error('Resume created a new batch');
     const first = process.env.NARRIVOY_TEST_SUNO_BATCHES ? ++batch === 1 : args.lyrics.startsWith('First');
     value = {clip_ids: first && process.env.NARRIVOY_TEST_SUNO_EMPTY_RESULT ? [early, later] : [first ? early : later]};
     for (const clip of value.clip_ids) applied[clip] = {style: args.style, negative_style: args.negative_style};
     writeFileSync(settingsFile, JSON.stringify(applied));
     break;
    }
    case 'audio-wait': value = {clips: args.ids.map(id => ({id, song_url: 'https://suno.com/song/'+id,
     status: 'complete', metadata: {model: 'v6', duration: 20}}))}; break;
    case 'audio-retrieve': value = {id: args.id, metadata: applied[args.id]}; break;
    case 'audio-listen':
     if (process.env.NARRIVOY_TEST_SUNO_LISTEN_QUOTA) {
      process.stdout.write(JSON.stringify({id, result: {isError: true,
       content: [{type: 'text', text: JSON.stringify({reason: 'quota_exceeded'})}]}})+'\\n');
      return;
     }
     if (args.id === early && process.env.NARRIVOY_TEST_SUNO_EMPTY_RESULT) {
      process.stdout.write(JSON.stringify({id, result: {content: []}})+'\\n');
      return;
     }
     value = args.id === early && process.env.NARRIVOY_TEST_SUNO_LISTEN_ERROR
      ? {id: 'error-'+id, audio_id: args.id, status: 'error', error: 'analysis failed'}
      : {id: args.question.includes('Listen again') ? 'second' : 'first', audio_id: args.id, status: 'complete',
        answer: JSON.stringify({...clear, echo: args.id === early && !process.env.NARRIVOY_TEST_SUNO_EARLY_READY ? 'audible' : 'none'})};
     break;
    case 'audio-download':
     if (args.id !== later) {
      if (!process.env.NARRIVOY_TEST_SUNO_EARLY_READY || args.confirm) throw Error('Attempted to download the rejected take');
      value = {status: 'requires_credit'};
      break;
     }
     if (args.confirm) {
      process.stdout.write(JSON.stringify({id, result: {isError: true,
       content: [{type: 'text', text: 'Reached second batch confirmation'}]}})+'\\n');
      return;
     }
     value = {status: 'requires_credit'};
     break;
    default: throw Error('Unexpected call: '+params.tool);
   }
   result = {structuredContent: value};
  }
 }
 process.stdout.write(JSON.stringify({id, result})+'\\n');
});
`, {mode: 0o700});
 return {...process.env, PATH: `${bin}:${process.env.PATH}`};
}

const execute = promisify(execFile);
const ffToolsAvailable = ['ffmpeg', 'ffprobe'].every(tool => spawnSync(tool, ['-version'], {stdio: 'ignore'}).status === 0);
const bridgePrerequisites = {skip: !ffToolsAvailable && 'FFmpeg and FFprobe are required'};
test('generation continues after a rejected passage and prints later cleared takes', async t => {
 const {settings} = await plan(t);
 await atomicJson(join(settings.book, 'reader-draft.json'), {id: 'book', version: 1, editions: {
  en: {passages: [{id: 'first', text: 'First passage.'}, {id: 'second', text: 'Second passage.'}]},
 }});
 const env = {...await mockSuno(settings.book), NARRIVOY_TEST_SUNO_LISTEN_ERROR: '1'};
 const cli = fileURLToPath(new URL('../generation/reference-narration.ts', import.meta.url));
 await assert.rejects(execute(process.execPath, ['--import', 'tsx', cli, settings.book,
  '--language', 'en', '--persona', 'darya', '--generate'], {env, timeout: 15_000}), (error: unknown) => {
  const {stdout, stderr} = error as {stdout: string; stderr: string};
  assert.ok(stdout.includes(song(source)), `stdout: ${stdout}; stderr: ${stderr}`);
  assert.ok(!stdout.includes(song(take)));
  assert.match(stderr, /Suno voice-effects review failed after retry: analysis failed/);
  assert.match(stderr, /No Suno take cleared the style and listening checks for first/);
  return true;
 });
 const first = join(settings.book, 'work/suno-narration/en/darya/first');
 const [attempt] = await readdir(first);
 const {takes} = await readJson(join(first, attempt, 'review.json'));
 assert.equal(takes[0].status, 'rejected');
 assert.equal(takes[0].playbackUrl, song(take));
 assert.match(takes[0].findings[0], /analysis failed/);
});

test('generation checks the next take after an empty listening result', async t => {
 const {settings} = await plan(t);
 await atomicJson(join(settings.book, 'reader-draft.json'), {id: 'book', version: 1, editions: {
  en: {passages: [{id: 'first', text: 'First passage.'}]},
 }});
 const env = {...await mockSuno(settings.book), NARRIVOY_TEST_SUNO_EMPTY_RESULT: '1'};
 const cli = fileURLToPath(new URL('../generation/reference-narration.ts', import.meta.url));
 const {stdout, stderr} = await execute(process.execPath, ['--import', 'tsx', cli, settings.book,
  '--language', 'en', '--persona', 'darya', '--generate'], {env, timeout: 15_000});
 assert.ok(stdout.includes(song(source)), `stdout: ${stdout}; stderr: ${stderr}`);
 assert.ok(!stdout.includes(song(take)));
 assert.match(stderr, /invalid listening response/);
});

test('a failed onboarding resume preserves only current pending download approvals', bridgePrerequisites, async t => {
 const {settings} = await plan(t);
 const env = {...await mockSuno(settings.book), NARRIVOY_TEST_SUNO_UNAVAILABLE: '1'};
 const bridge = fileURLToPath(new URL('../generation/book-onboarding-bridge.ts', import.meta.url));
 const payload = {title: 'Story', language: 'en', persona: 'darya', script: 'First passage.',
  passage: 'first', asrPython: '/usr/bin/true'};
 const request = join(settings.book, 'request.json');
 const journal = join(settings.book, 'journal.json');
 await atomicJson(request, payload);
 for (const [policy, pending] of [[sunoReviewPolicy, [take]], ['older', []]] as const) {
  await atomicJson(journal, {sunoReviewPolicy: policy, pending: [take]});
  await assert.rejects(execute(process.execPath, ['--import', 'tsx', bridge, 'narrate', request],
   {env, timeout: 15_000}), /Suno temporarily unavailable/);
  const actual = JSON.parse(await readFile(journal, 'utf8'));
  assert.deepEqual(actual.pending, pending);
  assert.equal(actual.sunoReviewPolicy, sunoReviewPolicy);
 }
 await assert.rejects(execute(process.execPath, ['--import', 'tsx', bridge, 'narrate', request],
  {env: {...env, NARRIVOY_TEST_SUNO_UNAVAILABLE: '', NARRIVOY_TEST_SUNO_LISTEN_QUOTA: '1'}, timeout: 15_000}),
  {code: 75, message: /Suno audio-listen: .*quota_exceeded/});
});

for (const outage of [false, true]) test(outage
 ? 'prioritizes second-batch approval after the first batch recovers'
 : 'resuming a second-batch approval passes the rejected first batch', bridgePrerequisites, async t => {
 const {settings} = await plan(t);
 const env = {...await mockSuno(settings.book), NARRIVOY_TEST_SUNO_BATCHES: '1'};
 const bridge = fileURLToPath(new URL('../generation/book-onboarding-bridge.ts', import.meta.url));
 const payload = {title: 'Story', language: 'en', persona: 'darya', script: 'First passage.',
  passage: 'first', asrPython: '/usr/bin/true'};
 const request = join(settings.book, 'request.json');
 const invoke = (env: NodeJS.ProcessEnv) =>
  execute(process.execPath, ['--import', 'tsx', bridge, 'narrate', request], {env, timeout: 15_000});
 await atomicJson(request, payload);
 await assert.rejects(invoke(outage?{...env, NARRIVOY_TEST_SUNO_LISTEN_ERROR: '1'}:env), /Suno requires explicit approval/);
 const journal = join(settings.book, 'journal.json');
 assert.deepEqual(JSON.parse(await readFile(journal, 'utf8')).pending, [source]);
 await atomicJson(request, {...payload, approvedDownloads: [source]});
 await assert.rejects(invoke({...env, NARRIVOY_TEST_SUNO_RESUMING: '1',
  ...(outage?{NARRIVOY_TEST_SUNO_EARLY_READY: '1'}:{})}), /Reached second batch confirmation/);
});
