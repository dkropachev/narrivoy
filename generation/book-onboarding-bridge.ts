import {execFile} from 'node:child_process';
import {createReadStream, createWriteStream} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, rename, rm, writeFile} from 'node:fs/promises';
import {dirname, join, relative, resolve} from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {z} from 'zod';
import {atomicJson, hash, readJson} from '../shared/io.js';
import {renderAmbience, type RenderCue} from './ambience-audio.js';
import {recordSubscriptionPassageWithRetry} from './onboarding-speech.js';
import {generateSunoPassage, promptNarrationRequest, reviewSunoPassageTake} from './reference-narration.js';
import {SunoToolError, withSuno, type SunoCall} from './suno.js';
import {sunoReviewPolicy} from './suno-narration-review.js';

type PassageRequest = {
 title: string;
 language: string;
 persona: string;
 narrationProvider?: 'codex' | 'suno';
 deliveryNotes?: string;
 passage: string;
 script: string;
 approvedDownloads: string[];
 submissionScope: string;
 asrPython: string;
 asrModel: string;
 spokenContext?: {script:string; audio:string; sha256:string; startMs:number} | null;
};

const downloadResult = z.object({
 status: z.enum(['ok', 'processing', 'requires_credit']),
 url: z.string().optional(),
});
const exec = promisify(execFile);
const uuid = z.uuid();
const root = dirname(import.meta.dirname);
const controller = new AbortController();
const signal = controller.signal;
async function sha256(path: string): Promise<string | undefined> {
 const hash = createHash('sha256');
 try {
  for await (const part of createReadStream(path)) hash.update(part);
  return hash.digest('hex');
 } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
 }
}

async function* audioChunks(content: NonNullable<Response['body']>) {
 const reader = content.getReader();
 let size = 0;
 try {
  for (;;) {
   const item = await reader.read();
   if (item.done) return;
   size += item.value.length;
   if (size > 64 * 1024 * 1024) throw Error('Suno audio exceeded the local download limit.');
   yield item.value;
  }
 } finally {
  await reader.cancel();
  reader.releaseLock();
 }
}

const pendingMessage = 'Suno requires explicit approval to spend a download credit.';

async function optional(path: string): Promise<unknown> {
 try { return await readJson(path); }
 catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

function rateLimited(error: unknown): error is SunoToolError {
 return error instanceof SunoToolError && error.reason === 'rate_limited';
}

async function probeDownload(call: SunoCall, id: string) {
 for (let attempt = 0;; attempt++) {
  try {
   return downloadResult.parse(await call('audio-download', {id, format: 'mp3'}));
  } catch (error) {
   if (!rateLimited(error) || attempt === 3) throw error;
   const wait = Math.min(30_000, Math.max(1500 * 2 ** attempt, (error.retryAfterSeconds ?? 1) * 1000));
   await delay(wait, undefined, {signal});
  }
 }
}

export async function downloadSunoTake(call: SunoCall, id: string, out: string, allow: boolean) {
 const receipt = join(dirname(out), 'download.json');
 const retained = await optional(receipt) as {sha256?: string} | undefined;
 if (retained?.sha256 && retained.sha256 === await sha256(out)) return 'downloaded' as const;
 const confirmation = join(dirname(out), 'confirm.json');
 const confirmed = await optional(confirmation);
 let result = await probeDownload(call, id);
 let probes = 0;
 let attempted = false;
 let refusals = 0;
 while (result.status !== 'ok') {
  signal.throwIfAborted();
  if (result.status === 'requires_credit') {
   if (!allow || confirmed || attempted) return 'requires_credit' as const;
   // The unconfirmed quote and its confirmation share Suno's download throttle.
   await delay(1250 + Math.floor(Math.random() * 500), undefined, {signal});
   await atomicJson(confirmation, {id, status: 'attempted', at: new Date().toISOString()});
   attempted = true;
   try {
    result = downloadResult.parse(await call('audio-download', {id, format: 'mp3', confirm: true}));
   } catch (error) {
    // An explicit provider refusal differs from a lost confirmation response.
    if (!rateLimited(error)) throw error;
    await rm(confirmation);
    if (++refusals > 2) throw error;
    await delay(1250 + Math.max(1000, (error.retryAfterSeconds ?? 1) * 1000), undefined, {signal});
    result = await probeDownload(call, id);
    attempted = false;
   }
  } else {
   if (probes++ >= 5) throw Error(`Suno download is still processing for ${id}.`);
   await delay(1200, undefined, {signal});
   result = await probeDownload(call, id);
  }
 }
 if (!result.url) throw Error(`Suno returned no download URL for ${id}.`);
 const url = new URL(result.url);
 if (url.protocol !== 'https:' || url.username || url.password) throw Error('Suno returned an invalid download URL.');
 const response = await fetch(url, {signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)])});
 if (!response.ok || !response.body) throw Error(`Could not fetch Suno take ${id} (HTTP ${response.status}).`);
 const directory = await mkdtemp(join(dirname(out), '.download-'));
 try {
  const temporary = join(directory, 'take.mp3');
  await pipeline(Readable.from(audioChunks(response.body)), createWriteStream(temporary, {flags: 'wx', mode: 0o600}), {signal});
  await rename(temporary, out);
  await atomicJson(receipt, {id, sha256: await sha256(out)});
 } finally {
  await rm(directory, {recursive: true, force: true});
 }
 return 'downloaded' as const;
}

