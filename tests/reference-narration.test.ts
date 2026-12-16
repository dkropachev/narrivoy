import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {atomicJson} from '../shared/io.js';
import {generateSunoPassage, planSunoNarration} from '../generation/reference-narration.js';
import type {SunoCall} from '../generation/suno.js';
import {reviewSunoNarrationAudio} from '../generation/suno-narration-review.js';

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
  if (waits === 2) return {clips: [{...complete, metadata: {...complete.metadata, model: 'v6-mini'}}]};
  return {clips: [complete]};
 };
 await assert.rejects(generateSunoPassage(English, call), /connection lost/);
 await assert.rejects(generateSunoPassage(English, call), /v6/);
 assert.deepEqual(await generateSunoPassage(English, call), [complete]);
 assert.deepEqual(await generateSunoPassage(English, call), [complete]);
 assert.deepEqual(tools, ['audio-create', 'audio-wait', 'audio-wait', 'audio-wait']);
});

test('reuses the stored request key after an uncertain submission', async t => {
 const {English} = await plan(t);
 const keys: string[] = [];
 const call: SunoCall = async (tool, args) => {
  assert.equal(tool, 'audio-create');
  keys.push((args as typeof English.request).idempotency_key);
  throw new Error('submission outcome unknown');
 };
 await assert.rejects(generateSunoPassage(English, call), /outcome unknown/);
 await assert.rejects(generateSunoPassage({...English, request: {
  ...English.request, style: 'An updated prompt', idempotency_key: 'new-key',
 }}, call), /outcome unknown/);
 assert.deepEqual(keys, [English.request.idempotency_key, English.request.idempotency_key]);
 await atomicJson(join(English.output, 'request.json'), {startedAt: 0});
 await assert.rejects(generateSunoPassage(English, call), /retry key has expired/);
 assert.equal(keys.length, 2);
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
 await assert.rejects(reviewSunoNarrationAudio(wrongClip, take, join(English.output, 'wrong.json')), /different clip/);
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
  return {id: 'quiet', audio_id: take, status: 'complete', answer: JSON.stringify({...clearedListening, soundEffects: 'uncertain', distractingPauses: 'audible'})};
 };
 const expected = ['Could not rule out sound effects or background ambience in narration.', 'Distracting pauses in narration.'];
 assert.deepEqual(await reviewSunoNarrationAudio(call, take, path), expected);
 assert.deepEqual(await reviewSunoNarrationAudio(call, take, path), expected);
 assert.equal(questions.length, 2);

 const duplicate: SunoCall = async () => ({id: 'same', audio_id: take, status: 'complete', answer: JSON.stringify(clearedListening)});
 assert.deepEqual(await reviewSunoNarrationAudio(duplicate, take, join(English.output, 'duplicate.json')),
  ['Suno did not supply a separate quiet-background review.']);
});
