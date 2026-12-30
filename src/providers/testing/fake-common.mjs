// Sahte CLI'ların ortak yardımcıları (yalnız testler).
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

export const args = process.argv.slice(2);
export const log = (entry) => {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, ...entry }) + '\n');
};
export const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
export const onLine = (fn) => createInterface({ input: process.stdin }).on('line', (l) => fn(JSON.parse(l)));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** JSON satırını çok baytlı bir karakterin ortasından iki parça halinde yazar. */
export async function outSplit(obj) {
  const buf = Buffer.from(JSON.stringify(obj) + '\n');
  const cut = buf.indexOf(Buffer.from('ş')) + 1;
  process.stdout.write(buf.subarray(0, cut));
  await sleep(20);
  process.stdout.write(buf.subarray(cut));
}
