import { afterEach, describe, expect, it } from 'vitest';
import type { AppState, Review } from '../contracts/index.js';
import { emptyComposer } from './composer.js';
import { width } from './text.js';
import { buildScreen, createCache, type Ui } from './screen.js';
import { FakeController, initialState, task } from './testing/fakeController.js';
import { KEY, mount, wait } from './testing/terminal.js';

let open: { unmount(): void }[] = [];
afterEach(() => {
  for (const app of open) app.unmount();
  open = [];
  delete process.env['NO_COLOR'];
});
async function start(controller = new FakeController(), options?: Parameters<typeof mount>[1]) {
  const app = await mount(controller, options);
  open.push(app);
  return { app, controller };
}
const lines = (frame: string) => frame.split('\n');
const fits = (frame: string, columns: number, rows: number) => {
  expect(lines(frame).length).toBeLessThanOrEqual(rows);
  for (const line of lines(frame)) expect(width(line)).toBeLessThanOrEqual(columns);
};
const summary = (n: number) => Array.from({ length: n }, (_, i) => `satır ${i + 1}`).join('\n');

const review = (patch: Partial<Review> = {}): Review => ({
  diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-eski\n+yeni\n',
  diffHash: 'h1',
  files: [{ path: 'src/a.ts', kind: 'changed', added: 1, removed: 1 }],
  conflicts: [],
  ...patch,
});

const running = () => new FakeController({
  mode: 'orch', phase: 'running', runStartedAt: Date.now() - 14_000, prompt: 'Giriş akışını incele',
  sentRefs: ['src/auth.ts:10-40', 'src/session.ts', 'README.md'],
  quotas: {
    claude: { windows: [{ label: '5s', usedPercent: 42 }, { label: '7g', usedPercent: 11 }] },
    codex: { windows: [{ label: '5s', usedPercent: 93 }] },
  },
  health: { agy: { available: false, authMode: 'unknown', reason: 'giriş yok' } },
  tasks: [
    task({ id: 'chief', title: 'Plan', status: 'done', startedAt: Date.now() - 12_000, endedAt: Date.now() - 4_000, text: 'Oturum süresi denetlenmiyor.' }),
    task({ id: 'b', provider: 'codex', title: 'Testleri tara', startedAt: Date.now() - 4_000, text: 'session.test.ts okunuyor\n' }),
    task({ id: 'c', status: 'waiting' }),
  ],
});

describe('görünüm', () => {
  it('boş durumda kullanım ipucu', async () => {
    const { app } = await start();
    expect(app.frame()).toContain('Birlikte planla');
    expect(app.frame()).toContain("claude'a yaz");
    fits(app.frame(), 80, 24);
  });
  it('80x24 çalışan durum', async () => {
    const { app } = await start(running());
    const frame = app.frame();
    for (const part of ['Çalışıyor 14sn', 'şef haiku', 'codex 5s %93!', 'agy ✗kapalı', 'gönderilen:', '+1', '✓ Plan 8sn', '● İş 4sn', '○ Birleştirme', 'codex  ● 4sn', 'claude ○']) {
      expect(frame).toContain(part);
    }
    expect(lines(frame)).toHaveLength(24);
    fits(frame, 80, 24);
    if (process.env['SHOW_FRAME']) process.stdout.write(`${frame}\n`);
  });
  it('resize ve 40x12: taşma yok, NO_COLOR', async () => {
    process.env['NO_COLOR'] = '1';
    const controller = running();
    controller.set({ summary: summary(50) });
    const { app } = await start(controller);
    for (const [columns, rows] of [[40, 12], [120, 40], [40, 12], [30, 8]] as const) {
      await app.resize(columns, rows);
      fits(app.frame(), columns, rows);
      expect(app.frame()).toContain('satır 50');
    }
    await app.resize(40, 12);
    expect(app.frame()).toContain('Çalışıyor');
    expect(app.frame()).not.toContain('\x1b');
    await app.resize(10, 5);
    fits(app.frame(), 10, 5);
  });
  it('model çıktısındaki terminal dizilerini temizler', async () => {
    const evil = '\x1b]52;c;ZXZpbA==\x07\x1b[2J\x1b[31mzararsız\x1b[0m\x07\u202e\tson';
    const controller = new FakeController({
      summary: evil, prompt: evil, sentRefs: [evil], message: { level: 'error', text: evil },
      tasks: [task({ title: evil, text: evil, error: evil }), task({ id: 't2', notice: evil })],
    });
    const { app } = await start(controller);
    expect(app.frame()).toContain('zararsız    son');
    expect(app.frame()).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202e]|ZXZp/);
  });
  it('uzun mesaj içerik alanına gider', async () => {
    const help = Array.from({ length: 8 }, (_, i) => `/komut${i}`).join('\n');
    const { app } = await start(new FakeController({ message: { level: 'info', text: help } }));
    expect(app.frame()).toContain('/komut0');
    expect(app.frame()).toContain('/komut7');
  });
});

