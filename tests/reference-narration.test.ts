import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {atomicJson} from '../shared/io.js';
import {generateReferencePassage, planReferenceNarration} from '../generation/reference-narration.js';
import type {SunoCall} from '../generation/suno.js';

const source = '56e81e41-b8e9-4820-b479-c746347e23a9';
const take = 'd7487748-9c73-4afe-a8b6-e84924f903e1';
const song = (id: string) => `https://suno.com/song/${id}`;

async function plan(t: TestContext) {
 const book = await mkdtemp(join(tmpdir(), 'narrivoy-reference-test-'));
 t.after(() => rm(book, {recursive: true, force: true}));
 const catalog = join(book, 'personas.json');
 await atomicJson(catalog, {ru: {darya: {name: 'Дарья', sourceUrl: song(source), backingMusic: false}}});
 await atomicJson(join(book, 'reader-draft.json'), {
  id: 'book', version: 1,
  editions: {
   en: {passages: [{id: 's1', text: 'Please check the lighthouse.'}]},
   es: {passages: [{id: 's1', text: 'Comprueba que el faro siga encendido.'}]},
  },
 });
 const settings = {book, catalog, persona: 'darya', referenceLanguage: 'ru'};
 return {settings, English: (await planReferenceNarration({...settings, language: 'en'}))[0]};
}

test('uses the same approved Russian reference with the exact words of each target edition', async t => {
 const {settings, English} = await plan(t);
 const [Spanish] = await planReferenceNarration({...settings, language: 'es'});
 assert.deepEqual(English.request, {
  id: source, model: 'v6', lyrics: 'Please check the lighthouse.',
  style: 'Spoken-word narration', controls: {audio_influence: 0.95}, duration: 40,
  title: 'book · en · Дарья · s1', idempotency_key: English.request.idempotency_key,
 });
 assert.equal(Spanish.request.id, source);
 assert.equal(Spanish.request.lyrics, 'Comprueba que el faro siga encendido.');
 assert.notEqual(English.request.idempotency_key, Spanish.request.idempotency_key);
 const [newAttempt] = await planReferenceNarration({...settings, language: 'en', targetSeconds: 60, audioInfluence: 0.75, attempt: 'longer'});
 assert.equal(newAttempt.request.duration, 60);
 assert.equal(newAttempt.request.controls.audio_influence, 0.75);
 assert.notEqual(newAttempt.output, English.output);
 await assert.rejects(planReferenceNarration({...settings, language: 'en', reference: 'quiet-backing'}), /no quiet-backing reference/);
});

test('resumes a known submission after a failed wait and caches only complete v6 takes', async t => {
 const {English} = await plan(t);
 const tools: string[] = [];
 const complete = {id: take, status: 'complete', song_url: song(take), metadata: {model: 'v6', duration: 26.52}};
 let waits = 0;
 const call: SunoCall = async (tool, args) => {
  tools.push(tool);
  if (tool === 'audio-covers-create') return {clip_ids: [take]};
  assert.deepEqual(args, {ids: [take], until: 'complete'});
  if (++waits === 1) throw new Error('connection lost');
  if (waits === 2) return {clips: [{...complete, metadata: {...complete.metadata, model: 'v6-mini'}}]};
  return {clips: [complete]};
 };
 await assert.rejects(generateReferencePassage(English, call), /connection lost/);
 await assert.rejects(generateReferencePassage(English, call), /v6/);
 assert.deepEqual(await generateReferencePassage(English, call), [complete]);
 assert.deepEqual(await generateReferencePassage(English, call), [complete]);
 assert.deepEqual(tools, ['audio-covers-create', 'audio-wait', 'audio-wait', 'audio-wait']);
});

test('reuses the stored request key after an uncertain submission', async t => {
 const {English} = await plan(t);
 const keys: string[] = [];
 const call: SunoCall = async (tool, args) => {
  assert.equal(tool, 'audio-covers-create');
  keys.push((args as typeof English.request).idempotency_key);
  throw new Error('submission outcome unknown');
 };
 await assert.rejects(generateReferencePassage(English, call), /outcome unknown/);
 await assert.rejects(generateReferencePassage(English, call), /outcome unknown/);
 assert.deepEqual(keys, [English.request.idempotency_key, English.request.idempotency_key]);
 await atomicJson(join(English.output, 'request.json'), {startedAt: 0});
 await assert.rejects(generateReferencePassage(English, call), /retry key has expired/);
 assert.equal(keys.length, 2);
});
