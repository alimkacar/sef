import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexProvider, mcpServerNames, type CodexOptions } from './codex.js';
import { alive, collect, fake, last, makeLog, request, textOf, until, type LogEntry } from './testing/helpers.js';

const open: CodexProvider[] = [];
let log = makeLog();
function make(env: Record<string, string> = {}, options: CodexOptions = {}, config = '') {
  log = makeLog();
  writeFileSync(join(log.dir, 'config.toml'), config);
  const p = new CodexProvider({ command: fake('codex'), env: { FAKE_LOG: log.path, CODEX_HOME: log.dir, OPENAI_API_KEY: 'sk-gizli', ...env }, graceMs: 100, ...options });
  open.push(p);
  return p;
}
const rpc = (method: string): LogEntry[] => log.read('rpc').filter((e) => e['method'] === method);
afterEach(async () => {
  await Promise.all(open.splice(0).map((p) => p.dispose()));
  for (const e of log.read('spawn')) expect(alive(e.pid)).toBe(false);
});

const CONFIG = `
[mcp_servers.computer-use]
command = "x"
[mcp_servers.node_repl]
[mcp_servers.node_repl.env]
A = "[mcp_servers.sahte]"
# [mcp_servers.yorum]
  [ mcp_servers . "boşluklu ad" ] # açıklama
[mcp_servers.'nok.ta'.env]
[other.mcp_servers.no]
`;

