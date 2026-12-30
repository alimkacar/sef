import { afterEach, describe, expect, it } from 'vitest';
import { AgyProvider, settingsFor } from './agy.js';
import { alive, collect, DESK, fake, last, makeLog, request, textOf, until } from './testing/helpers.js';

const open: AgyProvider[] = [];
let log = makeLog();
function make(command = fake('agy'), idleTtlMs = 60_000) {
  log = makeLog();
  const p = new AgyProvider({ command, env: { FAKE_LOG: log.path }, graceMs: 100, idleTtlMs });
  open.push(p);
  return p;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((p) => p.dispose()));
  for (const e of log.read('spawn')) expect(alive(e.pid)).toBe(false);
});

describe('agy', () => {
  it('kısıtlı ayar her zaman, düz metin yutulur, süreç takipte açık kalır, kapanınca --conversation', async () => {
    const p = make(undefined, 150);
    const events = await collect(p, request('soru'));
    expect(events.map((e) => e.type)).toEqual(['started', 'delta', 'usage', 'done']);
    expect(textOf(events)).toBe('OK');
    // result.usage birikimlidir; yalnız bu isteğin adımları sayılır.
    expect(events[2]).toEqual({ type: 'usage', usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 0, context: 13 } });
    expect(last(events)).toEqual({ type: 'done', text: 'OK', sessionId: 'conv-1' });
    const follow = await collect(p, request('takip', { sessionId: 'conv-1' }));
    expect(follow.map((e) => e.type)).toEqual(['started', 'delta', 'usage', 'done']);
    expect(log.read('spawn')).toHaveLength(1);
    await until(() => !alive(log.read('spawn')[0]!.pid));
    await collect(p, request('sonra', { sessionId: 'conv-1', effort: 'high' }));
    const [first, second] = log.read('spawn').map((e) => e['args'] as string[]);
    for (const args of [first!, second!]) {
      expect(args[args.indexOf('--settings') + 1]).toBe(settingsFor(DESK, undefined));
      expect(args).toEqual(expect.arrayContaining(['--sandbox', '--add-dir', DESK]));
      expect(args.slice(-2)).toEqual(['-p', '']);
    }
    expect(first).not.toContain('--effort');
    expect(second).toEqual(expect.arrayContaining(['--conversation', 'conv-1', '--effort', 'high']));
    const [m1, m2] = log.read('user').map((e) => e['msg']);
    expect(m1).toEqual({ event: 'user', message: { role: 'user', content: 'sabit\n\nsoru' } });
    expect(m2.message.content).toBe('takip');
  });

  it('model listesi düzeyleri tek adda toplar', async () => {
    expect(await make().models()).toEqual([{ id: 'gemini-4-carbon', efforts: ['low', 'high'] }, { id: 'gemini-pro', efforts: [] }]);
  });

  it('schema desteklenmez, süreç açılmaz', async () => {
    const p = make();
    expect(p.capabilities).toMatchObject({ resume: true, schemaInSession: false });
    expect(p.capabilities.efforts).not.toContain('max'); // agy 1.6.3 reddediyor
    expect(await collect(p, request('x', { schema: {} }))).toMatchObject([{ type: 'error', code: 'unsupported' }]);
    expect(log.read('spawn')).toHaveLength(0);
  });

  it('araç, giriş hatası, çökme, timeout, iptal', async () => {
    const p = make();
    expect((await collect(p, request('TOOL'))).filter((e) => e.type === 'tool')).toEqual([{ type: 'tool', name: 'read_file', detail: 'a.ts' }]);
    const auth = last(await collect(p, request('AUTH')));
    expect(auth).toMatchObject({ type: 'error', code: 'auth' });
    expect(auth.message).not.toContain('kisi@');
    expect(last(await collect(p, request('CRASH')))).toMatchObject({ type: 'error', code: 'crash' });
    expect(last(await collect(p, request('HANG', { sessionId: 'c', timeoutMs: 1_500 })))).toMatchObject({ type: 'error', code: 'timeout' });
    const ac = new AbortController();
    const running = collect(p, request('HANG', { sessionId: 'c' }), ac.signal);
    await until(() => log.read('user').length === 5);
    ac.abort();
    expect(last(await running).type).toBe('cancelled');
    await until(() => !alive(log.read('user')[4]!.pid));
  });

  it('kota yalnız Gemini satırlarından, kullanılan yüzde olarak', async () => {
    expect(await make().quota()).toEqual({
      windows: [
        { label: '5s', usedPercent: 4, resetsAt: Date.parse('2026-12-23T12:03:17Z') },
        { label: '7g', usedPercent: 35, resetsAt: Date.parse('2026-12-27T15:25:52Z') },
      ],
    });
  });

  it('probe ve kurulu değil', async () => {
    expect(await make().probe()).toEqual({ available: true, authMode: 'subscription' });
    const missing = make(['/yok/agy']);
    expect((await missing.probe()).available).toBe(false);
    expect(await missing.quota()).toBeNull();
    expect(last(await collect(missing, request('x')))).toMatchObject({ type: 'error', code: 'not_installed' });
  });
});
