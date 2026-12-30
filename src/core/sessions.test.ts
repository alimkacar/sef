import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Plan, ProviderId, Turn } from '../contracts/index.js';
import { HISTORY_CHARS, historyBlock, parseObject } from './prompts.js';
import { fail, reply, settled, setup, structured, tempDir, writes, type Script } from './testing/fakes.js';

type Kit = ReturnType<typeof setup>;
async function say({ controller }: Kit, ...lines: string[]) {
  for (const line of lines) {
    controller.submit(line);
    await settled(controller);
  }
  return controller.getSnapshot();
}
const planner = (workers: string[], other: Script): Script => (req, signal) => (req.taskId === 'chief' ? structured({
  goal: 'g', findings: [], decisions: [], questions: [], risk: '',
  tasks: workers.map((worker, i) => ({ id: `g${i}`, title: 't', worker, instruction: 'yap', acceptance: [], files: [], dependsOn: [], effort: 'high' })),
} satisfies Plan, 'sef')(req, signal) : other(req, signal));
const answers = (kit: Kit) => {
  kit.providers.claude.script = reply('mavi', 's1');
  kit.providers.codex.script = reply('yeşil', 'c1');
  kit.providers.agy.script = reply('sarı', 'g1');
};
afterEach(() => { vi.restoreAllMocks(); });

describe('tek ana oturum', () => {
  it('direct ve compare aynı oturumu, masayı ve sistemi kullanır', async () => {
    const kit = setup();
    answers(kit);
    await say(kit, 'renk?', '/compare hangisi?');
    const calls = kit.providers.claude.calls;
    expect(calls.map((c) => c.sessionId)).toEqual([undefined, 's1']);
    expect(new Set(calls.map((c) => `${c.system}|${c.model}|${c.desk}`)).size).toBe(1);
  });
  it('compare aynı turda gizli; sonraki istekte yalnız diğerlerinin yanıtları gelir', async () => {
    const kit = setup();
    answers(kit);
    await say(kit, '/compare renk?');
    for (const p of Object.values(kit.providers)) expect(p.calls[0]!.prompt).not.toMatch(/mavi|yeşil|sarı/);
    await say(kit, 'karşılaştır', 'sonra');
    const [, second, third] = kit.providers.claude.calls;
    expect(second!.prompt).toContain('yeşil');
    expect(second!.prompt).toContain('sarı');
    expect(second!.prompt).not.toContain('mavi');
    expect(third!.prompt).toBe('sonra');
  });
  it('geçici hata oturumu silmez; kota da silmez, üst üste ikinci çökme yeniler', async () => {
    const kit = setup();
    answers(kit);
    await say(kit, 'bir');
    for (const code of ['quota', 'timeout', 'crash', 'crash'] as const) {
      kit.providers.claude.script = fail('x', code);
      await say(kit, code);
    }
    answers(kit);
    await say(kit, 'son');
    expect(kit.providers.claude.calls.map((c) => c.sessionId)).toEqual([undefined, 's1', 's1', 's1', 's1', undefined]);
    expect(kit.providers.claude.calls.at(-1)!.prompt).toContain('mavi');
  });
  it('öneri sonucu kaydedilir ve ajana bir kez bildirilir', async () => {
    const historyDir = tempDir();
    const kit = setup((p) => { p.claude.script = writes({ 'a.ts': 'yeni\n' }, 'değişti', 's1'); }, { historyDir });
    await say(kit, 'düzelt');
    kit.controller.reject();
    await say(kit, 'yeniden');
    expect(kit.providers.claude.calls[1]!.prompt).toContain('kullanıcı reddetti');
    kit.controller.approve(kit.controller.getSnapshot().review!.diffHash);
    await settled(kit.controller);
    await kit.controller.dispose();

    const next = setup((p) => { p.claude.script = reply('tamam', 's1'); }, { historyDir, workspace: kit.workspace });
    expect(next.controller.getSnapshot().history.map((t) => t.decision)).toEqual(['rejected', 'applied']);
    await say(next, 'şimdi?', 'sonra?');
    const [first, second] = next.providers.claude.calls;
    expect(first).toMatchObject({ sessionId: 's1', prompt: expect.stringContaining('dosyalara uygulandı') });
    expect(first!.prompt).not.toContain('kullanıcı reddetti');
    expect(second!.prompt).toBe('sonra?');
  });
  it('açılışta ve /new sonrası süreç ısıtılır, eski oturum süreçleri bırakılır', async () => {
    const kit = setup();
    answers(kit);
    await vi.waitFor(() => expect(kit.providers.claude.warmed).toHaveLength(1));
    expect(kit.providers.codex.warmed).toHaveLength(0);
    await say(kit, 'bir');
    expect(kit.providers.claude.released.at(-1)).toEqual(['s1']);
    const { taskId: _, prompt: __, timeoutMs: ___, ...profile } = kit.providers.claude.calls[0]!;
    expect(kit.providers.claude.warmed[0]).toEqual(profile);
    kit.controller.submit('/new');
    expect(kit.providers.claude.released.at(-1)).toEqual([]);
    await vi.waitFor(() => expect(kit.providers.claude.warmed).toHaveLength(2));
  });
});

