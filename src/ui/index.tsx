/**
 * Ink arayüzü. render() seçenekleri: `exitOnCtrlC: false` (zorunlu; Ctrl+C burada yönetilir),
 * `alternateScreen: true`, Shift+Enter için `kittyKeyboard: { mode: 'auto' }`.
 */
import { Box, Text, useCursor, useInput, usePaste, useStdout, useWindowSize, type Key } from 'ink';
import { useCallback, useEffect, useReducer, useRef, useSyncExternalStore } from 'react';
import type { Controller } from '../contracts/index.js';
import { scrollBy, visibleTop } from './buffer.js';
import { composerReducer, emptyComposer, submitComposer, type ComposerAction } from './composer.js';
import { acceptMenu } from './menu.js';
import { isBusy, isWorking, nextTarget, type Line, type Tone } from './format.js';
import { buildScreen, composerWidth, createCache, isReviewing, pasteText, type Screen, type Ui } from './screen.js';

export interface AppProps {
  controller: Controller;
  onExit: () => void;
  /** İnceleme açıldıktan sonra `y`, plan geldikten sonra boş Enter bu süre yok sayılır (yazarken kazara onay olmasın). */
  reviewArmMs?: number;
}

const EXIT_WINDOW_MS = 2000;
/** Bundan uzun süren işte sıra kullanıcıya gelince terminal zili çalar: başka pencerede beklenebilsin. */
const BELL_MS = 20_000;
/** Ajan renkleri açık ve koyu zeminde yaklaşık 4:1 karşıtlık verir; durum renkleri terminalin temasından gelir. */
const COLORS: Record<Tone, string> = {
  claude: '#C8643F', codex: '#2F83D6', agy: '#B25FC4', code: 'cyan', warn: 'yellow', error: 'red', ok: 'green',
};

function ScreenLine({ line, color }: { line: Line; color: boolean }) {
  if (!line.some((s) => s.text)) return <Text> </Text>;
  return (
    <Text wrap="truncate">
      {line.map((s, i) => (
        <Text key={i} bold={s.bold ?? false} dimColor={s.dim ?? false} {...(color && s.tone ? { color: COLORS[s.tone] } : {})}>
          {s.text}
        </Text>
      ))}
    </Text>
  );
}

