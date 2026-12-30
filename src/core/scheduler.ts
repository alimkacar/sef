import type { ProviderId } from '../contracts/index.js';

export interface DagTask { id: string; provider: ProviderId; dependsOn: readonly string[] }

/**
 * Bağımlılıkları biten görevi hemen başlatır (sağlayıcı başına en çok perProvider).
 * run false dönerse devamı 'skipped', iptalde başlamamış olanlar 'cancelled' olur.
 */
export function runDag<T extends DagTask>(
  tasks: readonly T[],
  run: (task: T) => Promise<boolean>,
  drop: (task: T, why: 'skipped' | 'cancelled') => void,
  signal?: AbortSignal,
  perProvider = 2,
): Promise<void> {
  return new Promise((resolve) => {
    const pending = new Set(tasks);
    const results = new Map<string, boolean>();
    const busy = new Map<ProviderId, number>();
    let active = 0;

    const pump = (): void => {
      for (let again = true; again;) {
        again = false;
        for (const task of pending) {
          if (signal?.aborted) {
            pending.delete(task);
            drop(task, 'cancelled');
          } else if (task.dependsOn.some((d) => results.get(d) === false)) {
            pending.delete(task);
            results.set(task.id, false);
            drop(task, 'skipped');
            again = true;
          } else if (task.dependsOn.every((d) => results.get(d)) && (busy.get(task.provider) ?? 0) < perProvider) {
            pending.delete(task);
            active++;
            busy.set(task.provider, (busy.get(task.provider) ?? 0) + 1);
            void run(task).catch(() => false).then((ok) => {
              active--;
              busy.set(task.provider, busy.get(task.provider)! - 1);
              results.set(task.id, ok);
              pump();
            });
          }
        }
      }
      if (active === 0) {
        for (const task of pending) drop(task, 'skipped'); // yalnız doğrulanmamış döngüde
        pending.clear();
        resolve();
      }
    };
    pump();
  });
}