describe('efor', () => {
  it('seçim yoksa CLI ayarı; seçilince ajan bazında geçerli, /new ve yeniden açılışta kalır', async () => {
    const historyDir = tempDir();
    const kit = setup(undefined, { historyDir });
    answers(kit);
    await say(kit, 'bir', '/effort max', 'iki', '/codex üç', '/new', '/claude dört', '/effort auto', 'beş');
    expect(kit.providers.claude.calls.map((c) => c.effort)).toEqual([undefined, 'max', 'max', undefined]);
    expect(kit.providers.codex.calls[0]!.effort).toBeUndefined();
    await say(kit, '/effort codex xhigh', 'altı');
    await kit.controller.dispose();
    expect(setup(undefined, { historyDir, workspace: kit.workspace }).controller.getSnapshot().efforts).toEqual({ codex: 'xhigh' });
  });
  it('kullanıcının seçimi şefinkinden önce gelir; desteklenmeyen düzey söylenir', async () => {
    const kit = setup();
    answers(kit);
    kit.providers.claude.script = planner(['codex'], reply('x'));
    expect((await say(kit, '/effort codex low', '/orch iş')).tasks.find((t) => t.id === 'g0')!.effort).toBe('low');
    expect((await say(kit, '/effort agy max')).message).toMatchObject({ level: 'error', text: expect.stringContaining('xhigh') });
    await say(kit, '/compare', '/effort max');
    expect(kit.controller.getSnapshot().efforts).toEqual({ claude: 'max', codex: 'max', agy: 'xhigh' });
    expect((await say(kit, '/effort hızlı')).message?.level).toBe('error');
  });
});

