// A synthetic format 1 package for CI and Android instrumentation.
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {wav} from '../generation/narration.js';
import {pack} from '../generation/pack.js';
import {hash} from '../shared/io.js';
import {languages, tokenize} from '../shared/book.js';
import {fixture} from './fixture.js';

const book = fixture();
book.id = 'narrivoy-fixture';
book.author = 'Narrivoy';
const title = {es: 'El primer tren', en: 'The First Train', ru: 'Первый поезд'};
const passages = {
 es: 'Ana se sienta junto a la ventana cuando el primer tren sale de la estación.',
 en: 'Ana sits beside the window when the first train leaves the station in the morning.',
 ru: 'Анна садится у окна, когда первый утренний поезд медленно отходит от станции.',
};
const voices = [
 ['clear-guide', 'Clear guide'],
 ['gentle-companion', 'Gentle companion'],
 ['grounded-storyteller', 'Grounded storyteller'],
 ['keen-observer', 'Keen observer'],
 ['lively-storyteller', 'Lively storyteller'],
 ['steady-guide', 'Steady guide'],
 ['vivid-storyteller', 'Vivid storyteller'],
 ['warm-companion', 'Warm companion'],
];
const root = await mkdtemp(join(tmpdir(), 'narrivoy-fixture-'));
const write = async (path: string, data: Buffer | string) => {
 const location = join(root, path);
 await mkdir(dirname(location), {recursive: true});
 await writeFile(location, data);
};
const writeJson = (path: string, value: unknown) => write(path, JSON.stringify(value));

async function recording(path: string, duration: number, frequency: number, transcript: string) {
 const sampleRate = 8000;
 const samples = Buffer.alloc(duration * sampleRate * 2 / 1000);
 for (let offset = 0; offset < samples.length; offset += 2) {
  samples.writeInt16LE(Math.round(300 * Math.sin(Math.PI * frequency * offset / sampleRate)), offset);
 }
 const audio = wav(samples, sampleRate, 1);
 await write(path, audio);
 return {transcript, audioSha256: hash(audio)};
}

type RecordingProof = Awaited<ReturnType<typeof recording>>;

try {
 const image = await readFile(new URL('../generation/admin/narrivoy-icon-192.png', import.meta.url));
 const assets = new Set([book.cover, ...book.scenes.flatMap(scene => [scene.background, ...scene.layers.map(layer => layer.asset)])]);
 for (const asset of assets) await write(asset, image);
 const evidence: Record<string, RecordingProof & {narrations: Record<string, RecordingProof>}> = {};
 for (const lang of languages) {
  const edition = book.editions[lang];
  edition.title = title[lang];
  edition.narratorId = voices[0][0];
  edition.narrator = voices[0][1];
  edition.duration = 36000;
  for (const [index, passage] of edition.passages.entries()) {
   passage.text = passages[lang];
   passage.words = tokenize(passage.text).map((text, word) => {
    const start = index * 6000 + word * 300;
    return {id: `${lang}-${passage.id}-${word}`, text, start, end: start + 250, meanings: title};
   });
  }
  const transcript = edition.passages.map(passage => passage.text).join(' ');
  const primary = await recording(edition.audio, edition.duration, 220, transcript);
  const alternatives: Record<string, RecordingProof> = {};
  edition.narrations = [];
  for (const [index, [id, name]] of voices.slice(1).entries()) {
   const audio = `audio/${lang}-${id}.wav`;
   const delay = (index + 1) * 40;
   const duration = edition.duration + delay;
   const words = edition.passages.flatMap(passage =>
    passage.words.map(word => ({id: word.id, start: word.start + delay, end: word.end + delay})));
   edition.narrations.push({id, title: name, audio, duration, alignment: 'mfa', transcriptVerified: true, words});
   alternatives[id] = await recording(audio, duration, 250 + index * 30, transcript);
  }
  evidence[lang] = {...primary, narrations: alternatives};
 }
 await writeJson('book.json', book);
 await writeJson('source.json', {
  id: book.id, version: book.version, title: title.es, author: book.author, language: 'es',
  passages: book.editions.es.passages.map(passage => ({id: passage.id, text: passage.text})),
 });
 await writeJson('narration.json', {editions: evidence});
 const output = resolve(process.argv[2] ?? 'artifacts/narrivoy-fixture-v1.bookpack');
 const result = await pack(root, output);
 console.log(`Built ${output} (${result.size} bytes)`);
} finally {
 await rm(root, {recursive: true, force: true});
}
