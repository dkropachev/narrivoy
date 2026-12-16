import {readFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {atomicJson, readJson} from '../shared/io.js';
import {SunoToolError,SunoToolResponseError,type SunoCall} from './suno.js';

export const sunoReviewPolicy = readFileSync(new URL('./book-onboarding/suno-review-policy.txt', import.meta.url), 'utf8').trim();

const detectionInstructions = 'Use "none" only when the issue is absent, "audible" when present, or "uncertain" when you cannot tell.';
const backgroundCheck = 'Listen under the voice and between phrases. Check for music and tonal beds separately from other background sound or sound effects, including chimes, clicks, footsteps, or room ambience. Natural breaths are fine.';
const pauseCheck = 'Assess the flow across the entire take. Flag drawn-out gaps that split a phrase, repeated long breaks at sentence boundaries, or leading or trailing silence that interrupts the reading. Brief breaths and natural sentence breaks are fine.';
const detection = z.enum(['none', 'audible', 'uncertain']);
const verdict = z.object({
 echo: detection, reverb: detection, doubledVoice: detection, backgroundMusic: detection,
 soundEffects: detection, distractingPauses: detection,
});
const verdictKeys = Object.keys(verdict.shape).join(', ');

const screeningQuestion = [
 'Listen to the entire audiobook recording, especially the pauses and the end.',
 'Check for audible delayed repeats of the narrator (echo), room or effect tails on their words (reverb), and a second layered copy of the voice (doubling or chorus).',
 backgroundCheck,
 pauseCheck,
 'Mark a defect audible even if the words are intelligible or the effect is brief. Natural breaths and intentional spoken repetition are not echo.',
 detectionInstructions,
 `Return only JSON with keys ${verdictKeys}.`,
].join(' ');

const targetedQuestion = [
 'Listen again for the quietest audible sounds in the narration. Focus on spaces between words, sentence ends, the opening before speech, and the tail after the last word.',
 backgroundCheck,
 'Check for a faint chime, sustained pitch, or other effect during a pause or while the speaker is talking. Separately detect a delayed copy of the voice (echo), reflections or tails (reverb), or a simultaneous layered voice (doubledVoice).',
 pauseCheck,
 'In the note field, describe the evidence for the pacing judgment and any background sound. If you hear an awkward gap, give the adjacent words or an approximate time when you can locate it.',
 detectionInstructions,
 `Return only JSON with keys note, ${verdictKeys}.`,
].join(' ');

const listen = z.object({
 id: z.string().min(1),
 audio_id: z.uuid(),
 status: z.enum(['processing', 'complete', 'error']),
 answer: z.string().optional(),
 error: z.string().optional(),
});
const receipt = z.object({
 clipId: z.uuid(),
 listenId: z.string().min(1),
 startedAt: z.number(),
 failures: z.number().int().nonnegative().optional(),
 policy: z.string().optional(),
 findings: z.array(z.string()).optional(),
 answer: z.string().optional(),
});

function reviewVerdict(answer: string | undefined): {findings: string[]} | {invalid: string} {
 if (!answer) return {invalid: 'Suno supplied no voice-effects verdict.'};
 const json = answer.match(/```(?:json)?\s*([\s\S]*?)```/iu)?.[1] ?? answer;
 let parsed: unknown;
 try { parsed = JSON.parse(json); }
 catch { return {invalid: 'Suno returned an unreadable voice-effects verdict.'}; }
 const result = verdict.safeParse(parsed);
 if (!result.success) return {invalid: 'Suno returned an incomplete voice-effects verdict.'};
 const effects = {echo: 'echo', reverb: 'reverb', doubledVoice: 'vocal doubling', backgroundMusic: 'background music',
  soundEffects: 'sound effects or background ambience'} as const;
 const findings = (Object.keys(effects) as (keyof typeof effects)[]).flatMap(effect => {
  if (result.data[effect] === 'none') return [];
  return [result.data[effect] === 'audible'
   ? `Audible ${effects[effect]} in narration.`
   : `Could not rule out ${effects[effect]} in narration.`];
 });
 if (result.data.distractingPauses === 'audible') findings.push('Distracting pauses in narration.');
 if (result.data.distractingPauses === 'uncertain') findings.push('Could not verify that narration pauses flow naturally.');
 return {findings};
}

async function startListening(call: SunoCall, id: string, question: string, signal?: AbortSignal) {
 for (let attempt = 0; ; attempt++) {
  try {
   return await call('audio-listen', {id, question});
  } catch (error) {
   if (!(error instanceof SunoToolError) || error.reason !== 'concurrency_limit_exceeded' || attempt >= 6) throw error;
   const waitMs = error.retryAfterSeconds === undefined
    ? Math.min(30_000, 1000 * 2 ** attempt)
    : error.retryAfterSeconds * 1000;
   await delay(waitMs, undefined, {signal});
  }
 }
}

class ClipReviewError extends Error {}

async function listenObservation(request: Promise<unknown>) {
 try { return listen.parse(await request); }
 catch (error) {
  if (error instanceof SunoToolResponseError || error instanceof z.ZodError || error instanceof SyntaxError) {
   throw new ClipReviewError('Suno supplied an invalid listening response.');
  }
  if (error instanceof SunoToolError && ['not_found', 'audio_not_found'].includes(error.reason ?? '')) {
   throw new ClipReviewError('Suno could not find the clip or its listening request.');
  }
  throw error;
 }
}

async function reviewPass(call: SunoCall, clipId: string, path: string, question: string, signal?: AbortSignal) {
 let saved: z.infer<typeof receipt> | undefined;
 try { saved = receipt.parse(await readJson(path)); }
 catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
 if (saved && saved.clipId !== clipId) throw Error('The Suno audio review belongs to a different clip.');
 if (saved?.policy !== sunoReviewPolicy) saved = undefined;
 if (saved?.findings) {
  if ('findings' in reviewVerdict(saved.answer)) return {listenId: saved.listenId, findings: saved.findings};
  saved = undefined;
 }

 for (;;) {
  let observation: z.infer<typeof listen> | undefined;
  // Suno only retains listening requests for one day.
  if (!saved || Date.now() - saved.startedAt >= 24 * 60 * 60 * 1000) {
   observation = await listenObservation(startListening(call, clipId, question, signal));
   if (observation.audio_id !== clipId) throw new ClipReviewError('Suno listened to a different clip.');
   saved = {clipId, listenId: observation.id, startedAt: Date.now(), policy: sunoReviewPolicy, failures: saved?.failures};
   await atomicJson(path, saved);
  }
  for (let poll = 0; poll < 3 && (!observation || observation.status === 'processing'); poll++) {
   try {
    observation = await listenObservation(call('audio-listen-wait', {id: saved.listenId}));
    if (observation.id !== saved.listenId || observation.audio_id !== clipId) throw new ClipReviewError('Suno returned a different audio review.');
   } catch (error) {
    if (error instanceof ClipReviewError) await atomicJson(path, {...saved, startedAt: 0});
    throw error;
   }
  }
  if (observation?.status === 'error') {
   const failures = (saved.failures ?? 0) + 1;
   if (failures < 2) {
    saved = {...saved, startedAt: 0, failures};
    await atomicJson(path, saved);
    continue;
   }
   const findings = [`Suno voice-effects review failed after retry: ${observation.error ?? 'no reason given'}.`];
   // A later invocation can try again after a provider-side outage.
   await atomicJson(path, {...saved, startedAt: 0, failures: 0});
   return {listenId: saved.listenId, findings};
  }
  if (observation?.status !== 'complete') throw Error(`Suno voice-effects review is pending for ${clipId}. Resume to continue the same check.`);
  const result = reviewVerdict(observation.answer);
  if ('invalid' in result) {
   // A bad verdict cannot clear the take. On resume, ask Suno to listen again.
   await atomicJson(path, {...saved, startedAt: 0, failures: 0});
   return {listenId: saved.listenId, findings: [result.invalid]};
  }
  const {findings} = result;
  await atomicJson(path, {...saved, answer: observation.answer, findings});
  return {listenId: saved.listenId, findings};
 }
}

/** Require both listening passes to clear pacing and background sound before offering a take. */
export async function reviewSunoNarrationAudio(call: SunoCall, clipId: string, path: string, signal?: AbortSignal) {
 try {
  const first = await reviewPass(call, clipId, path, screeningQuestion, signal);
  if (first.findings.length) return first.findings;
  const quiet = `${path}.quiet`;
  const second = await reviewPass(call, clipId, quiet, targetedQuestion, signal);
  if (first.listenId === second.listenId) {
   await rm(quiet, {force: true});
   return ['Suno did not supply a separate quiet-background review.'];
  }
  return second.findings;
 } catch (error) {
  if (error instanceof ClipReviewError) return [error.message];
  throw error;
 }
}