describe('sohbet akışı', () => {
  const turn = (n: number) => ({
    at: n * 1000, endedAt: n * 1000 + 2000, prompt: `soru ${n}`, mode: 'direct' as const, summary: `yanıt ${n}`,
    tasks: [{ provider: 'codex' as const, title: 't', status: 'done' as const, text: `yanıt ${n}`, tools: 3 }],
  });
  it('önceki turlar yeni turla birlikte sırayla görünür', async () => {
    const { app } = await start(new FakeController({
      history: [turn(1), turn(2)], prompt: 'soru 3', runStartedAt: 5000, phase: 'running',
      tasks: [task({ startedAt: Date.now(), log: ['Read src/a.ts'] })],
    }));
    const frame = app.frame();
    const at = ['› soru 1', 'codex · 2sn · 3 araç', 'yanıt 1', '› soru 2', 'yanıt 2', '› soru 3', 'claude çalışıyor'].map((t) => frame.indexOf(t));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(frame).toContain('Read src/a.ts');
  });
  it('boş girişte ok tuşu eski turlara kaydırır; Ctrl+P eski istemi getirir', async () => {
    const { app } = await start(new FakeController({ history: Array.from({ length: 20 }, (_, i) => turn(i + 1)) }));
    expect(app.frame()).not.toContain('› soru 1\n');
    await app.press(...Array.from({ length: 8 }, () => KEY.pageUp));
    expect(app.frame()).toMatch(/› soru 1\s*\n/);
    await app.press(KEY.down);
    expect(app.frame()).not.toMatch(/› soru 1\s*\n/);
    await app.press('\x10', KEY.enter);
  });
  it('Shift+Tab hedefi sırayla değiştirir, kapalı olanı atlar', async () => {
    const { app, controller } = await start(new FakeController({ target: 'codex', health: { agy: { available: false, authMode: 'unknown' } } }));
    expect(app.frame()).toContain('[codex]');
    await app.press('\x1b[Z');
    controller.set({ mode: 'orch' });
    await app.press('\x1b[Z');
    controller.set({ mode: 'council' });
    await wait(50);
    expect(app.frame()).toContain('[konsey]');
    await app.press('\x1b[Z');
    expect(controller.submitted).toEqual(['/compare', '/konsey', '/claude']);
  });
});

it('bitmiş turda token, cache payı ve öneri sonucu; geçmiş uyarısı görünür', async () => {
  const usage = { input: 200, output: 1_234, cacheRead: 9_700, cacheWrite: 100 };
  const { app } = await start(new FakeController({
    history: [{ at: 0, endedAt: 4_000, prompt: 'eski', mode: 'direct', summary: 'öneri', decision: 'applied', tasks: [{ provider: 'codex', title: 't', status: 'done', text: 'öneri', usage }] }],
    prompt: 'yeni', runStartedAt: 1, summary: 'yanıt', tasks: [task({ status: 'done', text: 'yanıt', endedAt: 2_001, notice: '3 eski tur atlandı' })],
  }));
  expect(app.frame()).toContain('codex · 4sn · 10k girdi (cache %97) · 1,2k çıktı');
  expect(app.frame()).toContain('Değişiklik uygulandı');
  expect(app.frame()).toContain('3 eski tur atlandı');
});