type Verification = {
 accepted: boolean; findings: string[]; durationMs?: number; timings?: unknown[];
 inputSha256?: string; audioSha256?: string; verifierSha256?: string; fallbackModel?: string;
 contextSha256?: string; echoChecked?: boolean;
};

async function verifyTake(input: PassageRequest, file: string, original: string, wav: string, report: string,
 verifyPath: string, verifierSha256: string, rejectEcho = false) {
 const previous = await optional(report) as Verification | undefined;
 const inputSha256 = await sha256(original);
 const fallbackModel = process.env.BOOK_ONBOARD_ASR_FALLBACK_MODEL || undefined;
 const contextSha256 = input.spokenContext ? hash(input.spokenContext) : undefined;
 if (inputSha256 && previous?.inputSha256 === inputSha256 && previous.verifierSha256 === verifierSha256 &&
     previous.fallbackModel === fallbackModel && previous.contextSha256 === contextSha256 &&
     (!rejectEcho || previous.echoChecked === true) &&
     (!previous.accepted || previous.audioSha256 && previous.audioSha256 === await sha256(wav))) return previous;
 await exec(input.asrPython, [verifyPath, file, original, wav, report, ...(rejectEcho ? ['--reject-echo'] : [])],
  {signal, maxBuffer: 1024 * 1024});
 const result = await readJson(report) as Verification;
 result.inputSha256 = inputSha256;
 result.verifierSha256 = verifierSha256;
 result.fallbackModel = fallbackModel;
 result.contextSha256 = contextSha256;
 if (rejectEcho) result.echoChecked = true;
 if (result.accepted) result.audioSha256 = await sha256(wav);
 await atomicJson(report, result);
 return result;
}

export function subscriptionFragments(script: string, language: string) {
 const maximum = 200;
 const minimum = 70;
 const sentenceEnds = [...new Intl.Segmenter(language, {granularity: 'sentence'}).segment(script)]
  .map(({index, segment}) => index + segment.length);
 const clauseEnds = [...script.matchAll(/;\s+/gu)].map(match => match.index + match[0].length);
 const boundaries = [...sentenceEnds, ...clauseEnds].sort((a, b) => a - b);
 const fragments: string[] = [];
 let start = 0;
 while (script.length - start > maximum) {
  const limit = Math.min(start + maximum, script.length - minimum);
  const preferred = boundaries.filter(end => end >= start + minimum && end <= limit).at(-1);
  const wordEnd = [...script.slice(start, limit + 1).matchAll(/\s+/gu)].at(-1)?.index;
  const end = preferred ?? (wordEnd === undefined ? start : start + wordEnd);
  if (end < start + minimum) break;
  fragments.push(script.slice(start, end).trim());
  start = end;
 }
 fragments.push(script.slice(start).trim());
 return fragments;
}

class FragmentRejectedError extends Error {}

async function recordVerifiedFragment(input: PassageRequest, directory: string,
 verifyPath: string, verifierSha256: string) {
 await mkdir(directory, {recursive: true, mode: 0o700});
 const request = join(directory, 'script.json');
 await atomicJson(request, input);
 const notes = `${input.deliveryNotes ?? ''} Read this part as a continuous audiobook passage. Begin with the first printed word and stop after the last. Use no acknowledgments or commentary.`;
 let fresh = 0;
 let findings: string[] = [];
 for (let number = 1; fresh < 3; number++) {
  signal.throwIfAborted();
  const original = join(directory, `capture-${number}.wav`);
  if (!await sha256(original)) {
   const temporary = join(directory, 'recording.wav');
   await recordSubscriptionPassageWithRetry(input.script, input.language, temporary, notes, signal);
   await rename(temporary, original);
   fresh++;
  }
  const audio = join(directory, `verified-${number}.wav`);
  const report = join(directory, `verification-${number}.json`);
  const checked = await verifyTake(input, request, original, audio, report, verifyPath, verifierSha256);
  if (checked.accepted) return audio;
  findings = checked.findings;
 }
 throw new FragmentRejectedError(`Codex did not produce a verified passage fragment in three new attempts. ${findings.join(' ')}`);
}

