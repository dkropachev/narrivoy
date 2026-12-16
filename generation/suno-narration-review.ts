import {z} from 'zod';
import {atomicJson, readJson} from '../shared/io.js';
import type {SunoCall} from './suno.js';

const detectionInstructions = 'For each effect use "none" only when absent, "audible" when present, or "uncertain" when you cannot tell.';

const screeningQuestion = [
 'Listen to the entire audiobook recording, especially the pauses and the end.',
 'Check for audible delayed repeats of the narrator (echo), room or effect tails on their words (reverb), and a second layered copy of the voice (doubling or chorus).',
 'Check separately for any music or tonal sound underneath the voice, including faint instrumental beds, musical pads, drones, and chimes. Count tonal sound effects as backgroundMusic.',
 'Mark a defect audible even if the words are intelligible or the effect is brief. Natural breaths and intentional spoken repetition are not echo.',
 detectionInstructions,
 'Return only JSON with keys echo, reverb, doubledVoice, and backgroundMusic.',
].join(' ');

const targetedQuestion = [
 'Listen again for the quietest audible sounds in the narration. Focus on spaces between words, sentence ends, the opening before speech, and the tail after the last word.',
 'First describe the acoustic evidence briefly in a JSON note field. Does a faint chime, sustained pitch, instrument, pad, or music continue under the narrator or across pauses? Count any such sound as backgroundMusic, even if it is subtle or may be a sound effect.',
 'Separately detect a delayed copy of the voice (echo), reflections or tails (reverb), or a simultaneous layered voice (doubledVoice). A dry voice should stop cleanly. Flag even a single audible occurrence.',
 detectionInstructions,
 'Return only JSON with keys note, echo, reverb, doubledVoice, and backgroundMusic.',
].join(' ');

const detection = z.enum(['none', 'audible', 'uncertain']);
const verdict = z.object({echo: detection, reverb: detection, doubledVoice: detection, backgroundMusic: detection});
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
 version: z.number().optional(),
 findings: z.array(z.string()).optional(),
 answer: z.string().optional(),
});

function reviewFindings(answer: string | undefined) {
 if (!answer) return ['Suno supplied no voice-effects verdict.'];
 const json = answer.match(/```(?:json)?\s*([\s\S]*?)```/iu)?.[1] ?? answer;
 let parsed: unknown;
 try { parsed = JSON.parse(json); }
 catch { return ['Suno returned an unreadable voice-effects verdict.']; }
 const result = verdict.safeParse(parsed);
 if (!result.success) return ['Suno returned an incomplete voice-effects verdict.'];
 const effects = {echo: 'echo', reverb: 'reverb', doubledVoice: 'vocal doubling', backgroundMusic: 'background music'} as const;
 return (Object.keys(effects) as (keyof typeof effects)[]).flatMap(effect => {
  if (result.data[effect] === 'none') return [];
  return [result.data[effect] === 'audible'
   ? `Audible ${effects[effect]} in narration.`
   : `Could not rule out ${effects[effect]} in narration.`];
 });
}

const reviewVersion = 3;

async function reviewPass(call: SunoCall, clipId: string, path: string, question: string) {
 let saved: z.infer<typeof receipt> | undefined;
 try { saved = receipt.parse(await readJson(path)); }
 catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
 if (saved && saved.clipId !== clipId) throw Error('The Suno audio review belongs to a different clip.');
 if (saved?.version !== reviewVersion) saved = undefined;
 if (saved?.findings) return {listenId: saved.listenId, findings: saved.findings};

 let observation: z.infer<typeof listen> | undefined;
 // Suno only retains listening requests for one day.
 if (!saved || Date.now() - saved.startedAt >= 24 * 60 * 60 * 1000) {
  observation = listen.parse(await call('audio-listen', {id: clipId, question}));
  if (observation.audio_id !== clipId) throw Error('Suno listened to a different clip.');
  saved = {clipId, listenId: observation.id, startedAt: Date.now(), version: reviewVersion};
  await atomicJson(path, saved);
 }
 for (let poll = 0; poll < 3 && (!observation || observation.status === 'processing'); poll++) {
  observation = listen.parse(await call('audio-listen-wait', {id: saved.listenId}));
  if (observation.id !== saved.listenId || observation.audio_id !== clipId) throw Error('Suno returned a different audio review.');
 }
 if (observation?.status === 'error') {
  await atomicJson(path, {...saved, startedAt: 0});
  throw Error(`Suno voice-effects review failed for ${clipId}: ${observation.error ?? 'no reason given'}. Resume to retry.`);
 }
 if (observation?.status !== 'complete') throw Error(`Suno voice-effects review is pending for ${clipId}. Resume to continue the same check.`);
 const findings = reviewFindings(observation.answer);
 await atomicJson(path, {...saved, answer: observation.answer, findings});
 return {listenId: saved.listenId, findings};
}

/** Require both listening passes to clear every effect before accepting a take for further verification. */
export async function reviewSunoNarrationAudio(call: SunoCall, clipId: string, path: string) {
 const first = await reviewPass(call, clipId, path, screeningQuestion);
 if (first.findings.length) return first.findings;
 const second = await reviewPass(call, clipId, `${path}.quiet`, targetedQuestion);
 if (first.listenId === second.listenId) return ['Suno did not supply a separate quiet-background review.'];
 return second.findings;
}
