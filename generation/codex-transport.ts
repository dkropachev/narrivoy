// Adapted from local translator/server/codex-transport.ts (2026-12-11).
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
type InferenceSettings = {model:string; reasoningEffort:string;apiMode:'normal'|'fast'|'ultrafast'};
type Usage = Record<string,unknown>;

export type CodexModel = { id: string; model: string; displayName: string; supportedReasoningEfforts: { reasoningEffort: string; description: string }[]; serviceTiers: { id: string; name: string }[] };
export const serviceTier = (mode: InferenceSettings['apiMode']) => mode === 'normal' ? 'default' : mode === 'fast' ? 'priority' : 'ultrafast';
const projectRoot = fileURLToPath(new URL('../', import.meta.url));
export function codexRuntime() {
  const configured = process.env.CODEX_BINARY;
  return {
    binary: configured ? (configured.includes('/') ? resolve(projectRoot, configured) : configured) : 'codex',
    stateDirectory: resolve(projectRoot, process.env.CODEX_STATE_DIR || '.runtime/translation'),
  };
}
type Waiter = { resolve: (value: any) => void; reject: (error: Error) => void };
export type CodexDelta = { delta: string };
type ActiveTurn = { text: string; usage?: any; onDelta?: (event: CodexDelta) => void; resolve: () => void; reject: (error: Error) => void };
export class CodexClient {
  private child?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private sequence = 0;
  private pending = new Map<number, Waiter>();
  private turns = new Map<string, ActiveTurn>();
  private directory?: string;
  private models?: CodexModel[];
  private send(message: unknown) { if (!this.child) throw new Error('Codex is not connected.'); this.child.stdin.write(JSON.stringify(message) + '\n'); }
  private fail(error: Error) { for (const p of this.pending.values()) p.reject(error); this.pending.clear(); for (const t of this.turns.values()) t.reject(error); this.turns.clear(); this.ready = undefined; this.models = undefined; }
  close() { const child = this.child; this.child = undefined; this.fail(new Error('Codex connection closed.')); child?.kill(); }
  private request(method: string, params: unknown, timeout = 30000): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex ${method} timed out.`)); }, timeout);
      this.pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      this.send({ id, method, params });
    });
  }
  private async start() {
    if (!this.ready) this.ready = (async () => {
      this.directory ||= await mkdtemp(join(tmpdir(), 'folio-codex-'));
      const env = { ...process.env };
      const runtime = codexRuntime();
      await mkdir(runtime.stateDirectory, { recursive: true, mode: 0o700 });
      // Provider routing belongs to this adapter, never to a shell's proxy setup.
      for (const name of ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'NARRATION_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) delete env[name];
      if (process.env.TRANSLATION_API_KEY) {
        env.OPENAI_API_KEY = process.env.TRANSLATION_API_KEY;
        env.CODEX_HOME = resolve(projectRoot, '.runtime/translation-auth');
        await mkdir(env.CODEX_HOME, { recursive: true, mode: 0o700 });
      }
      const child = spawn(runtime.binary, ['app-server', '-c', `sqlite_home=${JSON.stringify(runtime.stateDirectory)}`, '-c', 'model_provider="openai"', '-c', 'mcp_servers={}', '-c', 'features.skip_host_skill_discovery=true', '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.multi_agent=false', '-c', 'features.skill_search=false', '-c', 'features.browser_use=false', '-c', 'features.computer_use=false', '-c', 'features.code_mode=false', '-c', 'features.code_mode_host=false', '-c', 'features.sleep_tool=false', '-c', 'features.shell_tool=false', '-c', 'features.apply_patch_tool=false', '-c', 'web_search="disabled"', '--listen', 'stdio://'], { cwd: this.directory, env, stdio: 'pipe' });
      this.child = child;
      child.stdin.on('error', () => { if (this.child === child) this.close(); });
      child.stderr.on('data', data => { if(process.env.CODEX_DIAGNOSTICS==='1') process.stderr.write(String(data).replace(/sk-[A-Za-z0-9_-]+/g,'[redacted]')); });
      child.once('error', () => { if (this.child === child) { this.child = undefined; this.fail(new Error('Cannot start Codex. Install a compatible Codex CLI and set CODEX_BINARY on the server.')); } });
      child.once('exit', () => { if (this.child === child) { this.child = undefined; this.fail(new Error('Codex exited before completing the request.')); } });
      createInterface({ input: child.stdout }).on('line', line => {
        let message: any; try { message = JSON.parse(line); } catch { return; }
        if (message.id !== undefined && message.method) { this.send({ id: message.id, error: { code: -32601, message: 'Tools and approval requests are disabled for translation.' } }); return; }
        if (message.id !== undefined) {
          const waiter = this.pending.get(message.id); if (!waiter) return; this.pending.delete(message.id);
          if (message.error) waiter.reject(new Error('Codex: ' + String(message.error.message).slice(0, 1800))); else waiter.resolve(message.result);
          return;
        }
        const p = message.params; const turn = this.turns.get(p?.threadId); if (!turn) return;
        if (message.method === 'item/agentMessage/delta' && typeof p.delta === 'string') turn.onDelta?.({ delta: p.delta });
        if (message.method === 'item/completed' && p.item?.type === 'agentMessage') turn.text = p.item.text;
        if (message.method === 'thread/tokenUsage/updated') turn.usage = p.tokenUsage?.last;
        if (message.method === 'turn/completed') {
          if (p.turn.status === 'completed') turn.resolve();
          else turn.reject(new Error('Codex ' + p.turn.status + ': ' + (p.turn.error?.message || 'No complete result was returned.')));
        }
      });
      // A fresh runtime indexes existing native session metadata before accepting RPCs.
      await this.request('initialize', { clientInfo: { name: 'folio-workbench', title: 'Folio translation workbench', version: '0.1.0' }, capabilities: { experimentalApi: true } }, 180000);
      this.send({ method: 'initialized', params: {} });
      if (process.env.TRANSLATION_API_KEY) await this.request('account/login/start', { type: 'apiKey', apiKey: process.env.TRANSLATION_API_KEY });
    })().catch(error => { this.close(); throw error; });
    return this.ready;
  }
  async catalog() {
    await this.start();
    if (!this.models) { const models: CodexModel[] = []; let cursor: string | undefined;
      do { const page = await this.request('model/list', { includeHidden: false, cursor }); models.push(...page.data); cursor = page.nextCursor || undefined; } while (cursor);
      this.models = models;
    }
    return this.models;
  }
  async authenticated() { await this.start(); const result = await this.request('account/read', {}); return !!result.account; }
  async validate(settings: InferenceSettings) {
    const model = (await this.catalog()).find(m => m.model === settings.model);
    if (!model) throw new Error(`Model ${settings.model} is not available in Codex.`);
    if (!model.supportedReasoningEfforts.some(e => e.reasoningEffort === settings.reasoningEffort)) throw new Error(`Reasoning level ${settings.reasoningEffort} is not supported by ${settings.model}.`);
    if (settings.apiMode !== 'normal' && !model.serviceTiers.some(t => t.id === serviceTier(settings.apiMode))) throw new Error(`${settings.apiMode} mode is not available for ${settings.model} in this Codex account.`);
  }
  async generate(system: string, data: unknown, schema: unknown, settings: InferenceSettings, signal?: AbortSignal, timeoutMs = 240000, onDelta?: (event: CodexDelta) => void): Promise<{ text: string; usage: Usage }> {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 1800000) throw new Error('Codex request timeout must be between 1 and 1800 seconds.');
    await this.validate(settings); signal?.throwIfAborted(); const started = Date.now();
    const thread = await this.request('thread/start', { model: settings.model, modelProvider: 'openai', serviceTier: serviceTier(settings.apiMode), allowProviderModelFallback: false, ephemeral: true, cwd: this.directory, baseInstructions: system, developerInstructions: 'Return only the requested JSON result. Do not use tools, inspect files, access the network, or delegate work.', approvalPolicy: 'never', sandbox: 'read-only', config: { model_reasoning_effort: settings.reasoningEffort, web_search: 'disabled' } });
    const id = thread.thread.id;
    let timer: ReturnType<typeof setTimeout> | undefined; let abort: (() => void) | undefined; let turnId: string | undefined;
    let stopRequested = false, interruptSent = false;
    const active: ActiveTurn = { text: '', onDelta, resolve: () => {}, reject: () => {} };
    try {
      if (thread.reasoningEffort !== settings.reasoningEffort) throw new Error(`Codex changed the requested reasoning level (returned ${thread.reasoningEffort || 'unknown'}).`);
      if (thread.model !== settings.model || (thread.serviceTier || 'default') !== serviceTier(settings.apiMode)) throw new Error(`Codex changed the requested model or API mode (returned ${thread.model}, tier ${thread.serviceTier || 'default'}).`);
      const completed = new Promise<void>((resolve, reject) => {
        active.resolve = resolve; active.reject = reject;
        abort = () => {
          stopRequested = true; reject(new Error(signal?.aborted ? 'Codex request aborted.' : 'Codex request timed out.'));
          if (turnId && !interruptSent) { interruptSent = true; void this.request('turn/interrupt', { threadId: id, turnId }).catch(() => {}); }
        };
        timer = setTimeout(abort, timeoutMs); signal?.addEventListener('abort', abort, { once: true });
      });
      // Attach a handler before turn/start: a failed start must not leave an unhandled rejection.
      void completed.catch(() => {}); this.turns.set(id, active);
      const turn = await this.request('turn/start', { threadId: id, input: [{ type: 'text', text: JSON.stringify(data) }], model: settings.model, effort: settings.reasoningEffort, serviceTierForTurn: serviceTier(settings.apiMode), outputSchema: schema });
      turnId = turn.turn.id; if (stopRequested || signal?.aborted) abort!(); await completed;
      if (!active.text) throw new Error('Codex returned no JSON result.');
      const u = active.usage;
      return { text: active.text, usage: { input: u?.inputTokens || 0, output: u?.outputTokens || 0, cacheRead: u?.cachedInputTokens || 0, cacheWrite: u?.cacheWriteInputTokens || 0, reasoningTokens: u?.reasoningOutputTokens || 0, milliseconds: Date.now() - started, model: thread.model, apiMode: settings.apiMode, reasoningEffort: settings.reasoningEffort, configuredServiceTier: thread.serviceTier || 'default', configuredReasoningEffort: thread.reasoningEffort } };
    } finally {
      if (timer) clearTimeout(timer); if (abort) signal?.removeEventListener('abort', abort); this.turns.delete(id);
      await this.request('thread/unsubscribe', { threadId: id }).catch(() => {});
    }
  }
}
