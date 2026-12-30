import type { AgentEvent, ProviderRequest } from '../../contracts/index.js';
import { failure, type CliInfo } from './errors.js';
import { AsyncQueue } from './queue.js';

type Terminal = Extract<AgentEvent, { type: 'done' | 'error' | 'cancelled' }>;

export interface Sink {
  /** Terminal olaydan sonra etkisizdir. */
  emit(event: Exclude<AgentEvent, Terminal>): void;
  finish(event: Terminal): void;
  readonly done: boolean;
}

/**
 * Bütün adaptörlerin ortak yaşam döngüsü: tam bir terminal olay, abort, timeout
 * ve erken bırakılan döngü. `start` alttaki işi başlatır ve durdurucusunu döner;
 * durdurucu yalnız iptal, timeout veya erken çıkışta çağrılır.
 */
export async function* runStream(
  cli: CliInfo,
  req: ProviderRequest,
  signal: AbortSignal,
  start: (sink: Sink) => () => void,
): AsyncGenerator<AgentEvent> {
  if (signal.aborted) {
    yield { type: 'cancelled' };
    return;
  }
  const queue = new AsyncQueue<AgentEvent>();
  let done = false;
  let stop: (() => void) | undefined;
  const sink: Sink = {
    emit: (event) => {
      if (!done) queue.push(event);
    },
    finish: (event) => {
      if (done) return;
      done = true;
      queue.push(event);
      queue.close();
    },
    get done() {
      return done;
    },
  };
  const abandon = (event: Terminal) => {
    if (done) return;
    sink.finish(event);
    stop?.();
  };
  const onAbort = () => abandon({ type: 'cancelled' });
  const timer = setTimeout(() => abandon(failure(cli, 'timeout', `${Math.round(req.timeoutMs / 1000)} sn`)), req.timeoutMs).unref();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    try {
      stop = start(sink);
    } catch (e) {
      sink.finish(failure(cli, 'unknown', (e as Error).message));
    }
    yield* queue;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    abandon({ type: 'cancelled' });
  }
}
