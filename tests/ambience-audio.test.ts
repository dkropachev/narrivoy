import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {renderAmbience, type RenderCue} from '../generation/ambience-audio.js';
import {wav} from '../generation/narration.js';

const sampleRate = 48000;
const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], {stdio: 'ignore'}).status === 0;

function asset(path: string, milliseconds: number, value: (frame: number) => number) {
 const pcm = Buffer.alloc(milliseconds * 48 * 4);
 for (let frame = 0; frame < milliseconds * 48; frame++) {
  const sample = Math.round(32767 * value(frame));
  pcm.writeInt16LE(sample, frame * 4);
  pcm.writeInt16LE(sample, frame * 4 + 2);
 }
 return writeFile(path, wav(pcm, sampleRate, 2));
}

function read(path: string) {
 const audio = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', path, '-f', 'f32le', 'pipe:1']);
 return {
  frames: audio.length / 8,
  at: (ms: number) => audio.readFloatLE(Math.round(ms * 48) * 8),
 };
}

function cue(path: string, overrides: Partial<RenderCue> = {}): RenderCue {
 return {
  id: 'test-effect', assetPath: path, kind: 'one-shot', startMs: 50, endMs: 300,
  gainDb: 0, fadeInMs: 10, fadeOutMs: 10, ...overrides,
 };
}

test('renders exact duration, silence and short one-shots with cue fades', {skip: !ffmpegAvailable}, async t => {
 const directory = await mkdtemp(join(tmpdir(), 'ambience-test-'));
 t.after(() => rm(directory, {recursive: true, force: true}));
 const input = join(directory, 'effect.wav');
 const output = join(directory, 'result.wav');
 await asset(input, 100, () => 0.5);
 await renderAmbience([cue(input)], 500, output);
 const result = read(output);
 assert.equal(result.frames, 24000);
 assert.equal(result.at(49), 0);
 assert.ok(Math.abs(result.at(55) - 0.25) < 0.001);
 assert.ok(Math.abs(result.at(100) - 0.5) < 0.001);
 assert.ok(Math.abs(result.at(145) - 0.25) < 0.002);
 assert.equal(result.at(155), 0);
 assert.equal(result.at(499), 0);
});

test('crossfades loop seams and applies one level correction to overlaps', {skip: !ffmpegAvailable}, async t => {
 const directory = await mkdtemp(join(tmpdir(), 'ambience-test-'));
 t.after(() => rm(directory, {recursive: true, force: true}));
 const input = join(directory, 'loop.wav');
 const output = join(directory, 'loop-result.wav');
 await asset(input, 100, frame => frame < 50 * 48 ? 0.25 : -0.25);
 await renderAmbience([cue(input, {kind: 'loop', fadeInMs: 0, fadeOutMs: 0})], 500, output);
 const loop = read(output);
 // The repeat starts at 125ms with a 25ms crossfade from its preceding tail.
 assert.ok(loop.at(125) < -0.24);
 assert.ok(Math.abs(loop.at(137.5)) < 0.001);
 assert.ok(loop.at(149) > 0.24);
 assert.ok(loop.at(275) < -0.24);
 assert.equal(loop.at(300), 0);

 const constant = join(directory, 'constant.wav');
 const overlapOutput = join(directory, 'overlap-result.wav');
 await asset(constant, 250, () => 0.8);
 await renderAmbience([
  cue(constant, {fadeInMs: 0, fadeOutMs: 0}),
  cue(constant, {id: 'second-effect', startMs: 150, fadeInMs: 0, fadeOutMs: 0}),
 ], 500, overlapOutput);
 const overlap = read(overlapOutput);
 assert.ok(Math.abs(overlap.at(100) - 0.495) < 0.001);
 assert.ok(Math.abs(overlap.at(200) - 0.99) < 0.001);
});

test('rejects invalid source audio without writing output', {skip: !ffmpegAvailable}, async t => {
 const directory = await mkdtemp(join(tmpdir(), 'ambience-test-'));
 t.after(() => rm(directory, {recursive: true, force: true}));
 const input = join(directory, 'invalid.wav');
 const output = join(directory, 'missing.wav');
 await writeFile(input, 'Not audio');
 await assert.rejects(renderAmbience([cue(input)], 500, output), /Cannot decode ambience asset/);
});

test('matches active cue level to nearby speech and rejects silent score', {skip: !ffmpegAvailable}, async t => {
 const directory = await mkdtemp(join(tmpdir(), 'ambience-test-'));
 t.after(() => rm(directory, {recursive: true, force: true}));
 const voice = join(directory, 'voice.wav');
 const effect = join(directory, 'effect.wav');
 const silent = join(directory, 'silent-score.wav');
 await Promise.all([
  asset(voice, 2000, frame => frame < 48000 ? 0.25 : 0.1),
  asset(effect, 250, frame => frame < 40 * 48 ? 0.5 : 0),
  asset(silent, 250, () => 0),
 ]);
 const output = join(directory, 'relative.wav');
 const transient = {speechRelative:true, gainDb:-9, fadeInMs:0, fadeOutMs:0};
 await renderAmbience([
  cue(effect, transient),
  cue(effect, {...transient,id:'soft-speech',startMs:1400,endMs:1650}),
 ], 2000, output, undefined, voice);
 const result = read(output);
 assert.ok(Math.abs(result.at(55) - 0.25 * 10 ** (-9 / 20)) < 0.001);
 assert.ok(Math.abs(result.at(1405) - 0.1 * 10 ** (-9 / 20)) < 0.001);
 assert.equal(result.at(500), 0);
 await assert.rejects(renderAmbience([cue(silent,{...transient,id:'score',gainDb:-16})],2000,
  join(directory,'bad.wav'),undefined,voice),/Cue score renders as silence/);
});
