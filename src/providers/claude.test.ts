import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeProvider, settingsFor, type ClaudeOptions } from './claude.js';
import { alive, collect, fake, last, makeLog, request, textOf, until } from './testing/helpers.js';

const open: ClaudeProvider[] = [];
let log = makeLog();
function make(options: ClaudeOptions = {}) {
  log = makeLog();
  const p = new ClaudeProvider({ command: fake('claude'), env: { FAKE_LOG: log.path, ANTHROPIC_API_KEY: 'sk-gizli' }, graceMs: 100, ...options });
  open.push(p);
  return p;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((p) => p.dispose()));
  for (const e of log.read('spawn')) expect(alive(e.pid)).toBe(false);
});

describe('claude', () => {
  it('olay sırası, kullanım, kota ve API anahtarının silinmesi', async () => {
    const p = make();
    expect(await p.quota()).toBeNull();
    const events = await collect(p, request('merhaba', { model: 'haiku' }));
    expect(events.map((e) => e.type)).toEqual(['started', 'delta', 'delta', 'usage', 'done']);
    expect(last(events)).toMatchObject({ text: 'OK:merhaba', sessionId: (events[0] as any).sessionId });
    expect(events[3]).toEqual({ type: 'usage', usage: { input: 2, output: 4, cacheRead: 100, cacheWrite: 7 } });
    expect((await p.quota())!.windows).toEqual([
      { label: '5s', usedPercent: 3, resetsAt: 1798026600000 },
      { label: '7g', usedPercent: 50, resetsAt: 1798221600000 },
    ]);
    const spawn = log.read('spawn')[0]!;
    expect(spawn['apiKey']).toBeNull();
    expect(spawn['args']).toEqual(expect.arrayContaining(['--strict-mcp-config', 'dontAsk', '--append-system-prompt', 'haiku', 'sabit']));
  });

  it('masanın dışı kapalıdır: sandbox zorunlu, sandbox dışı komut ve ev dizini yasak', () => {
    const { sandbox, permissions } = JSON.parse(settingsFor({ root: '/p', read: ['/araç'], write: ['/önbellek'], env: {} }));
    expect(sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { denyRead: ['~/', '/p'], allowWrite: ['/önbellek'] } });
    // Genel desen paketlerin credentials.js ve .pem dosyalarını da kapatırdı.
    expect(permissions.deny.every((rule: string) => rule.startsWith('Read(~/'))).toBe(true);
  });

  it('ısıtılan süreç model çağırmaz ve ilk soruda kullanılır; kendiliğinden yedek açılmaz', async () => {
    const p = make();
    const { taskId: _, prompt: __, timeoutMs: ___, ...profile } = request('');
    p.warm(profile);
    p.warm(profile);
    await until(() => log.read('spawn').length === 1);
    expect(log.read('user')).toHaveLength(0);
    const a = last(await collect(p, request('bir')));
    expect(log.read('user')[0]!.pid).toBe(log.read('spawn')[0]!.pid);
    const b = last(await collect(p, request('iki')));
    expect(b.sessionId).not.toBe(a.sessionId);
    expect(log.read('spawn')).toHaveLength(2);
  });

  it('efor bayrağı verilir; değişince aynı oturum yeni süreçte sürer', async () => {
    const p = make();
    const a = last(await collect(p, request('bir')));
    const b = last(await collect(p, request('iki', { sessionId: a.sessionId, effort: 'max' })));
    expect(b.sessionId).toBe(a.sessionId);
    const [first, second] = log.read('spawn').map((e) => e['args'] as string[]);
    expect(first).not.toContain('--effort');
    expect(second).toEqual(expect.arrayContaining(['--effort', 'max', '--resume', a.sessionId]));
  });

  it('paralel istekler ayrı süreç ve oturumda çalışır', async () => {
    const p = make();
    const [a, b] = await Promise.all([collect(p, request('A')), collect(p, request('B'))]);
    expect(last(a).text).toBe('OK:A');
    expect(last(b).text).toBe('OK:B');
    expect(last(a).sessionId).not.toBe(last(b).sessionId);
  });

  it('takip aynı süreci, süre dolunca --resume kullanır', async () => {
    const p = make({ idleTtlMs: 150 });
    const a = last(await collect(p, request('bir')));
    const b = last(await collect(p, request('iki', { sessionId: a.sessionId })));
    const users = log.read('user');
    expect(users[1]!.pid).toBe(users[0]!.pid);
    expect(b.sessionId).toBe(a.sessionId);
    await until(() => !alive(users[0]!.pid));
    const c = last(await collect(p, request('üç', { sessionId: a.sessionId })));
    expect(c.sessionId).toBe(a.sessionId);
    const pid = log.read('user')[2]!.pid;
    expect(log.read('spawn').find((e) => e.pid === pid)!['args']).toEqual(expect.arrayContaining(['--resume', a.sessionId]));
  });

  it('gerçek model bildirilir; geçersiz model unsupported olur', async () => {
    const p = make();
    expect(await collect(p, request('MODEL', { model: 'opus' }))).toContainEqual({ type: 'model', name: 'claude-opus' });
    expect(last(await collect(p, request('BADMODEL', { model: 'yok' })))).toMatchObject({ type: 'error', code: 'unsupported' });
    expect((await p.models()).map((m) => m.id)).toContain('opus');
  });

  it('schema: structured doldurulur, eksikse protocol', async () => {
    const p = make();
    const schema = { type: 'object' };
    expect(last(await collect(p, request('x', { schema }))).structured).toEqual({ echo: 'x' });
    expect(last(await collect(p, request('NOSTRUCT', { schema })))).toMatchObject({ type: 'error', code: 'protocol' });
  });

  it('araç, bozuk satır, kota hatası ve çökme', async () => {
    const p = make();
    const tool = await collect(p, request('TOOL'));
    expect(tool.filter((e) => e.type === 'tool')).toEqual([{ type: 'tool', name: 'Edit', detail: 'src/a.ts' }]);
    const garbage = await collect(p, request('GARBAGE'));
    expect(textOf(garbage)).toBe('şçğ');
    expect(last(garbage).type).toBe('done');
    const limit = last(await collect(p, request('LIMIT')));
    expect(limit).toMatchObject({ type: 'error', code: 'quota' });
    expect(limit.message).not.toContain('@');
    expect(last(await collect(p, request('CRASH')))).toMatchObject({ type: 'error', code: 'crash' });
    expect(last(await collect(p, request('LOST', { sessionId: 'eski' })))).toMatchObject({ type: 'error', code: 'session_lost' });
  });

  it('timeout ve iptal süreci kapatır; inatçı süreç SIGKILL alır', async () => {
    const p = make();
    const timed = await collect(p, request('STUBBORN', { timeoutMs: 1_500 }));
    expect(last(timed)).toMatchObject({ type: 'error', code: 'timeout' });
    await until(() => !alive(log.read('user')[0]!.pid));

    const ac = new AbortController();
    const events: string[] = [];
    for await (const e of p.run(request('HANG'), ac.signal)) {
      events.push(e.type);
      if (e.type === 'delta') ac.abort();
    }
    expect(events).toEqual(['started', 'delta', 'cancelled']);
    await until(() => !alive(log.read('user')[1]!.pid));
    expect(log.read('interrupt')).toHaveLength(2);
  });

  it('tetiklenmiş abort süreç açmaz; erken bırakılan döngü süreci temizler', async () => {
    const p = make();
    expect(await collect(p, request('x'), AbortSignal.abort())).toEqual([{ type: 'cancelled' }]);
    expect(log.read('spawn')).toHaveLength(0);
    for await (const e of p.run(request('HANG'), new AbortController().signal)) if (e.type === 'delta') break;
    await until(() => !alive(log.read('user')[0]!.pid));
  });

  it('dispose çalışan isteği bitirir; sonrasında süreç açılmaz', async () => {
    const p = make();
    const running = collect(p, request('HANG'));
    await until(() => log.read('user').length === 1);
    await p.dispose();
    await p.dispose();
    expect(last(await running).type).toBe('cancelled');
    const count = log.read('spawn').length;
    expect(last(await collect(p, request('x'))).type).toBe('cancelled');
    expect(log.read('spawn')).toHaveLength(count);
  });

  it('probe: abonelik, API anahtarı ve kurulu değil', async () => {
    expect(await make().probe()).toEqual({ available: true, authMode: 'subscription' });
    const api = await make({ env: { FAKE_AUTH: 'api_key' } }).probe();
    expect(api).toMatchObject({ available: false, authMode: 'api' });
    const missing = make({ command: ['/yok/claude'] });
    expect((await missing.probe()).available).toBe(false);
    expect(last(await collect(missing, request('x')))).toMatchObject({ type: 'error', code: 'not_installed' });
  });
});
