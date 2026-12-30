import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppState, TaskView } from '../contracts/index.js';
import { COMMANDS } from '../core/commands.js';
import { FakeController, task } from '../ui/testing/fakeController.js';
import { MAX_LINE, runBridge } from './index.js';

type Line = {
  hello?: { protocol: number; commands: unknown }; patch?: Record<string, any>; error?: string;
  tasks?: { id: string; set?: Record<string, unknown>; append?: string }[]; summaryAppend?: string;
};

/** Uygulamanın yapacağı gibi: patch, sonra tasks, sonra summaryAppend. */
function apply(state: Record<string, any>, line: Line): void {
  for (const [key, value] of Object.entries(line.patch ?? {})) {
    if (value === null) delete state[key];
    else state[key] = value;
  }
  for (const delta of line.tasks ?? []) {
    const target = state.tasks.find((t: TaskView) => t.id === delta.id);
    for (const [key, value] of Object.entries(delta.set ?? {})) {
      if (value === null) delete target[key];
      else target[key] = value;
    }
    target.text += delta.append ?? '';
  }
  state.summary += line.summaryAppend ?? '';
}

/** Okuyucu yavaş: release çağrılana kadar satır bitmez. */
function slow() {
  const chunks: string[] = [];
  let release: (() => void) | undefined;
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, done) {
      chunks.push(String(chunk));
      release = done;
    },
  });
  return { output, chunks, release: () => { const done = release; release = undefined; done?.(); } };
}

function setup(patch: Partial<AppState> = {}, output: Writable = new PassThrough()) {
  const controller = new FakeController(patch);
  const input = new PassThrough();
  const written: string[] = [];
  if (output instanceof PassThrough) output.setEncoding('utf8').on('data', (chunk: string) => written.push(chunk));
  const onQuit = vi.fn();
  runBridge({ controller, input, output, onQuit });
  const lines = (): Line[] => written.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Line);
  const send = async (data: string | Buffer) => {
    input.write(data);
    await vi.advanceTimersByTimeAsync(1);
  };
  return { controller, input, output, onQuit, written, lines, send };
}
/** Çekirdek gibi: eski anlık görüntü değişmeden alan silinir. */
function unsetMessage(controller: FakeController): void {
  const { message: _, ...rest } = controller.state;
  controller.state = rest;
  controller.set({});
}
const action = (value: object) => `${JSON.stringify(value)}\n`;
const wait = (ms = 100) => vi.advanceTimersByTimeAsync(ms);

vi.useFakeTimers();
afterEach(() => { vi.clearAllTimers(); });