it('/compare: biten yanıt diğerleri beklenmeden sahibiyle okunur', async () => {
  const { app } = await start(new FakeController({
    mode: 'compare', activeMode: 'compare', phase: 'running', prompt: 'soru', runStartedAt: Date.now() - 9_000,
    tasks: [
      task({ id: 'claude', status: 'done', startedAt: Date.now() - 9_000, endedAt: Date.now() - 5_000, text: 'ilk yanıt' }),
      task({ id: 'codex', provider: 'codex', startedAt: Date.now() - 9_000, log: ['cat a.ts'] }),
    ],
  }));
  expect(app.frame()).toMatch(/▎ claude · 4sn\s*\n▎ ilk yanıt/);
  expect(app.frame()).toMatch(/2 codex  ● 9sn +cat a\.ts/);
});

it('uzun iş sırayı kullanıcıya bırakınca zil çalar; kısa işte ve iptalde çalmaz', async () => {
  const run = async (seconds: number, ...keys: string[]) => {
    const { app, controller } = await start(new FakeController({ phase: 'running', runStartedAt: Date.now() - seconds * 1000 }));
    await app.press(...keys);
    controller.set({ phase: 'idle' });
    await wait(50);
    return app.bells();
  };
  expect([await run(60), await run(2), await run(60, KEY.ctrlC)]).toEqual([1, 0, 0]);
});

describe('tamamlama menüsü', () => {
  const skilled = () => new FakeController({
    skills: [{ name: 'graphify', description: 'Bilgi grafı', dir: '', text: '' }], files: ['src/ana.ts', 'src/b.ts'],
  });
  it('/ ile komut ve skill; Enter tamamlar, sonra gönderir', async () => {
    const { app, controller } = await start(skilled());
    await app.press('/gr');
    expect(app.frame()).toContain('Bilgi grafı');
    await app.press(KEY.enter);
    expect(controller.submitted).toEqual([]);
    await app.press('incele', KEY.enter);
    expect(controller.submitted).toEqual(['/graphify incele']);
  });
  it('/effort düzeyi menüden seçilir ve altta görünür', async () => {
    const { app, controller } = await start(new FakeController({ efforts: { claude: 'xhigh' } }));
    expect(app.frame()).toContain('efor xhigh');
    await app.press('/effort codex m');
    expect(app.frame()).toContain('medium');
    await app.press(KEY.down, KEY.enter, KEY.enter);
    expect(controller.submitted).toEqual(['/effort codex max ']);
    controller.set({ mode: 'compare' });
    await wait(50);
    expect(app.frame()).toContain('claude xhigh  codex auto  agy auto');
  });
  it('/model listesinde önce seçili ajanın modelleri; seçim ve gerçek model altta görünür', async () => {
    const { app, controller } = await start(new FakeController({
      target: 'codex', catalog: { claude: [{ id: 'opus' }], codex: [{ id: 'gpt-a', efforts: ['low', 'max'] }] },
      history: [{ at: 0, prompt: 'eski', mode: 'direct', summary: 'y', tasks: [{ provider: 'claude', title: 't', status: 'done', text: 'y', model: 'claude-opus-5-6' }] }],
    }));
    expect(app.frame()).toContain('claude opus-5-6');
    await app.press('/model ');
    const frame = app.frame();
    expect(frame.indexOf('gpt-a')).toBeLessThan(frame.lastIndexOf('opus'));
    expect(frame).toContain('codex · efor low…max');
    await app.press(KEY.down, KEY.enter, KEY.enter);
    expect(controller.submitted).toEqual(['/model gpt-a ']);
    controller.set({ target: 'claude' });
    await wait(50);
    expect(app.frame()).toContain('opus-5-6 · efor auto');
    controller.set({ models: { claude: 'sonnet' } });
    await wait(50);
    expect(app.frame()).toContain('sonnet · efor auto');
  });
  it('@ ile dosya; ok, Tab ve Esc', async () => {
    const { app, controller } = await start(skilled());
    await app.press('bak @s', KEY.down, KEY.tab, KEY.enter);
    expect(controller.submitted).toEqual(['bak @src/b.ts ']);
    await app.press('@an', KEY.esc);
    expect(app.frame()).not.toContain('❯');
    await app.press(KEY.enter);
    expect(controller.submitted.at(-1)).toBe('@an');
  });
});