async function recordFragmentedSubscriptionPassage(input: PassageRequest, fragments: string[],
 directory: string, output: string, verifyPath: string, verifierSha256: string) {
 const received: string[] = [];
 for (const [i, script] of fragments.entries()) {
  const folder = join(directory, `fragment-${i + 1}-${hash({script, language: input.language})}`);
  received.push(await recordVerifiedFragment({...input, script, spokenContext: i === 0 ? input.spokenContext : undefined},
   folder, verifyPath, verifierSha256));
 }
 const list = join(directory, 'fragments.txt');
 const assembled = join(directory, 'assembled.wav');
 await writeFile(list, received.map(file => `file '${relative(directory, file)}'\n`).join(''), {mode: 0o600});
 await exec('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-y', '-f', 'concat', '-i', list,
  '-map', '0:a:0', '-c:a', 'pcm_s16le', assembled], {signal});
 await rename(assembled, output);
}

async function narrateCodex(input: PassageRequest, file: string, verifyPath: string, verifierSha256: string) {
 const directory = dirname(file);
 const fragments = subscriptionFragments(input.script, input.language);
 const findings: string[] = [];
 let freshTakes = 0;
 let fragmentDirectory: string | undefined;
 for (let attempt = 1; freshTakes < 3; attempt++) {
  signal.throwIfAborted();
  const take = join(directory, `codex-${attempt}`);
  await mkdir(take, {recursive: true, mode: 0o700});
  const identity = join(take, 'id.json');
  const retained = await optional(identity);
  const clipId = retained ? uuid.parse(retained) : randomUUID();
  if (!retained) await atomicJson(identity, clipId);
  const useFragments = attempt >= 4 && attempt % 2 === 0 && fragments.length > 1;
  if (useFragments) fragmentDirectory ??= take;
  const rejectedFragment = join(take, 'fragment-rejection.json');
  const rejection = await optional(rejectedFragment);
  if (rejection !== undefined) {
   findings.push(`${clipId}: ${z.string().parse(rejection)}`);
   continue;
  }
  const original = join(take, 'take.wav');
  if (!await sha256(original)) {
   const capture = join(take, 'capture.wav');
   freshTakes++;
   try {
    if (useFragments && fragmentDirectory) {
     await recordFragmentedSubscriptionPassage(input, fragments, fragmentDirectory, capture, verifyPath, verifierSha256);
    } else {
     await recordSubscriptionPassageWithRetry(input.script, input.language, capture, input.deliveryNotes ?? '', signal);
    }
   } catch (error) {
    if (!(error instanceof FragmentRejectedError)) throw error;
    await atomicJson(rejectedFragment, error.message);
    findings.push(`${clipId}: ${error.message}`);
    await atomicJson(join(directory, 'journal.json'), {findings: findings.slice(-12)});
    continue;
   }
   await rename(capture, original);
  }
  // A completed assembly gets a full-script review. Start a fresh set of
  // recordings if that review rejects it so we don't replay the same audio.
  if (useFragments) fragmentDirectory = undefined;
  const wav = join(take, 'passage.wav');
  const review = join(take, 'verification.json');
  const checked = await verifyTake(input, file, original, wav, review, verifyPath, verifierSha256);
  if (!checked.accepted) findings.push(...checked.findings.map(note => `${clipId}: ${note}`));
  await atomicJson(join(directory, 'journal.json'), {findings: findings.slice(-12)});
  if (checked.accepted) return atomicJson(join(directory, 'accepted.json'), {
   clipId, audio: wav, review, original, durationMs: checked.durationMs, timings: checked.timings,
  });
 }
 throw Error('Codex did not produce a verified full-script take in three new attempts.');
}