describe('durum akışı', () => {
  it('ilk satır hello ve bütün durum; skill gövdesi gitmez', async () => {
    const { controller, written, lines } = setup({ skills: [{ name: 's', description: 'a', dir: '/gizli', text: 'GÖVDE' }] });
    await wait();
    expect(written.join('').endsWith('\n')).toBe(true);
    const first = lines()[0]!;
    expect(first.hello).toEqual({ protocol: 1, commands: COMMANDS });
    expect(Object.keys(first.patch!).sort()).toEqual(Object.keys(controller.state).sort());
    expect(first.patch!.skills).toEqual([{ name: 's', description: 'a' }]);
    controller.set({ skills: [{ name: 't', description: 'b', dir: '/gizli', text: 'GÖVDE' }] });
    await wait();
    expect(lines()[1]).toEqual({ patch: { skills: [{ name: 't', description: 'b' }] } });
    expect(written.join('')).not.toMatch(/GÖVDE|gizli/);
  });
  it('yalnız değişen alanı yazar; silinen alan null olur; değişiklik yoksa satır yok', async () => {
    const { controller, lines } = setup({ message: { level: 'info', text: 'm' }, tasks: [task()] });
    await wait();
    controller.set({ mode: 'orch' });
    await wait();
    unsetMessage(controller);
    await wait();
    controller.set({ tasks: [task()] }); // yeni referans, aynı içerik
    await wait();
    expect(lines().slice(1)).toEqual([{ patch: { mode: 'orch' } }, { patch: { message: null } }]);
  });
  it('100 ms içindekiler birleşir ve son durum gelir', async () => {
    const { controller, lines } = setup();
    await wait();
    controller.set({ summary: 'a' });
    controller.set({ summary: 'ab' });
    controller.set({ tasks: [task()] });
    controller.set({ summary: 'abc' });
    await wait(1);
    expect(lines()).toHaveLength(2);
    await wait(98);
    expect(lines()).toHaveLength(2);
    await wait(2);
    expect(lines()[2]).toEqual({ patch: { tasks: [task()] }, summaryAppend: 'bc' });
  });
  it('aynı görev listesinde yalnız değişen görevin farkı gider', async () => {
    const tasks = [task({ id: 'a', text: 'bir', notice: 'n' }), task({ id: 'b', text: 'x' })];
    const { controller, lines } = setup({ tasks });
    await wait();
    const { notice: _, ...first } = tasks[0]!;
    controller.set({ tasks: [{ ...first, text: 'bir iki', status: 'done' }, tasks[1]!] });
    await wait();
    controller.set({ tasks: [{ ...first, text: 'yeni', status: 'done' }, tasks[1]!] });
    await wait();
    expect(lines().slice(1)).toEqual([
      { patch: {}, tasks: [{ id: 'a', set: { status: 'done', notice: null }, append: ' iki' }] },
      { patch: {}, tasks: [{ id: 'a', set: { text: 'yeni' } }] },
    ]);
    controller.set({ tasks: [tasks[1]!, tasks[0]!] });
    await wait();
    expect(lines().at(-1)).toEqual({ patch: { tasks: [tasks[1], tasks[0]] } });
  });
  it('500 KB metne küçük ek 1 KB altında satır üretir', async () => {
    const text = 'a'.repeat(500_000);
    const { controller, written } = setup({ tasks: [task({ text })], summary: text });
    await wait();
    const before = written.join('').length;
    controller.set({ tasks: [task({ text: `${text} ek` })], summary: `${text} ek` });
    await wait();
    const line = written.join('').slice(before);
    expect(line.length).toBeLessThan(1024);
    expect(JSON.parse(line)).toEqual({ patch: {}, tasks: [{ id: 't1', append: ' ek' }], summaryAppend: ' ek' });
  });
  it('bölünmüş vekil çifti eşi gelince bütün gider; kesik başlık satırı bozmaz', async () => {
    const { controller, written, lines } = setup({ tasks: [task()] });
    await wait();
    const [high, low] = ['🙂'[0]!, '🙂'[1]!];
    controller.set({ tasks: [task({ text: `a${high}` })], summary: high });
    await wait();
    controller.set({ tasks: [task({ text: `a${high}${low}` })], summary: `${high}${low}` });
    await wait();
    expect(lines().slice(1)).toEqual([
      { patch: {}, tasks: [{ id: 't1', append: 'a' }] },
      { patch: {}, tasks: [{ id: 't1', append: '🙂' }], summaryAppend: '🙂' },
    ]);
    controller.set({ prompt: `kesik ${high}`, summary: '\\ud800 kaynak kodu' });
    await wait();
    expect(lines().at(-1)!.patch).toEqual({ prompt: 'kesik �', summary: '\\ud800 kaynak kodu' });
    expect(written.join('')).not.toMatch(/(?<!\\)\\ud[89a-f]/);
  });
  it('rastgele durum dizisinde istemci aynı duruma varır (yavaş okuyucu dahil)', async () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      let n = seed;
      const random = (limit: number) => (n = (n * 48271) % 2147483647) % limit;
      const pick = <T>(items: readonly T[]): T => items[random(items.length)]!;
      const { output, chunks, release } = slow();
      const { controller } = setup({}, output);
      const piece = () => pick(['a', 'bc ', '\n', '"\\', 'ğ', '🙂'[0]!, '🙂'[1]!, '🙂']);
      const edit = (t: TaskView): TaskView => {
        switch (random(6)) {
          case 0: return { ...t, text: piece() };
          case 1: return { ...t, status: pick(['running', 'done', 'error'] as const), endedAt: random(100) };
          case 2: return { ...t, log: [...(t.log ?? []), piece()].slice(-3), logAt: [...(t.logAt ?? []), random(100)].slice(-3) };
          case 3: { const { log: _l, logAt: _a, endedAt: _e, ...rest } = t; return rest; }
          default: return { ...t, text: t.text + piece() };
        }
      };
      for (let step = 0; step < 400; step++) {
        const { tasks, summary } = controller.state;
        switch (random(10)) {
          case 0: controller.set({ tasks: [...tasks, task({ id: `t${step}`, text: piece() })].slice(-4) }); break;
          case 1: controller.set({ tasks: pick([[], [...tasks].reverse(), tasks.slice(1), [task()]]) }); break;
          case 2: controller.set({ summary: pick(['', piece()]) }); break;
          case 3: controller.set({ summary: summary + piece() }); break;
          case 4:
            if (controller.state.message) unsetMessage(controller);
            else controller.set({ message: { level: 'info', text: piece() } });
            break;
          default: controller.set({ tasks: tasks.map((t) => (random(2) ? edit(t) : t)), summary: summary + (random(3) ? '' : piece()) });
        }
        if (random(3) === 0) release();
        await wait(random(80));
      }
      // Yarım kalan vekiller tamamlanır; son durum iyi biçimli olsun.
      const close = (text: string) => `${text}son`;
      controller.set({ tasks: controller.state.tasks.map((t) => ({ ...t, text: close(t.text) })), summary: close(controller.state.summary) });
      for (let i = 0; i < 5; i++) {
        release();
        await wait();
      }
      const client: Record<string, any> = {};
      for (const chunk of chunks) apply(client, JSON.parse(chunk) as Line);
      // Eşsiz vekiller satırda U+FFFD olur.
      const expected = JSON.parse(JSON.stringify(controller.getSnapshot()).replace(/(?<!\\)((?:\\\\)*)\\ud[89a-f][0-9a-f]{2}/g, '$1\\ufffd'));
      expect(client).toEqual(expected);
      expect(chunks.length).toBeGreaterThan(20);
    }
  });
  it('okuyucu yavaşken satır birikmez; drain sonrası birleşik son durum gelir', async () => {
    const { output, chunks, release } = slow();
    const { controller, send } = setup({}, output);
    const first = output.writableLength;
    for (let i = 1; i <= 50; i++) {
      controller.set({ summary: 'a'.repeat(i) });
      await send('bozuk\n');
      await wait(200);
    }
    expect(chunks).toHaveLength(1);
    expect(output.writableLength).toBe(first);
    release();
    await wait();
    release();
    await wait();
    expect(chunks.slice(1).map((c) => JSON.parse(c))).toEqual([{ error: 'Geçersiz JSON' }, { patch: {}, summaryAppend: 'a'.repeat(50) }]);
  });
});

