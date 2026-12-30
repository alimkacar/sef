/** Boyutu ayarlanabilen sahte terminal (ink-testing-library satır sayısı veremiyor). */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { App } from '../index.js';
import type { Controller } from '../../contracts/index.js';

export const wait = (ms = 30) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function mount(controller: Controller, { columns = 80, rows = 24, reviewArmMs = 0 } = {}) {
  let frame = '';
  let bells = 0;
  const stdout = Object.assign(new EventEmitter(), {
    columns, rows, isTTY: true,
    write(data: string) {
      if (data === '\x07') bells++;
      // Yalnız kare yazımları; bracketed paste gibi denetim dizileri atlanır.
      else if (!data.startsWith('\x1b[?')) frame = data;
      return true;
    },
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const exits: number[] = [];
  const instance = render(<App controller={controller} onExit={() => exits.push(Date.now())} reviewArmMs={reviewArmMs} />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true, exitOnCtrlC: false, patchConsole: false, interactive: true,
  });
  await wait();
  return {
    exits,
    frame: () => frame,
    bells: () => bells,
    async press(...chunks: string[]) {
      for (const chunk of chunks) {
        stdin.write(chunk);
        await wait(chunk === '\x1b' ? 60 : 20);
      }
    },
    async resize(nextColumns: number, nextRows: number) {
      stdout.columns = nextColumns;
      stdout.rows = nextRows;
      stdout.emit('resize');
      await wait();
    },
    unmount: () => instance.unmount(),
  };
}

export const KEY = {
  enter: '\r', newline: '\n', esc: '\x1b', tab: '\t', ctrlC: '\x03', backspace: '\x7f',
  up: '\x1b[A', down: '\x1b[B', left: '\x1b[D', right: '\x1b[C', home: '\x1b[H', end: '\x1b[F',
  pageUp: '\x1b[5~', pageDown: '\x1b[6~',
  ctrlA: '\x01', ctrlE: '\x05', ctrlU: '\x15', ctrlW: '\x17',
  paste: (text: string) => `\x1b[200~${text}\x1b[201~`,
};
