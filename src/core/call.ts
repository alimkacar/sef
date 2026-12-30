import type { AgentEvent, Provider, ProviderRequest } from '../contracts/index.js';

export type Outcome = Extract<AgentEvent, { type: 'done' | 'error' | 'cancelled' }>;
export type Progress = Exclude<AgentEvent, Outcome>;

/**
 * Bir sağlayıcı çağrısını tek sonuca indirger. İptal, sağlayıcıyı beklemeden döner;
 * akış arka planda sonuna kadar tüketilir ki sağlayıcı kendi temizliğini yapabilsin.
 */
export function call(
  provider: Provider, request: ProviderRequest, signal: AbortSignal, onProgress: (event: Progress) => void,
): Promise<Outcome> {
  if (signal.aborted) return Promise.resolve({ type: 'cancelled' });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: Outcome): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const onAbort = (): void => finish({ type: 'cancelled' });
    signal.addEventListener('abort', onAbort);
    const protocol = (message: string): Outcome => ({ type: 'error', code: 'protocol', message });

    void (async () => {
      try {
        for await (const event of provider.run(request, signal)) {
          if (settled) continue;
          if (event.type === 'done') {
            finish(request.schema && event.structured === undefined ? protocol('Yapısal sonuç yok') : event);
          } else if (event.type === 'error' || event.type === 'cancelled') finish(event);
          else onProgress(event);
        }
        finish(protocol('Sağlayıcı sonuç vermeden bitti'));
      } catch (error) {
        finish({ type: 'error', code: 'crash', message: error instanceof Error ? error.message : String(error) });
      }
    })();
  });
}
