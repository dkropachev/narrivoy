import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {copyFile, mkdtemp, open, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';

export type RenderCue = {
 id: string;
 assetPath: string;
 kind: 'loop' | 'one-shot';
 startMs: number;
 endMs: number;
 gainDb: number;
 fadeInMs: number;
 fadeOutMs: number;
 speechRelative?: boolean;
};

const exec = promisify(execFile);
const sampleRate = 48000;
const channels = 2;
const frameBytes = channels * Float32Array.BYTES_PER_ELEMENT;
const frames = (ms: number) => Math.round(ms * sampleRate / 1000);
const seamLimit = frames(50);
const blockFrames = frames(1000);
const outputPeakLimit = 0.99;

function validate(cues: RenderCue[], durationMs: number) {
 if (!Number.isSafeInteger(frames(durationMs)) || frames(durationMs) <= 0) {
  throw new Error('Ambience duration must be positive and fit in the sample timeline.');
 }
 for (const cue of cues) {
  if (
   ![cue.startMs, cue.endMs, cue.gainDb, cue.fadeInMs, cue.fadeOutMs].every(Number.isFinite) ||
   cue.startMs < 0 || cue.endMs > durationMs || frames(cue.endMs) <= frames(cue.startMs) ||
   cue.fadeInMs < 0 || cue.fadeOutMs < 0
  ) {
   throw new Error(`Invalid ambience level, fades or time range for ${cue.id}.`);
  }
 }
}

async function loadAsset(path: string, maxFrames: number, signal?: AbortSignal, startMs = 0) {
 if (!(await stat(path)).isFile()) throw new Error('Expected a local audio file.');
 const {stdout} = await exec('ffmpeg', [
  '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file', '-ss', (startMs/1000).toFixed(3), '-i', path,
  '-map', '0:a:0', '-af', `aresample=${sampleRate},atrim=end_sample=${maxFrames}`,
  '-ac', String(channels), '-f', 'f32le', 'pipe:1',
 ], {encoding: 'buffer', maxBuffer: maxFrames * frameBytes + 64 * 1024, signal});
 if (!stdout.length || stdout.length % frameBytes) throw new Error('Decoded audio has no complete samples.');
 return stdout;
}

function prepareCue(cue: RenderCue, assetPath: string, samples: Buffer) {
 const sourceFrames = samples.length / frameBytes;
 const start = frames(cue.startMs);
 const cueFrames = frames(cue.endMs) - start;
 const length = cue.kind === 'one-shot' ? Math.min(cueFrames, sourceFrames) : cueFrames;
 const overlaps = cue.kind === 'loop' && sourceFrames < length;
 const seam = overlaps ? Math.min(seamLimit, Math.floor(sourceFrames / 4)) : 0;
 return {
  assetPath, samples, start, end: start + length, length,
  cycle: sourceFrames - seam, seam,
  gain: 10 ** (cue.gainDb / 20),
  fadeIn: Math.min(length, frames(cue.fadeInMs)),
  fadeOut: Math.min(length, frames(cue.fadeOutMs)),
 };
}

type PreparedCue = ReturnType<typeof prepareCue>;

function planCues(cues: RenderCue[]) {
 const lengths = new Map<string, number>();
 const ordered = cues.map(cue => {
  const path = resolve(cue.assetPath);
  const start = frames(cue.startMs);
  const length = frames(cue.endMs) - start;
  lengths.set(path, Math.max(lengths.get(path) ?? 0, length));
  return {cue, path, start};
 }).sort((a, b) => a.start - b.start);
 return {ordered, lengths};
}

async function decodeAsset(path: string, length: number, signal?: AbortSignal) {
 try {
  return await loadAsset(path, length, signal);
 } catch (error) {
  throw new Error(`Cannot decode ambience asset ${path}: ${(error as Error).message}`, {cause: error});
 }
}

function cueSample(cue: PreparedCue, elapsed: number, channel: number) {
 const sourceFrame = elapsed % cue.cycle;
 // Overlap each repeat with the tail of the preceding copy.
 const overlap = elapsed >= cue.cycle && sourceFrame < cue.seam;
 const head = overlap ? (1 - Math.cos(Math.PI * sourceFrame / cue.seam)) / 2 : 1;
 const fadeIn = cue.fadeIn ? Math.min(1, elapsed / cue.fadeIn) : 1;
 const fadeOut = cue.fadeOut ? Math.min(1, (cue.length - 1 - elapsed) / cue.fadeOut) : 1;
 const byte = sourceFrame * frameBytes + channel * Float32Array.BYTES_PER_ELEMENT;
 const sample = cue.samples.readFloatLE(byte);
 const tail = overlap ? cue.samples.readFloatLE(byte + cue.cycle * frameBytes) : 0;
 return fadeIn * fadeOut * (head * sample + (1 - head) * tail);
}

const levelWindow = frames(20);
function activeLevel(length: number, sample: (frame: number, channel: number) => number) {
 const levels = [];
 for (let start = 0; start < length; start += levelWindow) {
  const end = Math.min(length, start + levelWindow);
  let energy = 0;
  for (let frame = start; frame < end; frame++) {
   for (let channel = 0; channel < channels; channel++) energy += sample(frame, channel) ** 2;
  }
  levels.push(Math.sqrt(energy / ((end - start) * channels)));
 }
 const peak = levels.reduce((max, level) => Math.max(max, level), 0);
 const active = levels.filter(level => level > Math.max(0.0001, peak * 0.1)).sort((a, b) => a - b);
 return active[Math.floor(active.length * 0.75)] ?? 0;
}

async function checkCueLevel(cue: PreparedCue, plan: RenderCue, narration: string, signal?: AbortSignal) {
 const source = activeLevel(cue.length, (frame, channel) => cueSample(cue, frame, channel));
 if (!Number.isFinite(source) || source < 0.0001) throw new Error(`Cue ${plan.id} renders as silence.`);
 if (plan.speechRelative) {
  const start = Math.max(0, plan.startMs - 350);
  const length = Math.min(5000, plan.endMs - start + 450);
  const speech = await loadAsset(narration, frames(length), signal, start);
  const voice = activeLevel(speech.length / frameBytes, (frame, channel) =>
   speech.readFloatLE((frame * channels + channel) * Float32Array.BYTES_PER_ELEMENT));
  // Limit boosts on very quiet source material and preserve headroom on transients.
  cue.gain *= Math.min(8, (voice || 0.05) / source);
 }
 if (source * cue.gain < 0.0001) throw new Error(`Cue ${plan.id} is inaudible at its rendered level.`);
}

function addCue(block: Float64Array, cue: PreparedCue, blockStart: number, blockEnd: number) {
 const start = Math.max(blockStart, cue.start);
 const end = Math.min(blockEnd, cue.end);
 for (let frame = start; frame < end; frame++) {
  for (let channel = 0; channel < channels; channel++) {
   block[(frame - blockStart) * channels + channel] += cue.gain * cueSample(cue, frame - cue.start, channel);
  }
 }
}

export async function renderAmbience(cues: RenderCue[], durationMs: number, outputPath: string, signal?: AbortSignal, narration?: string): Promise<void> {
 validate(cues, durationMs);
 const totalFrames = frames(durationMs);
 signal?.throwIfAborted();
 const {ordered, lengths} = planCues(cues);
 const directory = await mkdtemp(join(tmpdir(), 'book-ambience-'));
 const rawPath = join(directory, 'ambience.f32');
 const wavPath = join(directory, 'ambience.wav');
 try {
  const raw = await open(rawPath, 'wx');
  let peak = 0;
  try {
   let next = 0;
   let active: PreparedCue[] = [];
   const loaded = new Map<string, {samples: Buffer; uses: number}>();
   for (let start = 0; start < totalFrames; start += blockFrames) {
    signal?.throwIfAborted();
    const end = Math.min(totalFrames, start + blockFrames);
    active = active.filter(cue => {
     if (cue.end > start) return true;
     const asset = loaded.get(cue.assetPath)!;
     if (--asset.uses === 0) loaded.delete(cue.assetPath);
     return false;
    });
    while (next < ordered.length && ordered[next].start < end) {
     const {cue, path} = ordered[next++];
     let asset = loaded.get(path);
     if (!asset) {
      asset = {samples: await decodeAsset(path, lengths.get(path)!, signal), uses: 0};
      loaded.set(path, asset);
     }
     asset.uses++;
     const prepared = prepareCue(cue, path, asset.samples);
    if (narration) await checkCueLevel(prepared, cue, narration, signal);
    active.push(prepared);
    }
    const block = new Float64Array((end - start) * channels);
    for (const cue of active) addCue(block, cue, start, end);
    const bytes = Buffer.alloc((end - start) * frameBytes);
    for (let i = 0; i < block.length; i++) {
     bytes.writeFloatLE(block[i], i * Float32Array.BYTES_PER_ELEMENT);
     peak = Math.max(peak, Math.abs(block[i]));
    }
    await raw.writeFile(bytes);
   }
  } finally {
   await raw.close();
  }
  if (!Number.isFinite(peak) || peak > 3.4e38) {
   throw new Error('The ambience mix contains invalid sample levels.');
  }
  // Apply one gain change to the complete track so overlap never causes pumping.
  const gain = peak > outputPeakLimit ? outputPeakLimit / peak : 1;
  await exec('ffmpeg', [
   '-nostdin', '-v', 'error', '-xerror', '-n',
   '-f', 'f32le', '-ar', String(sampleRate), '-ac', String(channels), '-i', rawPath,
   '-af', `volume=${gain}`, '-c:a', 'pcm_s24le', '-rf64', 'auto', wavPath,
  ], {signal});
  signal?.throwIfAborted();
  await copyFile(wavPath, outputPath, constants.COPYFILE_EXCL);
 } finally {
  await rm(directory, {recursive: true, force: true});
 }
}
