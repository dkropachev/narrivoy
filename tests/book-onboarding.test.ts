import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {downloadSunoTake,subscriptionFragments} from '../generation/book-onboarding-bridge.js';
import {recordSubscriptionPassageWithRetry,SpeechCaptureTimeout} from '../generation/onboarding-speech.js';
import {SpeechDisconnectedError} from '../generation/rpc.js';
import type {SunoCall} from '../generation/suno.js';

test('Suno download spends a credit only on the approved take and never repeats an uncertain confirmation', async t => {
 const dir = await mkdtemp(join(tmpdir(), 'onboarding-download-'));
 t.after(() => rm(dir, {recursive: true, force: true}));
 const id = 'd7487748-9c73-4afe-a8b6-e84924f903e1';
 const target = join(dir, 'take.mp3');
 const calls: object[] = [];
 const call: SunoCall = async (tool, args) => {
  assert.equal(tool, 'audio-download');
  calls.push(args);
  if ('confirm' in args) throw Error('confirmation outcome unknown');
  return {status: 'requires_credit'};
 };
 assert.equal(await downloadSunoTake(call, id, target, false), 'requires_credit');
 assert.deepEqual(calls, [{id, format: 'mp3'}]);
 await assert.rejects(downloadSunoTake(call, id, target, true), /confirmation outcome unknown/);
 assert.equal(await downloadSunoTake(call, id, target, true), 'requires_credit');
 assert.deepEqual(calls, [
  {id, format: 'mp3'},
  {id, format: 'mp3'},
  {id, format: 'mp3', confirm: true},
  {id, format: 'mp3'},
 ]);
});

test('Codex narration retries the same passage after disconnection and a capture timeout', async () => {
 const signal = new AbortController().signal;
 const request = ['The bear left the house.', 'en', 'capture.wav', 'Calm.', signal] as const;
 let attempts = 0;
 await recordSubscriptionPassageWithRetry(...request, async (...recording) => {
  assert.deepEqual(recording, request);
  attempts++;
  if (attempts === 1) throw new SpeechDisconnectedError('SIGTERM');
  if (attempts === 2) throw new SpeechCaptureTimeout('No voice captured.');
 });
 assert.equal(attempts, 3);
});

test('Codex fallback fragments reconstruct the exact passage across sentence and word breaks', () => {
 const first = 'The three bears stopped at the cottage near the edge of the forest.';
 const second = 'Golden Hair turned from the doorway, waved to her grandmother and led the three bears toward the quiet room.';
 const third = 'The small bear listened while the others put down their belongings beside the old wooden door.';
 assert.deepEqual(subscriptionFragments('The bear paused.', 'en'), ['The bear paused.']);
 assert.deepEqual(subscriptionFragments(`${first} ${second}\n\n${third}`, 'en'), [`${first} ${second}`, third]);
 const phrase = 'Золотоволоска медленно вышла из дома и оглянулась на деревья';
 const sentence = Array(8).fill(phrase).join(' ') + '.';
 const parts = subscriptionFragments(sentence, 'ru');
 assert(parts.every(part => part.length >= 70 && part.length <= 200));
 assert.equal(parts.join(' '), sentence);
});

test('Codex narration bounds disconnect recovery and stops for rejection or cancellation', async () => {
 const controller = new AbortController();
 const input = ['The bear left the house.', 'en', 'capture.wav', 'Calm.', controller.signal] as const;
 let attempts = 0;
 await assert.rejects(recordSubscriptionPassageWithRetry(...input, async () => {
  attempts++;
  throw new SpeechDisconnectedError();
 }), SpeechDisconnectedError);
 assert.equal(attempts, 3);
 const authError = new Error('Sign in to Codex on the workstation.');
 await assert.rejects(recordSubscriptionPassageWithRetry(...input, async () => {
  attempts++;
  throw authError;
 }), authError);
 assert.equal(attempts, 4);
 const stopped = new Error('Onboarding stopped.');
 await assert.rejects(recordSubscriptionPassageWithRetry(...input, async () => {
  attempts++;
  controller.abort(stopped);
  throw new SpeechDisconnectedError();
 }));
 assert.equal(attempts, 5);
});
