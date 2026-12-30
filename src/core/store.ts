import type { AppState, TaskView } from '../contracts/index.js';

/** undefined değer alanı siler (exactOptionalPropertyTypes). */
export type Patch<T> = { [K in keyof T]?: T[K] | undefined };

function patched<T extends object>(base: T, patch: Patch<T>): T {
  const next: Record<string, unknown> = { ...base, ...patch };
  for (const key of Object.keys(patch)) if (next[key] === undefined) delete next[key];
  return Object.freeze(next) as T;
}

const frozen = <T>(items: T[]): T[] => Object.freeze(items) as T[];

/**
 * Değişmez anlık görüntüler. get() yalnız bildirilmiş sürümü döndürür;
 * now=false değişiklikleri intervalMs içinde tek bildirimde birleşir.
 */
export function createStore(initial: AppState, intervalMs = 66) {
  let state = Object.freeze(initial);
  let published = state;
  let timer: NodeJS.Timeout | undefined;
  const listeners = new Set<() => void>();
  /** Henüz metne eklenmemiş delta'lar; null anahtarı özettir. */
  const pending = new Map<string | null, string[]>();

  function drain(): void {
    if (pending.size === 0) return;
    let { tasks, summary } = state;
    for (const [id, chunks] of pending) {
      const text = chunks.join('');
      if (id === null) summary += text;
      else tasks = tasks.map((t) => (t.id === id ? Object.freeze({ ...t, text: t.text + text }) : t));
    }
    pending.clear();
    state = Object.freeze({ ...state, summary, tasks: frozen(tasks) });
  }

  function publish(): void {
    clearTimeout(timer);
    timer = undefined;
    drain();
    if (state === published) return;
    published = state;
    for (const listener of listeners) listener();
  }

  function commit(now: boolean): void {
    if (now) publish();
    else timer ??= setTimeout(publish, intervalMs);
  }

  return {
    get: (): AppState => published,
    /** Bildirim beklemeden güncel durum (çekirdeğin kendi kararları için). */
    current(): AppState {
      drain();
      return state;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(patch: Patch<AppState>, now = false): void {
      drain();
      state = patched(state, patch);
      if (patch.tasks) state = Object.freeze({ ...state, tasks: frozen(patch.tasks.map((t) => Object.freeze({ ...t }))) });
      commit(now);
    },
    task(id: string, patch: Patch<TaskView>, now = false): void {
      drain();
      state = Object.freeze({ ...state, tasks: frozen(state.tasks.map((t) => (t.id === id ? patched(t, patch) : t))) });
      commit(now);
    },
    append(id: string | null, text: string): void {
      const chunks = pending.get(id);
      if (chunks) chunks.push(text);
      else pending.set(id, [text]);
      commit(false);
    },
    dispose(): void {
      publish();
      listeners.clear();
    },
  };
}
