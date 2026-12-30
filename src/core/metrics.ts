import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Decision, Effort, ErrorCode, ProviderId, Usage } from '../contracts/index.js';
import type { RunKind } from './commands.js';

/** İstem, kod, yanıt, hata metni ve dosya yolu BU TİPE EKLENMEZ. */
export interface Metric {
  provider: ProviderId;
  model: string | null;
  effort: Effort | null;
  mode: RunKind;
  /** Aynı isteğin çağrıları aynı run'ı taşır (başlangıç zamanı). */ run: number;
  /** Şefli işte aşama. */ step: 'propose' | 'plan' | 'work' | 'merge' | 'review' | null;
  tools: number;
  firstTokenMs: number | null;
  totalMs: number;
  tokens: Usage | null;
  result: 'done' | 'cancelled' | ErrorCode;
}

/** Kullanıcının kararı: hangi ajanın, hangi kipin sonucu kabul görüyor. İçerik buraya da eklenmez. */
export interface DecisionMetric {
  run: number;
  mode: RunKind | null;
  decision: Exclude<Decision, 'pending'>;
  /** Sonucun sahibi; şefli işte birleştiren. */ provider?: ProviderId;
  files?: number;
  added?: number;
  removed?: number;
  /** İstekten incelemeye kadar geçen süre. */ waitedMs?: number;
}

export function createMetrics(path = join(homedir(), '.local', 'state', 'sef', 'runs.jsonl')) {
  let chain = Promise.resolve();
  return {
    record(metric: Metric | DecisionMetric): void {
      const line = `${JSON.stringify({ at: new Date().toISOString(), ...metric })}\n`;
      chain = chain
        .then(async () => {
          await mkdir(dirname(path), { recursive: true });
          await appendFile(path, line);
        })
        .catch(() => {}); // metrik yazılamaması çalışmayı etkilemez
    },
    flush: (): Promise<void> => chain,
  };
}
