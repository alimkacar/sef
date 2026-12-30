import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentEvent, Provider, ProviderRequest } from '../../contracts/index.js';
import { tempDir } from '../../core/testing/fakes.js';

export const fake = (name: 'claude' | 'codex' | 'agy'): string[] => [process.execPath, fileURLToPath(new URL(`./fake-${name}.mjs`, import.meta.url))];

export interface LogEntry { pid: number; event: string; [key: string]: any }
export function makeLog(): { path: string; dir: string; read(event?: string): LogEntry[] } {
  const dir = tempDir();
  const path = join(dir, 'log.jsonl');
  return {
    path,
    dir,
    read: (event) =>
      (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : [])
        .map((l) => JSON.parse(l) as LogEntry)
        .filter((e) => !event || e.event === event),
  };
}

export const DESK = tmpdir();
export const request = (prompt: string, extra: Partial<Omit<ProviderRequest, 'desk'>> = {}): ProviderRequest => ({
  taskId: 't', system: 'sabit', prompt, desk: DESK, timeoutMs: 5000, ...extra,
});

export async function collect(provider: Provider, req: ProviderRequest, signal = new AbortController().signal): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const e of provider.run(req, signal)) events.push(e);
  return events;
}

export const last = (events: AgentEvent[]) => events.at(-1) as any;
export const textOf = (events: AgentEvent[]) => events.map((e) => (e.type === 'delta' ? e.text : '')).join('');

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('beklenen koşul oluşmadı');
    await new Promise((r) => setTimeout(r, 10));
  }
}
