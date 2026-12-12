import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {downloadSunoTake} from '../generation/book-onboarding-bridge.js';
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