describe('composer', () => {
  it('Enter gönderir; Ctrl+J, \\+Enter, Shift/Meta+Enter yeni satır', async () => {
    const { app, controller } = await start();
    await app.press('bir', KEY.newline, 'iki\\', KEY.enter, 'üç', '\x1b\r', 'dört');
    expect(controller.submitted).toEqual([]);
    await app.press(KEY.enter);
    expect(controller.submitted).toEqual(['bir\niki\nüç\ndört']);
    expect(app.frame()).toContain("claude'a yaz");
  });
  it('çok satırlı yapıştırma göndermez (bracketed ve düz parça)', async () => {
    const { app, controller } = await start();
    await app.press(KEY.paste('a\r\nb\r\n'), 'c\rd\r');
    expect(controller.submitted).toEqual([]);
    await app.press(KEY.enter);
    expect(controller.submitted).toEqual(['a\nb\nc\nd\n']);
  });
  it('düzenleme tuşları ve geçmiş', async () => {
    const { app, controller } = await start();
    await app.press('dünya', KEY.ctrlA, 'x ', KEY.ctrlE, '!', KEY.backspace, KEY.home, KEY.right, KEY.right, KEY.ctrlU, KEY.end, ' son', KEY.ctrlW, KEY.enter);
    expect(controller.submitted).toEqual(['dünya ']);
    await app.press(KEY.up);
    expect(app.frame()).toContain('› dünya');
  });
  it('aynı parçada gelen tuşlar kaybolmaz; çalışırken göndermez', async () => {
    const { app, controller } = await start(new FakeController({ phase: 'running' }));
    await app.press(`ab${KEY.left}${KEY.left}`, 'z', KEY.enter);
    expect(controller.submitted).toEqual([]);
    expect(app.frame()).toContain('Çalışma sürüyor');
    expect(app.frame()).toContain('› zab');
  });
  it('uzun girişte yükseklik sınırlı', async () => {
    const { app } = await start();
    await app.press(KEY.paste(summary(100)));
    fits(app.frame(), 80, 24);
    expect(app.frame()).toContain('giriş +94');
    expect(app.frame()).toContain('satır 100');
  });
  it('/quit çıkar', async () => {
    const { app, controller } = await start();
    await app.press('/quit', KEY.enter);
    expect(app.exits).toHaveLength(1);
    expect(controller.submitted).toEqual([]);
  });
});

describe('odak ve kaydırma', () => {
  it('rakam yalnız gezinmede ajan açar, Esc geri', async () => {
    const { app } = await start(running());
    await app.press('1');
    expect(app.frame()).not.toContain('Esc geri');
    await app.press(KEY.backspace, KEY.tab, '2');
    expect(app.frame()).toContain('2 · codex · Testleri tara');
    await app.press(KEY.esc);
    expect(app.frame()).not.toContain('2 · codex · Testleri tara');
    expect(app.frame()).toContain('GEZİNME');
    await app.press(KEY.esc, 'q');
    expect(app.frame()).toContain('› q');
  });
  it('PgUp takibi durdurur, End geri açar', async () => {
    const controller = new FakeController({ summary: summary(200), phase: 'running' });
    const { app } = await start(controller);
    expect(app.frame()).toContain('satır 200');
    await app.press(KEY.pageUp);
    expect(app.frame()).not.toContain('satır 200');
    const before = app.frame();
    controller.set({ summary: `${summary(200)}\nyeni son` });
    await wait();
    expect(app.frame()).not.toContain('yeni son');
    expect(lines(app.frame()).slice(3, 10)).toEqual(lines(before).slice(3, 10));
    await app.press(KEY.end);
    expect(app.frame()).toContain('yeni son');
    controller.set({ summary: `${summary(200)}\nyeni son\ndaha yeni` });
    await wait();
    expect(app.frame()).toContain('daha yeni');
  });
  it('giriş doluyken End imleç içindir', async () => {
    const { app } = await start(new FakeController({ summary: summary(200) }));
    await app.press('ab', KEY.pageUp, KEY.home, KEY.end, 'c');
    expect(app.frame()).toContain('› abc');
    expect(app.frame()).not.toContain('satır 200');
  });
});