export function App({ controller, onExit, reviewArmMs = 400 }: AppProps) {
  const subscribe = useCallback((fn: () => void) => controller.subscribe(fn), [controller]);
  const state = useSyncExternalStore(subscribe, () => controller.getSnapshot());
  const size = useWindowSize();
  const [, redraw] = useReducer((n: number) => n + 1, 0);

  // Arayüz durumu ref'te: aynı stdin parçasındaki ardışık tuşlar güncel durumu görür.
  const ui = useRef<Ui>({
    focus: 'input', detail: null, scroll: null, notice: null, menu: { index: 0, closed: null }, fixing: null,
    composer: { ...emptyComposer, history: state.history.map((t) => t.prompt).slice(-100) },
  }).current;
  const cache = useRef(createCache()).current;
  const screen = useRef<Screen>(null as unknown as Screen);
  screen.current = buildScreen(state, ui, size, Date.now(), cache);
  const { setCursorPosition } = useCursor();
  setCursorPosition(screen.current.cursor);

  // Süre sayacı yalnız iş sürerken.
  const ticking = isWorking(state.phase) || state.tasks.some((t) => t.status === 'running');
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(redraw, 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  /** Düzeltme notu kutusunu kapatır, önceki taslağı geri koyar. */
  const stopFixing = () => {
    if (!ui.fixing) return;
    ui.composer = { ...ui.fixing, history: ui.composer.history };
    ui.fixing = null;
    redraw();
  };

  // Ekrana gerçekten çizilmiş inceleme; yalnız o onaylanabilir.
  const shown = useRef<{ hash: string; at: number; answered: boolean } | null>(null);
  const reviewHash = state.phase === 'review' ? state.review?.diffHash : undefined;
  useEffect(() => {
    shown.current = reviewHash === undefined ? null : { hash: reviewHash, at: Date.now(), answered: false };
    stopFixing();
  }, [reviewHash]);

  // Yeni plan açık ajan ayrıntısının arkasında kalmasın.
  const approving = state.phase === 'approval';
  useEffect(() => {
    if (!approving || ui.detail === null) return;
    ui.detail = null;
    redraw();
  }, [approving]);
  // Ekrana gerçekten çizilmiş plan; yalnız o boş Enter ile onaylanabilir.
  const drawnPlan = screen.current.view.key.startsWith('plan:') ? state.plan : undefined;
  const planShown = useRef<{ plan: typeof drawnPlan; at: number } | null>(null);
  useEffect(() => {
    planShown.current = drawnPlan ? { plan: drawnPlan, at: Date.now() } : null;
  }, [drawnPlan]);

  const { stdout } = useStdout();
  const wasWorking = useRef(false);
  const cancelled = useRef(false);
  const working = isWorking(state.phase);
  useEffect(() => {
    const finished = wasWorking.current && !working;
    wasWorking.current = working;
    // İptali kullanıcı kendisi yaptı; haber vermeye gerek yok.
    if (finished && !cancelled.current && Date.now() - (state.runStartedAt ?? Date.now()) >= BELL_MS) stdout.write('\x07');
    cancelled.current = false;
  }, [working]);

  const exitArmed = useRef<NodeJS.Timeout | null>(null);
  const disarmExit = () => {
    if (exitArmed.current) clearTimeout(exitArmed.current);
    exitArmed.current = null;
  };
  useEffect(() => disarmExit, []);

  const ctrlC = () => {
    if (isBusy(controller.getSnapshot().phase)) {
      disarmExit();
      ui.notice = null;
      cancelled.current = true;
      controller.cancel();
    } else if (exitArmed.current) {
      disarmExit();
      onExit();
    } else {
      ui.notice = 'Çıkmak için tekrar Ctrl+C';
      exitArmed.current = setTimeout(() => {
        exitArmed.current = null;
        ui.notice = null;
        redraw();
      }, EXIT_WINDOW_MS);
    }
  };

  const scroll = (delta: number) => {
    const { view } = screen.current;
    const current = ui.scroll?.key === view.key ? ui.scroll : view.scroll;
    ui.scroll = { key: view.key, ...scrollBy(current, delta, view.total, view.height) };
  };

  const compose = (action: ComposerAction) => {
    ui.composer = composerReducer(ui.composer, action);
    ui.menu = { index: 0, closed: null };
  };

  /** Her yanıttan sonra yeniden kurulur: çift Enter eski planı onaylamasın. */
  const rearm = () => {
    if (planShown.current) planShown.current.at = Date.now();
  };

  const approvePlan = () => {
    const seen = planShown.current;
    if (!seen || ui.detail !== null || seen.plan !== controller.getSnapshot().plan || Date.now() - seen.at < reviewArmMs) return;
    rearm();
    controller.answerPlan('');
  };

  const send = () => {
    const { phase } = controller.getSnapshot();
    const result = submitComposer(ui.composer);
    if (result.value === null) {
      if (phase === 'approval' && !ui.composer.text) return approvePlan();
      // Yalnız boşluk (ör. yapıştırılmış boş satırlar) onay sayılmaz: önce kutu temizlenir.
      const blank = phase === 'approval' && result.state === ui.composer;
      ui.composer = blank ? { ...ui.composer, text: '', cursor: 0, index: null } : result.state;
    } else if (result.value.trim() === '/quit') {
      onExit();
    } else if (isBusy(phase) && phase !== 'approval' && !(phase === 'proposing' && result.value.trim() === '/devam')) {
      ui.notice = 'Çalışma sürüyor (Ctrl+C iptal)';
    } else {
      disarmExit();
      ui.composer = result.state;
      ui.detail = null;
      ui.scroll = null;
      if (phase === 'approval' && !result.value.trimStart().startsWith('/')) controller.answerPlan(result.value);
      else controller.submit(result.value);
      rearm();
    }
  };

  const reviewKey = (input: string, key: Key) => {
    const current = controller.getSnapshot();
    if (key.upArrow) return scroll(-1);
    if (key.downArrow) return scroll(1);
    if (key.leftArrow || key.rightArrow) {
      const { files, scroll: at, total, height } = screen.current.view;
      const top = visibleTop(at, total, height);
      const next = key.rightArrow ? files.find((row) => row > top) : files.findLast((row) => row < top);
      return next === undefined ? undefined : scroll(next - top);
    }
    const armed = shown.current;
    if (current.phase !== 'review' || !current.review || !armed || armed.answered) return;
    if (armed.hash !== current.review.diffHash || key.ctrl || key.meta) return;
    if (input === 'd') {
      ui.fixing = ui.composer;
      ui.composer = { ...emptyComposer, history: ui.composer.history };
    } else if (key.escape || input === 'n') {
      armed.answered = true;
      controller.reject();
    } else if (input === 'y' && !current.review.conflicts.length && Date.now() - armed.at >= reviewArmMs) {
      armed.answered = true;
      controller.approve(armed.hash);
    }
  };

  const fixKey = (input: string, key: Key) => {
    if (key.escape) return stopFixing();
    if (!key.return || key.shift || key.meta) return composerKey(input, key);
    const { value, state: next } = submitComposer(ui.composer);
    ui.composer = next;
    if (value === null) return;
    stopFixing();
    ui.scroll = null;
    if (shown.current) shown.current.answered = true;
    controller.revise(value);
  };

  /** Menü açıkken gezinme ve seçim; tuş menüye aitse true. */
  const menuKey = (key: Key): boolean => {
    // Aynı parçada birden çok tuş gelebilir: menü güncel metinden hesaplanır.
    const { menu } = buildScreen(controller.getSnapshot(), ui, size, Date.now(), cache);
    if (!menu) return false;
    const { length } = menu.items;
    if (key.upArrow) ui.menu.index = (Math.min(ui.menu.index, length - 1) + length - 1) % length;
    else if (key.downArrow) ui.menu.index = (ui.menu.index + 1) % length;
    else if (key.escape) ui.menu.closed = ui.composer.text;
    else if ((key.tab && !key.shift) || (key.return && !key.shift && !key.meta && !(menu.exact && ui.menu.index === 0))) {
      ui.composer = acceptMenu(ui.composer, menu, ui.menu.index);
      ui.menu = { index: 0, closed: null };
    } else return false;
    return true;
  };

  const composerKey = (input: string, key: Key) => {
    if (input === '\n' || (key.ctrl && (input === 'j' || key.return))) return compose({ type: 'newline' });
    if (key.return) return key.shift || key.meta ? compose({ type: 'newline' }) : send();
    if (key.ctrl && (input === 'p' || input === 'n')) {
      return compose({ type: input === 'p' ? 'up' : 'down', width: composerWidth(size.columns) });
    }
    if (key.ctrl) {
      const action = ({ a: 'home', e: 'end', u: 'killLine', w: 'killWord' } as const)[input as 'a' | 'e' | 'u' | 'w'];
      if (action) compose({ type: action });
      return;
    }
    if (key.backspace) return compose({ type: key.meta ? 'killWord' : 'backspace' });
    if (key.delete) return compose({ type: 'delete' });
    if (key.leftArrow) return compose({ type: 'left' });
    if (key.rightArrow) return compose({ type: 'right' });
    if (key.home) return compose({ type: 'home' });
    if (key.end) return compose({ type: 'end' });
    // Boş girişte oklar (ve çoğu terminalde fare tekerleği) konuşmayı kaydırır; eski istem için Ctrl+P.
    const { view } = screen.current;
    if ((key.upArrow || key.downArrow) && !ui.composer.text && view.total > view.height) return scroll(key.upArrow ? -1 : 1);
    if (key.upArrow) return compose({ type: 'up', width: composerWidth(size.columns) });
    if (key.downArrow) return compose({ type: 'down', width: composerWidth(size.columns) });
    if (key.meta) return;
    // Tek parçada gelen çok satırlı metin (yapıştırma) yalnız eklenir, gönderilmez.
    const text = pasteText(input);
    if (text) compose({ type: 'insert', text });
  };

  const handle = (input: string, key: Key) => {
    if (key.ctrl && input === 'c') return ui.fixing ? stopFixing() : ctrlC();
    if (!exitArmed.current) ui.notice = null;
    const current = controller.getSnapshot();
    const page = Math.max(1, screen.current.view.height - 1);
    if (key.pageUp) return scroll(-page);
    if (key.pageDown) return scroll(page);
    const reviewing = isReviewing(current);
    if (key.end && ((reviewing && !ui.fixing) || ui.focus === 'nav' || !ui.composer.text)) return scroll(Number.MAX_SAFE_INTEGER);
    if (reviewing) return ui.fixing ? fixKey(input, key) : reviewKey(input, key);
    if (key.tab && key.shift) return controller.submit(nextTarget(current));
    if (ui.focus === 'input' && menuKey(key)) return;
    if (key.tab) {
      ui.focus = ui.focus === 'input' ? 'nav' : 'input';
      return;
    }
    if (key.escape) {
      if (ui.detail !== null) ui.detail = null;
      else ui.focus = 'input';
      return;
    }
    if (ui.focus === 'input') return composerKey(input, key);
    if (key.upArrow) return scroll(-1);
    if (key.downArrow) return scroll(1);
    if ((key.leftArrow || key.rightArrow) && current.tasks.length) {
      const last = current.tasks.length - 1;
      ui.detail = ui.detail === null ? (key.rightArrow ? 0 : last) : Math.max(0, Math.min(last, ui.detail + (key.rightArrow ? 1 : -1)));
      return;
    }
    if (/^[1-9]$/.test(input) && Number(input) <= current.tasks.length) ui.detail = Number(input) - 1;
  };

  useInput((input, key) => {
    if (key.eventType === 'release') return;
    handle(input, key);
    redraw();
  });
  // Her zaman açık: kapalıyken Ink yapıştırmayı useInput'a yollar ve "y" onay sayılabilirdi.
  usePaste((raw) => {
    if (!ui.fixing && (isReviewing(controller.getSnapshot()) || ui.focus !== 'input')) return;
    const text = pasteText(raw);
    if (text) compose({ type: 'insert', text });
    redraw();
  });

  const color = !process.env['NO_COLOR'];
  return (
    <Box flexDirection="column" width={size.columns} height={Math.min(size.rows, screen.current.lines.length)} overflow="hidden">
      {screen.current.lines.map((line, i) => (
        <ScreenLine key={i} line={line} color={color} />
      ))}
    </Box>
  );
}