async function narrate(file: string) {
 const input = await readJson(file) as PassageRequest;
 const approvals = input.approvedDownloads ?? [];
 await exec(input.asrPython, ['-c', 'import faster_whisper, num2words'], {signal});
 await exec('ffmpeg', ['-version'], {signal});
 await exec('ffprobe', ['-version'], {signal});
 const verifyPath = join(import.meta.dirname, 'book-onboarding', 'verify.py');
 const verifierSha256 = await sha256(verifyPath);
 if (!verifierSha256) throw Error('The local Faster Whisper verifier is missing.');
 if (input.narrationProvider === 'codex') return narrateCodex(input, file, verifyPath, verifierSha256);
 const directory = dirname(file);
 const base = promptNarrationRequest(input.language, input.persona, input.script, input.title,
  Math.max(40, Math.min(180, Math.ceil(input.script.length / 8) + 8)), input.deliveryNotes);
 const journal = join(directory, 'journal.json');
 const earlier = await optional(journal) as {providerIds?: string[]; findings?: string[]; pending?: string[]; sunoReviewPolicy?: string} | undefined;
 const ids = new Set(earlier?.providerIds);
 const rejected = new Set(earlier?.findings);
 const pending = new Set(earlier?.sunoReviewPolicy === sunoReviewPolicy ? earlier.pending : undefined);
 const submission = z.object({clip_ids: z.array(uuid)});
 const save = () => atomicJson(journal, {providerIds: [...ids], findings: [...rejected], pending: [...pending], sunoReviewPolicy});
 try {
  await withSuno(root, signal, async call => {
   const usage = z.object({allowed_models: z.array(z.string())}).parse(await call('account-usage', {}));
   if (!usage.allowed_models.includes(base.model)) throw Error(`Suno ${base.model} is unavailable on this account.`);
   const attempts = [1, 2];
   if (approvals.some(id => pending.has(id))) {
    const later = await optional(join(directory, 'prompt-batch-2', 'submission.json'));
    // Try the approved batch first even if an earlier take is ready on resume.
    if (later && submission.parse(later).clip_ids.some(id => approvals.includes(id))) attempts.reverse();
   }
   for (const attempt of attempts) {
    const output = join(directory, `prompt-batch-${attempt}`);
    const key = hash({scope: input.submissionScope, language: input.language, persona: input.persona, passage: input.passage, attempt, request: base});
    let clips: Awaited<ReturnType<typeof generateSunoPassage>>;
    try {
     clips = await generateSunoPassage({
      output, passage: input.passage, targetLanguage: input.language,
      persona: input.persona, request: {...base, idempotency_key: `narrivoy-onboard-${key}`},
     }, call);
    } finally {
     const recorded = await optional(join(output, 'submission.json'));
     if (recorded) {
      for (const id of submission.parse(recorded).clip_ids) ids.add(id);
     }
     await save();
    }

    // An explicitly approved take gets priority. Other takes can still be
    // checked without spending a download credit.
    const ordered = [...clips].sort((a, b) => Number(approvals.includes(b.id)) - Number(approvals.includes(a.id)));
    for (const clip of ordered) {
     const take = join(output, clip.id);
     await mkdir(take, {recursive: true, mode: 0o700});
     const {findings, notes} = await reviewSunoPassageTake(call, clip.id, output, join(take, 'voice-review.json'), signal);
     const prefix = `${clip.id}: `;
     for (const finding of rejected) if (finding.startsWith(prefix)) rejected.delete(finding);
     if (findings.length) {
      pending.delete(clip.id);
      for (const finding of findings) rejected.add(prefix + finding);
      for (const note of notes) rejected.add(`${prefix}Style note. ${note}`);
      await save();
      continue;
     }
     const original = join(take, 'take.mp3');
     const wav = join(take, 'passage.wav');
     const verifier = join(take, 'verification.json');
     const status = await downloadSunoTake(call, clip.id, original, approvals.includes(clip.id));
     if (status === 'requires_credit') {
      pending.add(clip.id);
      await save();
      continue;
     }
     pending.delete(clip.id);
     await save();
     const checked = await verifyTake(input, file, original, wav, verifier, verifyPath, verifierSha256, true);
     if (checked.accepted) {
      pending.clear();
      await save();
      return atomicJson(join(directory, 'accepted.json'), {
       clipId: clip.id, url: clip.song_url, audio: wav, review: verifier, original,
       durationMs: checked.durationMs, timings: checked.timings,
      });
     }
     for (const note of checked.findings) rejected.add(`${clip.id}: ${note}`);
     await save();
    }
    if (clips.some(clip => pending.has(clip.id))) throw Error(pendingMessage);
   }
   throw Error('No Suno take passed the style, listening, and full-script checks in two batches.');
  });
 } finally {
  await save();
 }
}

async function render(file: string) {
 const input = await readJson(file) as {cues: RenderCue[]; output: string; durationMs: number; narration?: string};
 process.env.TMPDIR = dirname(file);
 const directory = await mkdtemp(join(dirname(input.output), '.mix-'));
 try {
  const staged = join(directory, 'track.wav');
  await renderAmbience(input.cues, input.durationMs, staged, signal, input.narration);
  await rename(staged, input.output);
 } finally {
  await rm(directory, {recursive: true, force: true});
 }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
 for (const event of ['SIGINT', 'SIGTERM'] as const) {
  process.once(event, () => controller.abort(Error('Worker interrupted.')));
 }
 try {
  const [action, file] = process.argv.slice(2);
  if (!file || (action !== 'narrate' && action !== 'render')) throw Error('Expected narrate or render and a request file.');
  if (action === 'narrate') await narrate(file);
  else await render(file);
 } catch (error) {
  console.error((error as Error).message);
  // Exit 75 tells the Go caller to suspend new narration until the quota resets.
  process.exitCode = error instanceof SunoToolError && error.reason === 'quota_exceeded'
   && (error.tool === 'audio-listen' || error.tool === 'audio-listen-wait') ? 75 : 1;
 }
}