describe('model', () => {
  const catalog = (p: Kit['providers']) => {
    p.claude.list = [{ id: 'opus' }, { id: 'sonnet' }];
    p.codex.list = [{ id: 'gpt-a', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }];
    p.agy.list = [{ id: 'gemini-x', efforts: ['low', 'medium', 'high'] }, { id: 'gemini-duz', efforts: [] }];
  };
  const ready = async (options: Parameters<typeof setup>[1] = {}) => {
    const kit = setup(catalog, options);
    answers(kit);
    await vi.waitFor(() => expect(Object.keys(kit.controller.getSnapshot().catalog)).toHaveLength(3));
    return kit;
  };
  it('seçilen model aynı oturumda geçerli olur, auto CLI ayarına döner, yeniden açılışta kalır', async () => {
    const historyDir = tempDir();
    const kit = await ready({ historyDir });
    await say(kit, 'bir', '/model sonnet', 'iki', '/model claude-opus-5-5', 'üç', '/model auto', 'dört', '/model codex gpt-a', '/codex beş');
    expect(kit.providers.claude.calls.map((c) => [c.model, c.sessionId])).toEqual([
      [undefined, undefined], ['sonnet', 's1'], ['claude-opus-5-5', 's1'], [undefined, 's1'],
    ]);
    expect(kit.providers.codex.calls[0]!.model).toBe('gpt-a');
    await kit.controller.dispose();
    expect((await ready({ historyDir, workspace: kit.workspace })).controller.getSnapshot().models).toEqual({ codex: 'gpt-a' });
  });
  it('ajan yazılmazsa adı bilen ajana gider; bilinmeyen ad listelenerek reddedilir', async () => {
    const kit = await ready();
    expect((await say(kit, '/model gemini-x')).models).toEqual({ agy: 'gemini-x' });
    for (const bad of ['/model opsu', '/model codex opus', '/model --yolo']) {
      expect((await say(kit, bad)).message?.level).toBe('error');
    }
    expect(kit.controller.getSnapshot().models).toEqual({ agy: 'gemini-x' });
  });
  it('efor seçilen modelin düzeylerine uyar', async () => {
    const kit = await ready();
    await say(kit, '/agy bir', '/effort xhigh', '/model gemini-x', 'iki', '/model gemini-duz', 'üç');
    expect(kit.providers.agy.calls.map((c) => c.effort)).toEqual([undefined, 'high', undefined]);
  });
  it('şef ve görevler seçilen modelleri kullanır', async () => {
    const kit = await ready();
    kit.providers.claude.script = planner(['claude', 'codex'], reply('x'));
    await say(kit, '/model codex gpt-a', '/orch iş', '/model sonnet', '/orch iş', '/model şef opus', '/orch iş');
    const models = (id: string) => kit.providers.claude.calls.filter((c) => c.taskId === id).map((c) => c.model);
    expect(models('chief')).toEqual(['opus', 'sonnet', 'opus']);
    expect(models('final')).toEqual(['opus', 'sonnet', 'opus']);
    expect(models('g0')).toEqual(['opus', 'sonnet', 'sonnet']); // şef kendine düşen işi kendi oturumunda yapar
    expect(kit.providers.codex.calls.every((c) => c.model === 'gpt-a')).toBe(true);
    expect(kit.controller.getSnapshot().chief).toBe('claude opus');
  });
  it('geçersiz model hatası oturumu silmez', async () => {
    const kit = await ready();
    await say(kit, 'bir');
    kit.providers.claude.script = fail('model yok', 'unsupported');
    await say(kit, 'iki', 'üç');
    answers(kit);
    await say(kit, 'dört');
    expect(kit.providers.claude.calls.at(-1)!.sessionId).toBe('s1');
  });
});

describe('geçmiş bütçesi', () => {
  const turn = (prompt: string, texts: Partial<Record<ProviderId, string>>, extra: Partial<Turn> = {}): Turn => ({
    at: 1, prompt, mode: 'compare', summary: '',
    tasks: Object.entries(texts).map(([provider, text]) => ({ provider: provider as ProviderId, title: 't', status: 'done', text })), ...extra,
  });
  it('uzun yanıtlarda her ajan görünür, baş ve son korunur', () => {
    const long = (mark: string) => `${mark}-baş ${'x'.repeat(30_000)} ${mark}-son`;
    const { text, note } = historyBlock([turn('soru', { claude: long('A'), codex: long('B'), agy: 'kısa C' })]);
    for (const part of ['A-baş', 'A-son', 'B-baş', 'B-son', 'kısa C', 'soru']) expect(text).toContain(part);
    expect(text.length).toBeLessThan(HISTORY_CHARS + 500);
    expect(note).toContain('2 uzun metin kırpıldı');
  });
  it('sığmayan eski turlar sayılır, ilk istek korunur', () => {
    const { text, note } = historyBlock([turn('AMAÇ', { claude: 'ilk yanıt' }), ...Array.from({ length: 30 }, (_, i) => turn(`s${i}`, { claude: 'y'.repeat(2_000) }))]);
    expect(text).toContain('AMAÇ');
    expect(text).not.toContain('ilk yanıt');
    expect(note).toMatch(/\d+ eski tur atlandı/);
    expect(historyBlock([turn('a', { claude: 'b' })]).note).toBe('');
  });
  it('sentezlenmiş turda yalnız sentez verilir', () => {
    const { text } = historyBlock([turn('q', { codex: 'ham' }, { mode: 'orch', summary: 'SENTEZ', synthesized: true })]);
    expect(text).toContain('SENTEZ');
    expect(text).not.toContain('ham');
  });
});

it('yanıttan JSON ayıklar', () => {
  expect(parseObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  expect(parseObject('yok')).toBeUndefined();
});
