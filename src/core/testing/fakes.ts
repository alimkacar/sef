import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll } from 'vitest';
import { EFFORTS } from '../../contracts/index.js';
import type { AgentEvent, Controller, Effort, ErrorCode, ModelInfo, Provider, ProviderHealth, ProviderId, ProviderRequest, Quota } from '../../contracts/index.js';
import { createWorkspace } from '../../workspace/index.js';
import { createController } from '../index.js';

/** Test dosyası bitince silinen geçici klasör. */
const temps: string[] = [];
export function tempDir(): string {
  temps.push(mkdtempSync(join(tmpdir(), 'sef-test-')));
  return temps.at(-1)!;
}
afterAll(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });

export type Script = (req: ProviderRequest, signal: AbortSignal) => AsyncIterable<AgentEvent>;

export const reply = (text: string, sessionId?: string): Script => async function* () {
  yield { type: 'delta', text };
  yield sessionId ? { type: 'done', text, sessionId } : { type: 'done', text };
};
/** Masasında dosya yazan ajan. */
export const writes = (files: Record<string, string>, text = 'yazıldı', sessionId?: string): Script => async function* (req, signal) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(req.desk, path)), { recursive: true });
    writeFileSync(join(req.desk, path), content);
  }
  yield* reply(text, sessionId)(req, signal);
};
/** Claude gibi: şema verilmişse structured, verilmemişse yalnız metin. */
export const structured = (value: unknown, sessionId = 'e1'): Script => async function* (req) {
  yield { type: 'done', text: JSON.stringify(value), sessionId, ...(req.schema ? { structured: value } : {}) };
};
export const fail = (message = 'patladı', code: ErrorCode = 'crash'): Script => async function* () {
  yield { type: 'error', code, message };
};
/** Elle açılana kadar bekleyen sağlayıcı. */
export function gate(text = 'tamam') {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  const script: Script = async function* () {
    await opened;
    yield { type: 'done', text };
  };
  return { script, open };
}

export class FakeProvider implements Provider {
  readonly calls: ProviderRequest[] = [];
  readonly capabilities: { -readonly [K in keyof Provider['capabilities']]: Provider['capabilities'][K] };
  readonly warmed: Parameters<NonNullable<Provider['warm']>>[0][] = [];
  readonly released: (readonly string[])[] = [];
  script: Script;
  health: ProviderHealth = { available: true, authMode: 'subscription' };
  limit: Quota | null = null;
  disposed = 0;
  constructor(readonly id: ProviderId) {
    this.script = reply(`${id} yanıtı`);
    const efforts: readonly Effort[] = id === 'agy' ? EFFORTS.slice(0, -1) : EFFORTS;
    this.capabilities = { resume: true, schemaInSession: id === 'codex', takesFiles: id !== 'claude', efforts };
  }
  async probe() { return this.health; }
  async quota() { return this.limit; }
  async dispose() { this.disposed++; }
  warm(req: Parameters<NonNullable<Provider['warm']>>[0]) { this.warmed.push(req); }
  list: ModelInfo[] = [];
  async models() { return this.list; }
  release(keep: readonly string[]) { this.released.push(keep); }
  run(req: ProviderRequest, signal: AbortSignal) {
    this.calls.push(req);
    return this.script(req, signal);
  }
}

/** Sahte sağlayıcılar, geçici klasörde gerçek proje ve gerçek masalar. */
export function setup(
  tune?: (p: Record<ProviderId, FakeProvider>) => void,
  extra: Partial<Parameters<typeof createController>[0]> = {},
  desks?: Parameters<typeof createWorkspace>[2],
) {
  const providers = { claude: new FakeProvider('claude'), codex: new FakeProvider('codex'), agy: new FakeProvider('agy') };
  const root = tempDir();
  writeFileSync(join(root, 'a.ts'), 'const a = 1;\n');
  writeFileSync(join(root, 'b.ts'), 'const b = 2;\n');
  const workspace = createWorkspace(root, tempDir(), desks);
  tune?.(providers);
  const metricsPath = join(tempDir(), 'runs.jsonl');
  const controller = createController({ providers: Object.values(providers), workspace, metricsPath, ...extra });
  return { providers, workspace, controller, metricsPath, root, file: (path: string) => readFileSync(join(root, path), 'utf8') };
}

/** Çalışma bitene (idle) ya da incelemeye gelene kadar bekler. */
export async function settled(controller: Controller) {
  for (let i = 0; i < 1000; i++) {
    const s = controller.getSnapshot();
    if (s.phase === 'idle' || s.phase === 'review') return s;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`bitmedi: ${controller.getSnapshot().phase}`);
}

export const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
