import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readFile, rename, rm} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';
import type {Book, Edition} from '../shared/book.js';
import {hash, readJson} from '../shared/io.js';
import {renderAmbience, type RenderCue} from './ambience-audio.js';
import {narrate} from './narration.js';

const exec = promisify(execFile);
const ffmpeg = (...args: string[]) => exec('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', '-xerror', ...args]);
const seconds = (ms: number) => (ms / 1000).toFixed(3);
export type Cue = Omit<RenderCue, 'assetPath'> & {sound: string};
export type Clip = {
 id: string; lang: string; label: string; text: string;
 narration?: string; sound?: string; mix?: string; image?: string; imageAlt?: string;
 voice?: string; durationMs?: number; cues: Cue[];
};
export type MediaOptions = {root: string; ambience: string};
type Timeline = {
 bookId: string; bookVersion: number; bookTextSha256: string; language: Edition['language'];
 narration: {id: string; durationMs: number; sha256: string};
 sounds: Record<string, {asset: {path: string}}>; cues: (Cue & {passageId: string})[];
};

async function staged<T>(options: MediaOptions, work: (dir: string, prefix: string) => Promise<T>) {
 const root = join(options.root, 'media');
 await mkdir(root, {recursive: true});
 const staging = await mkdtemp(join(options.root, '.audio-'));
 const prefix = randomUUID();
 try {
  const result = await work(staging, prefix);
  await rename(staging, join(root, prefix));
  return result;
 } finally {
  await rm(staging, {recursive: true, force: true});
 }
}

function mp3(path: string) { return ['-map_metadata', '-1', '-c:a', 'libmp3lame', '-q:a', '3', path]; }

async function mixAudio(voice: string, sound: string, out: string) {
 await ffmpeg('-i', voice, '-i', sound, '-filter_complex',
  '[0:a]aformat=channel_layouts=stereo[v];[v][1:a]amix=duration=first:normalize=0,alimiter=limit=0.95:level=0:latency=1',
  ...mp3(out));
}

async function getTimeline(options: MediaOptions): Promise<Timeline | undefined> {
 try {
  return await readJson(join(options.ambience, 'render', 'timeline.json'));
 } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
 }
}

export async function prepareBook(options: MediaOptions, directory: string, book: Book): Promise<Clip[]> {
 const timeline = await getTimeline(options);
 if (timeline) {
  const edition = book.editions[timeline.language];
  const text = edition?.passages.map(({id, text}) => ({id, text}));
  if (!edition || timeline.bookId !== book.id || timeline.bookVersion !== book.version ||
      timeline.bookTextSha256 !== hash(text) || timeline.narration.id !== 'default' ||
      timeline.narration.durationMs !== edition.duration ||
      timeline.narration.sha256 !== hash(await readFile(join(directory, edition.audio)))) {
   throw new Error('The rendered ambience must match this book’s primary narration.');
  }
 }
 return staged(options, async (dir, prefix) => {
  for (const scene of book.scenes) {
   await ffmpeg('-threads', '1', '-i', join(directory, scene.background), '-vf', 'scale=1000:-2',
    '-threads', '1', '-quality', '82', join(dir, scene.id + '.webp'));
  }
  const clips: Clip[] = [];
  for (const [lang, edition] of Object.entries(book.editions)) {
   for (const [index, passage] of edition.passages.entries()) {
    const scene = book.scenes.find(item => item.id === passage.sceneId)!;
    const id = lang + '-' + passage.id;
    const start = index === 0 ? 0 : passage.words[0].start;
    const end = edition.passages[index + 1]?.words[0].start ?? edition.duration;
    const durationMs = end - start;
    const narration = id + '-voice.mp3';
    const cues = timeline?.language === lang ? timeline.cues.filter(cue => cue.passageId === passage.id).map(cue => ({
     id: cue.id, kind: cue.kind, sound: cue.sound, startMs: cue.startMs - start, endMs: cue.endMs - start,
     gainDb: cue.gainDb, fadeInMs: cue.fadeInMs, fadeOutMs: cue.fadeOutMs,
    })) : [];
    await ffmpeg('-ss', seconds(start), '-i', join(directory, edition.audio), '-t', seconds(durationMs), ...mp3(join(dir, narration)));
    const clip: Clip = {id, lang, label: scene.title, text: passage.text, voice: edition.narrator ?? 'Existing narration', durationMs, cues,
     image: prefix + '/' + scene.id + '.webp', narration: prefix + '/' + narration};
    if (timeline && cues.length) {
     const sound = id + '-sound.mp3';
     const mix = id + '-mix.mp3';
     await ffmpeg('-ss', seconds(start), '-i', join(options.ambience, 'render', 'ambience.wav'),
      '-t', seconds(durationMs), ...mp3(join(dir, sound)));
     await mixAudio(join(dir, narration), join(dir, sound), join(dir, mix));
     Object.assign(clip, {sound: prefix + '/' + sound, mix: prefix + '/' + mix});
    }
    clips.push(clip);
   }
  }
  return clips;
 });
}