describe('eylemler', () => {
  it('her eylem kendi metodunu çağırır', async () => {
    const { controller, send, onQuit } = setup();
    await send([
      { type: 'submit', text: 'merhaba' }, { type: 'cancel' }, { type: 'answerPlan', note: 'not' },
      { type: 'approve', hash: 'D1' }, { type: 'reject' },
    ].map(action).join(''));
    expect(controller).toMatchObject({ submitted: ['merhaba'], cancelled: 1, planAnswers: ['not'], approved: ['D1'], rejected: 1 });
    expect(onQuit).not.toHaveBeenCalled();
  });
  it('bozuk satır hata yazdırır, içeriği tekrarlamaz ve süreç sürer', async () => {
    const { controller, send, lines } = setup();
    await send('SIR{\n\n{"type":"SIR"}\n{"type":"submit","text":5}\n{"type":"cancel","SIR":1}\nnull\n');
    await send(action({ type: 'submit', text: 'sonra' }));
    const errors = lines().filter((l) => l.error);
    expect(errors).toHaveLength(5);
    expect(JSON.stringify(errors)).not.toContain('SIR');
    expect(controller.submitted).toEqual(['sonra']);
  });
  it('çok büyük satır bir kez bildirilir ve sonraki satır işlenir', async () => {
    const { controller, send, lines } = setup();
    await send('x'.repeat(MAX_LINE + 1));
    await send('x'.repeat(MAX_LINE + 1));
    await send(`xxx\n${action({ type: 'submit', text: 'bir' })}`);
    await send(`${'y'.repeat(MAX_LINE + 1)}\n${action({ type: 'submit', text: 'iki' })}`);
    expect(lines().filter((l) => l.error)).toEqual([{ error: 'Satır çok uzun' }, { error: 'Satır çok uzun' }]);
    expect(controller.submitted).toEqual(['bir', 'iki']);
  });
  it('parça sınırında bölünen UTF-8 bozulmaz', async () => {
    const { controller, send } = setup();
    const bytes = Buffer.from(action({ type: 'submit', text: 'şığ €🙂' }));
    for (const byte of bytes) await send(Buffer.from([byte]));
    expect(controller.submitted).toEqual(['şığ €🙂']);
  });
});

describe('kapanış', () => {
  it('stdin sonu bir kez onQuit çağırır ve yazma durur', async () => {
    const { controller, input, onQuit, lines } = setup();
    input.end('{"type":"submit","text":"yarım"}');
    await wait();
    expect(onQuit).toHaveBeenCalledTimes(1);
    controller.set({ summary: 'geç' });
    await wait();
    expect(lines()).toHaveLength(1);
    expect(controller.submitted).toEqual([]);
  });
  it.each([{ type: 'quit' }, { type: 'submit', text: ' /quit ' }])('%o kapatır, sonrakiler işlenmez', async (value) => {
    const { controller, send, onQuit } = setup();
    await send(action(value) + action({ type: 'submit', text: 'sonra' }));
    expect(onQuit).toHaveBeenCalledTimes(1);
    expect(controller.submitted).toEqual([]);
  });
  it('EPIPE çökme üretmez, kapatır', () => {
    const { output, onQuit } = setup();
    output.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    output.emit('error', new Error('yine'));
    expect(onQuit).toHaveBeenCalledTimes(1);
  });
});