describe('codex', () => {
  it('config.toml sunucu adlarını çıkarır', () => {
    expect(mcpServerNames(CONFIG)).toEqual(['computer-use', 'node_repl', 'boşluklu ad', 'nok.ta']);
  });

  it('izolasyon bayrakları, thread ayarları, API anahtarı ve tek sunucu', async () => {
    const p = make({}, {}, CONFIG);
    await Promise.all([collect(p, request('a', { model: 'm1' })), collect(p, request('b'))]);
    const spawns = log.read('spawn');
    expect(spawns).toHaveLength(1);
    expect(spawns[0]!['apiKey']).toBeNull();
    const args = spawns[0]!['args'] as string[];
    for (const f of ['apps', 'plugins', 'multi_agent', 'browser_use', 'computer_use', 'image_generation', 'view_image'])
      expect(args).toContain(`features.${f}=false`);
    expect(args).toContain('web_search="disabled"');
    // Yazma yalnız masada; gizli dosyalar ve kayıt siteleri dışındaki ağ kapalı.
    expect(args).toContain('default_permissions="sef"');
    const profile = args.find((a) => a.startsWith('permissions.sef.filesystem='))!;
    expect(profile).toContain('"**/.env*"="deny"');
    expect(profile).toContain('":workspace_roots"={"."="write"');
    expect(args.find((a) => a.startsWith('permissions.sef.network='))).toContain('"registry.npmjs.org"="allow"');
    expect(args).toContain('mcp_servers.computer-use.enabled=false');
    expect(args).toContain('mcp_servers.node_repl.enabled=false');
    // Noktalı yol ile verilemeyen adlar, diğerlerini ezmemesi için önce gelen tek tabloda.
    const table = 'mcp_servers={"boşluklu ad"={enabled=false},"nok.ta"={enabled=false}}';
    expect(args.indexOf(table)).toBeGreaterThan(-1);
    expect(args.indexOf(table)).toBeLessThan(args.indexOf('mcp_servers.computer-use.enabled=false'));
    expect(rpc('thread/start')[0]!['params']).toMatchObject({ approvalPolicy: 'never', developerInstructions: 'sabit' });
    // Seçim yoksa kullanıcının kendi Codex ayarı; sef düzeyi kendisi düşürmez.
    expect(rpc('turn/start')[0]!['params'].effort).toBe('xhigh');
  });

  it('config dosyasında görünmeyen açık MCP sunucusu kapatılarak yeniden başlatılır', async () => {
    const p = make({ FAKE_MCP: 'gizli' });
    expect(last(await collect(p, request('a'))).type).toBe('done');
    const spawns = log.read('spawn');
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!['args']).toContain('mcp_servers.gizli.enabled=false');
    expect(rpc('thread/start')).toHaveLength(1);
  });

  it('iki thread karışmaz; birini iptal diğerini durdurmaz', async () => {
    const p = make();
    const ac = new AbortController();
    const first: any[] = [];
    const a = (async () => {
      for await (const e of p.run(request('SLOW a'), ac.signal)) {
        first.push(e);
        if (e.type === 'delta') ac.abort();
      }
    })();
    const [, b] = await Promise.all([a, collect(p, request('SLOW b'))]);
    const idB = (b[0] as any).sessionId;
    expect(idB).not.toBe(first[0].sessionId);
    expect(textOf(b)).toBe(`${idB};`.repeat(10));
    expect(last(b)).toMatchObject({ type: 'done', text: 'SLOW b' });
    expect(textOf(first)).toBe(`${first[0].sessionId};`);
    expect(last(first).type).toBe('cancelled');
    await until(() => rpc('turn/interrupt').length === 1);
    expect(rpc('turn/interrupt')[0]!['params'].threadId).toBe(first[0].sessionId);
  });

  it('sandbox profili etkin değilse istek gönderilmez', async () => {
    const p = make({ FAKE_PROFILE: ':read-only' });
    expect(last(await collect(p, request('a')))).toMatchObject({ type: 'error', message: expect.stringContaining('sandbox profili') });
    expect(rpc('turn/start')).toHaveLength(0);
  });

  it('takip aynı thread; sunucu yenilenince thread/resume', async () => {
    const p = make();
    const a = last(await collect(p, request('bir')));
    expect(last(await collect(p, request('iki', { sessionId: a.sessionId }))).sessionId).toBe(a.sessionId);
    expect(rpc('thread/start')).toHaveLength(1);
    expect(rpc('thread/resume')).toHaveLength(0);
    await collect(p, request('CRASH'));
    expect(last(await collect(p, request('üç', { sessionId: a.sessionId }))).sessionId).toBe(a.sessionId);
    expect(rpc('thread/resume')[0]!['params']).toMatchObject({ threadId: a.sessionId, approvalPolicy: 'never' });
  });

  it('usage, kota ve onay reddi', async () => {
    const p = make();
    const events = await collect(p, request('APPROVAL'));
    expect(events).toContainEqual({ type: 'tool', name: 'Komut', detail: 'cat x' });
    expect(events).toContainEqual({ type: 'usage', usage: { input: 60, output: 5, cacheRead: 40, cacheWrite: 0, context: 100 } });
    expect(JSON.parse(last(events).text)).toEqual({ decision: 'decline' });
    expect((await p.quota())!.windows).toEqual([
      { label: '5s', usedPercent: 12, resetsAt: 1798026600000 },
      { label: '7g', usedPercent: 82, resetsAt: 1798221600000 },
    ]);
  });

  it('kullanım turun bütün model çağrılarını toplar; resume eski sayacı saymaz', async () => {
    const p = make();
    const usageOf = (events: any[]) => events.find((e) => e.type === 'usage')?.usage;
    const first = await collect(p, request('MULTI', { effort: 'max' }));
    expect(usageOf(first)).toEqual({ input: 180, output: 15, cacheRead: 120, cacheWrite: 0, context: 100 });
    expect(rpc('turn/start')[0]!['params'].effort).toBe('max');
    const id = last(first).sessionId;
    expect(usageOf(await collect(p, request('iki', { sessionId: id })))).toMatchObject({ input: 60, cacheRead: 40 });
    await collect(p, request('CRASH'));
    expect(usageOf(await collect(p, request('üç', { sessionId: id })))).toMatchObject({ input: 60, cacheRead: 40 });
    expect(rpc('thread/resume')).toHaveLength(1);
  });

  it('model seçimi tur başına verilir, seçim kalkınca kullanıcının ayarı geri gelir', async () => {
    const p = make();
    expect(await p.models()).toEqual([{ id: 'gpt-1', efforts: ['low', 'max'] }]);
    const a = await collect(p, request('bir', { model: 'gpt-1' }));
    expect(a).toContainEqual({ type: 'model', name: 'gpt-1' });
    await collect(p, request('iki', { sessionId: last(a).sessionId }));
    expect(rpc('turn/start').map((e) => e['params'].model)).toEqual(['gpt-1', 'gpt-ayar']);
  });

  it('outputSchema: ayrıştırır, bozuk JSON protocol', async () => {
    const p = make();
    const schema = { type: 'object' };
    expect(last(await collect(p, request('x', { schema }))).structured).toEqual({ echo: 'x' });
    expect(last(await collect(p, request('BADJSON', { schema })))).toMatchObject({ type: 'error', code: 'protocol' });
  });

  it('bozuk satır akışı düşürmez; kota hatası çevrilir', async () => {
    const p = make();
    const garbage = await collect(p, request('GARBAGE'));
    expect(textOf(garbage)).toBe('şçğ');
    expect(last(garbage).type).toBe('done');
    expect(last(await collect(p, request('FAIL')))).toMatchObject({ type: 'error', code: 'quota' });
  });

  it('çökme bütün aktif görevleri bitirir, tekrarlamaz, sonraki istek yeniden başlatır', async () => {
    const p = make();
    const hanging = collect(p, request('HANG'));
    await until(() => rpc('turn/start').length === 1);
    const crashed = await collect(p, request('CRASH'));
    expect(last(crashed)).toMatchObject({ type: 'error', code: 'crash' });
    expect(last(await hanging)).toMatchObject({ type: 'error', code: 'crash' });
    expect(rpc('turn/start')).toHaveLength(2);
    expect(last(await collect(p, request('a'))).type).toBe('done');
    expect(log.read('spawn')).toHaveLength(2);
  });

  it('timeout interrupt gönderir; yanıtsız interrupt thread terk eder, sunucu yaşar', async () => {
    const p = make();
    const events = await collect(p, request('HANGINT', { timeoutMs: 1_500 }));
    expect(last(events)).toMatchObject({ type: 'error', code: 'timeout' });
    const id = (events[0] as any).sessionId;
    const again = last(await collect(p, request('a', { sessionId: id })));
    expect(again).toMatchObject({ type: 'error', code: 'session_lost' });
    await until(() => rpc('thread/unsubscribe').length === 1);
    expect(last(await collect(p, request('b'))).type).toBe('done');
    expect(log.read('spawn')).toHaveLength(1);
  });

  it('erken bırakılan döngü turu keser; iptal edilmiş sinyal sunucu açmaz', async () => {
    const p = make();
    expect(await collect(p, request('x'), AbortSignal.abort())).toEqual([{ type: 'cancelled' }]);
    expect(log.read('spawn')).toHaveLength(0);
    for await (const e of p.run(request('HANG'), new AbortController().signal)) if (e.type === 'delta') break;
    await until(() => rpc('turn/interrupt').length === 1);
  });

  it('dispose aktif görevi bitirir ve yeni süreç açmaz', async () => {
    const p = make();
    const running = collect(p, request('HANG'));
    await until(() => rpc('turn/start').length === 1);
    await p.dispose();
    expect(last(await running).type).toBe('cancelled');
    expect(last(await collect(p, request('x'))).type).toBe('cancelled');
    await p.quota();
    expect(log.read('spawn')).toHaveLength(1);
  });

  it('probe: abonelik, API anahtarı ve kurulu değil', async () => {
    expect(await make().probe()).toEqual({ available: true, authMode: 'subscription' });
    expect(await make({ FAKE_AUTH: 'Logged in using an API key - sk-***' }).probe()).toMatchObject({ available: false, authMode: 'api' });
    const missing = make({}, { command: ['/yok/codex'] });
    expect((await missing.probe()).available).toBe(false);
    expect(await missing.quota()).toBeNull();
    expect(last(await collect(missing, request('x')))).toMatchObject({ type: 'error', code: 'not_installed' });
  });
});