export async function remaster(options: MediaOptions, clip: Clip, cues: Cue[], rate: number, gain: number): Promise<Clip> {
 if (!clip.narration || !clip.durationMs) throw new Error('Prepare a narration take first.');
 const media = join(options.root, 'media');
 const durationMs = Math.round(clip.durationMs / rate);
 const voiceChanges = rate !== 1 || gain !== 0;
 const nextCues = cues.map(cue => ({
  ...cue, startMs: Math.round(cue.startMs / rate), endMs: Math.round(cue.endMs / rate),
  fadeInMs: Math.round(cue.fadeInMs / rate), fadeOutMs: Math.round(cue.fadeOutMs / rate),
 }));
 return staged(options, async (dir, prefix) => {
  const voice = voiceChanges ? join(dir, 'voice.mp3') : join(media, clip.narration!);
  if (voiceChanges) {
   await ffmpeg('-i', join(media, clip.narration!), '-af',
    `atempo=${rate},volume=${gain}dB,apad,atrim=duration=${seconds(durationMs)},alimiter=limit=0.95:level=0:latency=1`,
    ...mp3(voice));
  }
  const next: Clip = {...clip, durationMs, cues: nextCues,
   narration: voiceChanges ? prefix + '/voice.mp3' : clip.narration, sound: undefined, mix: undefined};
  if (nextCues.length) {
   const timeline = await getTimeline(options);
   const sounds = timeline?.sounds ?? {};
   const wav = join(dir, 'sound.wav');
   await renderAmbience(nextCues.map(cue => {
    const asset = sounds[cue.sound]?.asset.path;
    if (!asset) throw new Error('The source sound for ' + cue.id + ' is missing.');
    return {...cue, assetPath: resolve(options.ambience, asset)};
   }), durationMs, wav);
   await ffmpeg('-i', wav, ...mp3(join(dir, 'sound.mp3')));
   await mixAudio(voice, wav, join(dir, 'mix.mp3'));
   await rm(wav);
   Object.assign(next, {sound: prefix + '/sound.mp3', mix: prefix + '/mix.mp3'});
  }
  return next;
 });
}

export const generatedVoice = () => 'Codex speech · ' + (process.env.NARRATION_VOICE || 'cedar');

export async function recordClip(options: MediaOptions, clip: Clip, direction: string): Promise<Clip> {
 if (clip.voice && clip.voice !== generatedVoice()) throw new Error('A fresh take must use the narrator under review.');
 if (!process.env.NARRATION_API_KEY) throw new Error('New narration takes need NARRATION_API_KEY in generation/.env.');
 if (clip.cues.length) throw new Error('This scene has word-timed sound. A fresh take needs a new alignment before the sound mix can be rendered.');
 if (clip.text.length > 2800) throw new Error('Split this section into shorter passages before generating speech.');
 return staged(options, async (dir, prefix) => {
  const wav = join(dir, 'voice.wav');
  const recording = await narrate(clip.text, clip.lang, wav, undefined, direction);
  await ffmpeg('-i', wav, ...mp3(join(dir, 'voice.mp3')));
  await rm(wav);
  return {...clip, narration: prefix + '/voice.mp3', durationMs: recording.duration, sound: undefined, mix: undefined,
   voice: generatedVoice()};
 });
}
