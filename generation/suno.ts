import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {z} from 'zod';

export type SunoCall = (tool: 'account-usage' | 'audio-create' | 'audio-wait' | 'audio-download' | 'audio-retrieve' |
 'audio-listen' | 'audio-listen-wait', args: object) => Promise<unknown>;

export class SunoToolError extends Error {
 readonly reason?: string;
 readonly retryAfterSeconds?: number;

 constructor(readonly tool: string, message?: string) {
  super(`Suno ${tool}: ${message?.slice(0, 500) || 'request failed'}`);
  if (!message) return;
  let detail: unknown;
  try { detail = JSON.parse(message); } catch { return; }
  const parsed = z.object({reason: z.string().optional(), retry_after_seconds: z.number().positive().optional()}).safeParse(detail);
  if (parsed.success) {
   this.reason = parsed.data.reason;
   this.retryAfterSeconds = parsed.data.retry_after_seconds;
  }
 }
}

export class SunoToolResponseError extends Error {}

const response = z.object({
 id: z.number(),
 result: z.unknown().optional(),
 error: z.object({message: z.string()}).optional(),
});
const toolResult = z.object({
 isError: z.boolean().optional(),
 structuredContent: z.unknown().optional(),
 content: z.array(z.object({type: z.string(), text: z.string().optional()})).optional(),
});

/** Use the local Suno MCP sign-in. This connection never starts a model turn. */
export async function withSuno<T>(cwd: string, signal: AbortSignal, work: (call: SunoCall) => Promise<T>): Promise<T> {
 signal.throwIfAborted();
 const server = spawn('codex', ['app-server', '--listen', 'stdio://'], {cwd, stdio: 'pipe'});
 const closed = new Promise<void>(resolve => server.once('close', () => resolve()));
 server.stderr.resume();
 const lines = createInterface({input: server.stdout});
 let sequence = 0;
 let disconnected: Error | undefined;
 const pending = new Map<number, {resolve: (result: unknown) => void; reject: (error: Error) => void}>();
 function disconnect(error: Error) {
  disconnected ??= error;
  for (const waiting of pending.values()) waiting.reject(disconnected);
  pending.clear();
 }
 function abort() {
  disconnect(new Error('Suno request interrupted.'));
  server.kill();
 }
 signal.addEventListener('abort', abort, {once: true});
 server.once('error', error => disconnect(new Error('Could not start the local Codex CLI.', {cause: error})));
 server.once('exit', () => disconnect(new Error('Local Codex App Server disconnected.')));
 server.stdin.on('error', error => disconnect(new Error('Could not write to local Codex App Server.', {cause: error})));
 lines.on('line', line => {
  let data: unknown;
  try { data = JSON.parse(line); } catch { return; }
  const result = response.safeParse(data);
  if (!result.success) return;
  const {id, error, result: value} = result.data;
  const waiting = pending.get(id);
  pending.delete(id);
  if (error) waiting?.reject(new Error(error.message));
  else waiting?.resolve(value);
 });
 async function request(method: string, params: object, deadline: number) {
  if (disconnected) throw disconnected;
  const id = ++sequence;
  const timer = setTimeout(() => {
   pending.get(id)?.reject(new Error(`${method} timed out.`));
   pending.delete(id);
  }, deadline);
  try {
   return await new Promise<unknown>((resolve, reject) => {
    pending.set(id, {resolve, reject});
    server.stdin.write(JSON.stringify({id, method, params}) + '\n');
   });
  } finally {
   clearTimeout(timer);
  }
 }
 try {
  await request('initialize', {clientInfo: {name: 'narrivoy-suno', version: '1'}, capabilities: {experimentalApi: true}}, 180_000);
  server.stdin.write(JSON.stringify({method: 'initialized', params: {}}) + '\n');
  const thread = z.object({thread: z.object({id: z.string()})}).parse(await request(
   'thread/start', {cwd, ephemeral: true, approvalPolicy: 'never'}, 60_000,
  ));
  return await work(async (tool, args) => {
   const result = toolResult.parse(await request('mcpServer/tool/call', {
    threadId: thread.thread.id, server: 'suno', tool, arguments: args,
   }, tool === 'audio-wait' ? 300_000 : 90_000));
   const message = result.content?.find(item => item.type === 'text')?.text;
   if (result.isError) throw new SunoToolError(tool, message);
   if (result.structuredContent != null) return result.structuredContent;
   if (!message) throw new SunoToolResponseError(`Suno ${tool} returned no result.`);
   return JSON.parse(message);
  });
 } finally {
  signal.removeEventListener('abort', abort);
  lines.close();
  server.kill();
  const timeout = setTimeout(() => server.kill('SIGKILL'), 5000);
  try { await closed; } finally { clearTimeout(timeout); }
 }
}