describe('inceleme', () => {
  const reviewing = (patch?: Partial<Review>) => new FakeController({ phase: 'review', review: review(patch) });

  it('diff, dosya sayıları; y gösterilen hash ile onaylar, bir kez', async () => {
    const { app, controller } = await start(reviewing());
    for (const part of ['src/a.ts  +1 -1', '-eski', '+yeni', 'y uygula']) expect(app.frame()).toContain(part);
    await app.press('x', KEY.paste('y'), 'yy', '\x1by');
    expect(controller.approved).toEqual([]);
    await app.press('y', 'y');
    expect(controller.approved).toEqual(['h1']);
    controller.set({ phase: 'idle', review: undefined } as never);
    await wait();
    expect(app.frame()).toContain("claude'a yaz"); // composer tuş almamıştı
  });
  it('çok dosyada satır numarası, ←/→ dosya atlar; açık bulgu çubukta sayılır', async () => {
    const file = (name: string) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -7,1 +7,30 @@\n${Array.from({ length: 30 }, (_, i) => `+${name} ${i + 1}`).join('\n')}\n-eski\n`;
    const { app } = await start(new FakeController({
      phase: 'review', activeMode: 'council', summary: 'Bağımsız denetimin bulguları:\n- a.ts: sınır eksik\n\nözet',
      review: review({ diff: file('a.ts') + file('b.ts'), files: [{ path: 'a.ts', kind: 'changed', added: 30, removed: 1 }, { path: 'b.ts', kind: 'new', added: 30, removed: 1 }] }),
    }));
    expect(app.frame()).toContain('1 denetim bulgusu');
    expect(app.frame()).toContain('• a.ts: sınır eksik');
    await app.press(KEY.right, KEY.right);
    expect(lines(app.frame())[2]).toMatch(/^b\.ts \(yeni\)\s*$/);
    expect(app.frame()).toContain(' 7 +b.ts 1');
    await app.press(KEY.left);
    expect(lines(app.frame())[2]).toMatch(/^a\.ts\s*$/);
  });
  it('n ve Esc reddeder', async () => {
    for (const key of ['n', KEY.esc]) {
      const { app, controller } = await start(reviewing());
      await app.press(key);
      expect([controller.rejected, controller.approved.length]).toEqual([1, 0]);
    }
  });
  it('d ile düzeltme notu yazılır; Esc diff\'e döner, yazılmış taslak kaybolmaz', async () => {
    const controller = new FakeController({ phase: 'running' });
    const { app } = await start(controller);
    await app.press('taslak');
    controller.set({ phase: 'review', review: review() });
    await wait(50);
    await app.press('d', 'y n', KEY.esc);
    expect(app.frame()).toContain('d düzelt');
    await app.press('d', KEY.enter, 'eşiği 0 yap', KEY.enter);
    expect([controller.revisions, controller.approved, controller.rejected]).toEqual([['eşiği 0 yap'], [], 0]);
    controller.set({ phase: 'idle', review: undefined } as never);
    await wait(50);
    expect(app.frame()).toContain('› taslak');
  });
  it('çakışma varsa y kapalı', async () => {
    const { app, controller } = await start(reviewing({ conflicts: [{ path: 'src/a.ts', reason: 'örtüşme' }] }));
    expect(app.frame()).toContain('ÇAKIŞMA src/a.ts: örtüşme');
    expect(app.frame()).not.toContain('y uygula');
    await app.press('y');
    expect(controller.approved).toEqual([]);
    await app.press('n');
    expect(controller.rejected).toBe(1);
  });
  it('ekran açılır açılmaz gelen y yok sayılır', async () => {
    const { app, controller } = await start(reviewing(), { reviewArmMs: 10_000 });
    await app.press('y');
    expect(controller.approved).toEqual([]);
  });
  it('uzun diffte baştan başlar; End ve PgUp kaydırır', async () => {
    const body = Array.from({ length: 100 }, (_, i) => `+ek ${i + 1}`).join('\n');
    const { app } = await start(reviewing({ diff: `@@ -0,0 +1,100 @@\n${body}\n` }));
    expect(app.frame()).toContain('+ek 1');
    await app.press(KEY.end);
    expect(app.frame()).toContain('+ek 100');
    await app.press(KEY.pageUp);
    expect(app.frame()).not.toContain('+ek 100');
  });
});

describe('konsey', () => {
  const PLAN = '# Oturum süresi\n\n- **görev 1** denetim ekle';
  const approval = (questions = 0, patch: Partial<AppState> = {}) => new FakeController({
    mode: 'council', activeMode: 'council', phase: 'approval', runStartedAt: Date.now() - 5_000, prompt: 'süreyi denetle',
    plan: { text: PLAN, questions }, ...patch,
  });

  it('plan ve ipucu görünür; boş Enter onaylar; süre akmaz', async () => {
    const { app, controller } = await start(approval(0, { tasks: [task({ status: 'done', startedAt: Date.now() - 5_000, endedAt: Date.now() - 1_900 })] }));
    for (const part of ['Plan onayı bekliyor 3sn', 'konsey (şef haiku)', '• görev 1 denetim ekle', 'Enter onayla · yazıp Enter: düzelt']) {
      expect(app.frame()).toContain(part);
    }
    await app.press(KEY.enter);
    expect(controller.planAnswers).toEqual(['']);
    expect(controller.submitted).toEqual([]);
    fits(app.frame(), 80, 24);
  });
  it('plan yeni geldiyse boş Enter yok sayılır; not ve komut hemen gider', async () => {
    const { app, controller } = await start(approval(), { reviewArmMs: 10_000 });
    await app.press(KEY.enter);
    expect(controller.planAnswers).toEqual([]);
    await app.press('testi de ekle', KEY.enter);
    await app.press('/onay', KEY.enter);
    expect(controller.planAnswers).toEqual(['testi de ekle']);
    expect(controller.submitted).toEqual(['/onay']);
    expect(app.frame()).toContain('› Düzeltme notu');
  });
  it('süre dolunca boş Enter onaylar; yanıttan sonra yeniden kurulur', async () => {
    const { app, controller } = await start(approval(), { reviewArmMs: 300 });
    await wait(320);
    await app.press(KEY.enter, KEY.enter);
    expect(controller.planAnswers).toEqual(['']);
  });
  it('yapıştırma ve yalnız boşluk onaylamaz, göndermez', async () => {
    const { app, controller } = await start(approval());
    await app.press(KEY.paste('\n\n'), KEY.enter);
    await app.press(KEY.paste('a\nb\n'), 'c\rd\r');
    expect(controller.planAnswers).toEqual([]);
    await app.press(KEY.enter);
    expect(controller.planAnswers).toEqual(['a\nb\nc\nd\n']);
  });
  it('ajan ayrıntısı açıkken boş Enter onaylamaz', async () => {
    const { app, controller } = await start(approval(0, { tasks: [task({ status: 'done' }), task({ id: 't2', status: 'done' })] }));
    await app.press(KEY.tab, '1', KEY.tab, KEY.enter);
    expect(app.frame()).toContain('Esc geri');
    expect(controller.planAnswers).toEqual([]);
    await app.press(KEY.esc, KEY.enter);
    expect(controller.planAnswers).toEqual(['']);
  });
  it('uzun plan baştan başlar, kayar; yeni plan yine baştan', async () => {
    const controller = approval(0, { plan: { text: summary(100), questions: 0 } });
    const { app } = await start(controller);
    expect(app.frame()).toMatch(/satır 1\s*\n/);
    await app.press(KEY.end);
    expect(app.frame()).toContain('satır 100');
    controller.set({ plan: { text: `yeni plan\n${summary(100)}`, questions: 0 } });
    await wait();
    expect(app.frame()).toContain('yeni plan');
    expect(app.frame()).not.toContain('satır 100');
  });
  it('sorulu planda ipucu; dar terminalde taşma yok', async () => {
    const tasks = ['claude', 'codex', 'agy'].map((id) => task({ id, provider: id as 'claude', status: 'done' }));
    const { app } = await start(approval(2, { tasks, sentRefs: ['src/a.ts'], plan: { text: summary(40), questions: 2 } }));
    expect(app.frame()).toContain('2 soru var: yanıtla ve Enter · /onay yine de onayla');
    for (const [columns, rows] of [[60, 16], [40, 12], [30, 8]] as const) {
      await app.resize(columns, rows);
      fits(app.frame(), columns, rows);
      expect(app.frame()).toContain('2 soru var');
      expect(app.frame()).toContain('satır 1');
    }
    await app.resize(60, 16);
    expect(app.frame()).toContain('vazgeç');
    expect(app.frame()).toMatch(/\[konsey\] +claude auto  codex auto  agy yedek/);
    await app.press('/');
    fits(app.frame(), 60, 16);
  });
  it('proposing: yalnız /devam gider', async () => {
    const { app, controller } = await start(new FakeController({ mode: 'council', activeMode: 'council', phase: 'proposing', tasks: [task({ id: 'A' }), task({ id: 'B', provider: 'codex' })] }));
    expect(app.frame()).toContain('Öneriler yazılıyor');
    expect(app.frame()).not.toContain('/devam'); // hazır öneri yokken işe yaramaz
    controller.set({ tasks: [task({ id: 'A' }), task({ id: 'B', provider: 'codex', status: 'done' })] });
    await wait(50);
    expect(app.frame()).toContain('codex hazır · /devam');
    await app.press('başka iş', KEY.enter);
    expect(app.frame()).toContain('Çalışma sürüyor');
    expect(controller.submitted).toEqual([]);
    await app.press(KEY.ctrlU, KEY.enter, '/devam', KEY.enter);
    expect(controller.submitted).toEqual(['/devam']);
    expect(controller.planAnswers).toEqual([]);
  });
  it('footer açık üyelerin gerçek ayarını gösterir', async () => {
    const controller = new FakeController({
      mode: 'council', models: { claude: 'opus', codex: 'gpt-a' }, efforts: { codex: 'low', chief: 'max' },
      council: { codex: { model: 'gpt-b', effort: 'max' } },
    });
    const { app } = await start(controller, { columns: 100 });
    expect(app.frame()).toContain('claude opus  codex gpt-b max  agy yedek');
    controller.set({ council: { codex: { off: true }, claude: { effort: 'high' }, agy: { off: false } } });
    await wait(50);
    expect(app.frame()).toContain('claude opus high  agy auto');
  });
  it('/konsey menüsü: üye, model, efor; serbest metinde menü yok', async () => {
    const { app, controller } = await start(new FakeController({
      catalog: { codex: [{ id: 'gpt-a', efforts: ['low', 'max'] }] },
    }));
    await app.press('/konsey ');
    for (const part of ['❯ claude', 'codex', 'agy']) expect(app.frame()).toContain(part);
    await app.press(KEY.down, KEY.enter);
    for (const part of ['› /konsey codex', 'gpt-a', 'medium', 'auto']) expect(app.frame()).toContain(part);
    await app.press(KEY.enter);
    expect(app.frame()).toContain('Enter eforsuz gönderir');
    await app.press(KEY.down, KEY.enter, KEY.enter);
    expect(controller.submitted).toEqual(['/konsey codex gpt-a max ']);
    await app.press('/konsey codex gpt-a ', KEY.enter);
    expect(controller.submitted.at(-1)).toBe('/konsey codex gpt-a ');
    await app.press('/konsey codex kap', KEY.enter, KEY.enter);
    expect(controller.submitted.at(-1)).toBe('/konsey codex kapalı ');
    for (const text of ['/konsey şunu yap', '/konsey codex testlerini düzelt']) {
      await app.press(text);
      expect(app.frame()).not.toContain('❯');
      await app.press(KEY.enter);
      expect(controller.submitted.at(-1)).toBe(text);
    }
    await app.press('/effort şef m');
    expect(app.frame()).toContain('❯ medium');
  });
  it('biten turda plan tek satır kalır (durum ve geçmiş)', async () => {
    const { app } = await start(new FakeController({
      history: [{ at: 0, prompt: 'eski', mode: 'council', summary: 'eski yanıt', plan: '## Eski hedef\nayrıntı', tasks: [] }],
      mode: 'council', activeMode: 'council', prompt: 'yeni', summary: 'yeni yanıt', plan: { text: PLAN, questions: 0 },
    }));
    const frame = app.frame();
    const at = ['Plan: Eski hedef', 'eski yanıt', 'Plan: Oturum süresi', 'yeni yanıt'].map((t) => frame.indexOf(t));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(frame).not.toContain('görev 1');
  });
  it('incelemede özet diffin üstünde; y güvenliği sürer', async () => {
    const controller = new FakeController({ phase: 'review', activeMode: 'council', summary: 'UYARI: test eksik', review: review() });
    const { app } = await start(controller);
    expect(app.frame().indexOf('UYARI: test eksik')).toBeGreaterThanOrEqual(0);
    expect(app.frame().indexOf('UYARI: test eksik')).toBeLessThan(app.frame().indexOf('+yeni'));
    await app.press(KEY.paste('y'), 'y');
    expect(controller.approved).toEqual(['h1']);
    await app.resize(60, 16);
    fits(app.frame(), 60, 16);
  });
});

describe('Ctrl+C', () => {
  it('iş çalışıyorsa iptal eder, çıkmaz', async () => {
    const { app, controller } = await start(new FakeController({ phase: 'running' }));
    await app.press(KEY.ctrlC, KEY.ctrlC);
    expect([controller.cancelled, app.exits.length]).toEqual([2, 0]);
  });
  it('boşta ilk basış uyarır, 2 sn içinde ikincisi çıkar', async () => {
    const { app, controller } = await start();
    await app.press(KEY.ctrlC);
    expect(app.frame()).toContain('tekrar Ctrl+C');
    expect(app.exits).toHaveLength(0);
    await app.press(KEY.ctrlC);
    expect(app.exits).toHaveLength(1);
    expect(controller.cancelled).toBe(0);
  });
  it('2 sn sonra onay düşer', async () => {
    const { app } = await start();
    await app.press(KEY.ctrlC);
    await wait(2100);
    expect(app.frame()).not.toContain('tekrar Ctrl+C');
    await app.press(KEY.ctrlC);
    expect(app.exits).toHaveLength(0);
  });
});

describe('performans', () => {
  it('10.000 satırda kaydırma ve akış karesi < 16 ms', () => {
    const text = Array.from({ length: 10_000 }, (_, i) => `- **${i}** Türkçe uzunca bir satır: ığüşöç ${'kelime '.repeat(12)}`).join('\n');
    const state = initialState({ summary: text, phase: 'running', runStartedAt: 1, tasks: [task()] });
    const ui: Ui = { focus: 'input', detail: null, scroll: null, composer: emptyComposer, notice: null, menu: { index: 0, closed: null }, fixing: null };
    const cache = createCache();
    const size = { columns: 80, rows: 24 };
    const first = buildScreen(state, ui, size, 2, cache);
    expect(first.view.total).toBeGreaterThanOrEqual(20_000);
    const time = (frame: (i: number) => void) => {
      const times = Array.from({ length: 30 }, (_, i) => {
        const t = performance.now();
        frame(i);
        return performance.now() - t;
      }).sort((a, b) => a - b);
      return times[27]!; // p90: GC sıçramaları hariç
    };
    expect(time((i) => {
      ui.scroll = { key: first.view.key, top: i * 500, follow: false };
      buildScreen(state, ui, size, 2, cache);
    })).toBeLessThan(16);
    ui.scroll = null;
    let grown = text;
    expect(time((i) => {
      grown += i % 5 ? ' parça' : '\nyeni';
      buildScreen({ ...state, summary: grown }, ui, size, 2, cache);
    })).toBeLessThan(16);
  });
});
