#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { AppState, Controller } from './contracts/index.js';
import { createController } from './core/index.js';
import { createProviders } from './providers/index.js';
import { accessFor } from './providers/shared/access.js';
import { createWorkspace } from './workspace/index.js';
import { listSkills } from './workspace/skills.js';

const USAGE = `Kullanım: sef [klasör]            etkileşimli arayüz
       sef -p "metin" [klasör]   tek seferlik çalıştır, sonucu yaz (diff uygulanmaz)
       sef --bridge [klasör]     yerel uygulama köprüsü (stdin/stdout, satır başına JSON)
       sef --help | --version

Arayüzde komutlar için /help.`;
/** Sağlayıcıların SIGTERM + SIGKILL süresinden uzun. */
const FORCE_EXIT_MS = 8_000;

class UsageError extends Error {}

function parse() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        print: { type: 'string', short: 'p' },
        bridge: { type: 'boolean' },
      },
    });
  } catch (error) {
    throw new UsageError(`${(error as Error).message}\n\n${USAGE}`);
  }
}

function rootOf(folder: string): string {
  const root = resolve(folder);
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new UsageError(`Klasör bulunamadı: ${root}`);
  return root;
}

/** Çıkışta ve sinyallerde alt süreçler kapanır; onSignal önce terminali geri verir. */
function guard(controller: Controller, onSignal: () => void): void {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    process.on(signal, () => {
      setTimeout(() => process.exit(code), FORCE_EXIT_MS).unref();
      try {
        onSignal();
      } catch {
        // terminal kapanmış olabilir
      }
      void controller.dispose().finally(() => process.exit(code));
    });
  }
}

async function printOnce(controller: Controller, input: string): Promise<number> {
  guard(controller, () => {});
  controller.submit(input);
  let shown: AppState['plan'];
  await new Promise<void>((done) => {
    const check = (): void => {
      const { phase, plan } = controller.getSnapshot();
      if (phase === 'idle' || phase === 'review') done();
      // -p hiçbir dosyayı değiştirmez; plan gösterilir ve sorulmadan sürdürülür.
      if (phase === 'approval' && plan && plan !== shown) {
        shown = plan;
        process.stderr.write(`${plan.text}\n\n`);
        queueMicrotask(() => controller.submit('/onay'));
      }
    };
    controller.subscribe(check);
    check();
  });
  const { summary, review, message, tasks } = controller.getSnapshot();
  if (summary) process.stdout.write(`${summary}\n`);
  if (review) {
    process.stdout.write(`\n${review.diff}\n`);
    for (const c of review.conflicts) process.stderr.write(`Çakışma: ${c.path}: ${c.reason}\n`);
    process.stderr.write('Diff uygulanmadı (-p yalnız gösterir).\n');
  }
  if (message) process.stderr.write(`${message.text}\n`);
  const failed = message?.level === 'error' || Boolean(review?.conflicts.length)
    || tasks.some((t) => t.status !== 'done');
  await controller.dispose();
  return failed ? 1 : 0;
}

async function interactive(controller: Controller): Promise<void> {
  const [{ render }, { App }] = await Promise.all([import('ink'), import('./ui/index.js')]);
  let exit = (): void => {};
  const app = render(<App controller={controller} onExit={() => exit()} />, {
    alternateScreen: true,
    exitOnCtrlC: false,
    incrementalRendering: true,
    kittyKeyboard: { mode: 'auto' }, // Shift+Enter ayrımı
  });
  exit = () => app.unmount();
  guard(controller, exit);
  try {
    await app.waitUntilExit();
  } finally {
    await controller.dispose();
  }
}

/** Uygulama kapanınca (stdin sonu), quit'te ve sinyallerde alt süreçler kapanır. */
async function bridge(controller: Controller): Promise<void> {
  const { runBridge } = await import('./bridge/index.js');
  process.stderr.on('error', () => {}); // uygulama öldüyse EPIPE çökme üretmesin
  let quit = (): void => {};
  const quitting = new Promise<void>((done) => { quit = done; });
  const stop = runBridge({ controller, input: process.stdin, output: process.stdout, onQuit: () => quit() });
  guard(controller, stop);
  await quitting;
  setTimeout(() => process.exit(), FORCE_EXIT_MS).unref();
  await controller.dispose();
  process.stdin.destroy();
}

async function main(): Promise<number> {
  const { values, positionals } = parse();
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (values.version) {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }
  if (positionals.length > 1) throw new UsageError(`Tek klasör verilebilir\n\n${USAGE}`);
  if (values.bridge && values.print !== undefined) throw new UsageError(`--bridge ve -p birlikte kullanılamaz\n\n${USAGE}`);
  if (!values.bridge && values.print === undefined && !(process.stdin.isTTY && process.stdout.isTTY)) {
    throw new UsageError('sef etkileşimli bir terminal ister. Tek seferlik kullanım: sef -p "metin"');
  }
  if (values.print !== undefined && !values.print.trim()) throw new UsageError('-p boş olamaz');

  const workspace = createWorkspace(rootOf(positionals[0] ?? '.'));
  // createController providers'ı da dispose eder.
  const controller = createController({
    providers: createProviders(accessFor(workspace.root)), workspace, skills: listSkills(workspace.root),
    quotaPath: join(homedir(), '.local', 'state', 'sef', 'quotas.json'),
    // Tek seferlik çalıştırma konuşmayı okumaz ve değiştirmez.
    ...(values.print === undefined ? { historyDir: join(homedir(), '.local', 'state', 'sef', 'sessions') } : {}),
  });
  if (values.print !== undefined) return printOnce(controller, values.print);
  await (values.bridge ? bridge(controller) : interactive(controller));
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
    setTimeout(() => process.exit(), FORCE_EXIT_MS).unref(); // kapanmayan bir tutamaç kalırsa
  },
  (error) => {
    process.stderr.write(`${error instanceof UsageError ? error.message : `sef: ${(error as Error).stack ?? error}`}\n`);
    process.exit(1);
  },
);
