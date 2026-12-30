/** Üç abonelik tek havuz: kimin payı bitiyor, kiminki sıfırlanınca yanacak. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { PROVIDERS, RESERVE, type AppState, type Council, type ProviderId, type Quota, type QuotaWindow } from '../contracts/index.js';

type Quotas = AppState['quotas'];
/** Bu doluluktan sonra yeni iş verilmez. */
export const QUOTA_LIMIT = 90;
/** Bundan çok payı kalan pencere dar sayılmaz. */
const TIGHT_LEFT = 40;
const SPAN_MS: Record<QuotaWindow['label'], number> = { '5s': 5 * 3_600_000, '7g': 7 * 86_400_000 };

const some = (quota: Quota | undefined, now: number, test: (w: QuotaWindow) => boolean): boolean =>
  quota?.windows.some((w) => (w.resetsAt === undefined || w.resetsAt > now) && test(w)) ?? false;

export const nearLimit = (quota: Quota | undefined, now = Date.now()): boolean => some(quota, now, (w) => w.usedPercent >= QUOTA_LIMIT);
/** Kalan pay, sıfırlanmaya kalan süreden azdır: bu hızla yetmez. Birazdan sıfırlanacak pencere dar değildir; kullanılmayan payı yanar. */
export const isTight = (quota: Quota | undefined, now = Date.now()): boolean => some(quota, now, (w) => {
  const left = 100 - w.usedPercent;
  const time = w.resetsAt === undefined ? 1 : Math.min(1, (w.resetsAt - now) / SPAN_MS[w.label]);
  return left < TIGHT_LEFT && left / 100 < time;
});

/** Son bilinen kotalar. Claude kotasını ancak ilk yanıtta bildirir; sef açılışta kör başlamasın. Sıfırlanan pencere atılır. */
export function loadQuotas(path: string | undefined, now = Date.now()): Quotas {
  try {
    const saved = JSON.parse(readFileSync(path!, 'utf8')) as Quotas;
    return Object.fromEntries(PROVIDERS.flatMap((id) => {
      const windows = (saved[id]?.windows ?? []).filter((w) => w.label in SPAN_MS && Number.isFinite(w.usedPercent) && (w.resetsAt ?? 0) > now);
      return windows.length ? [[id, { windows }]] : [];
    }));
  } catch {
    return {};
  }
}
export function saveQuotas(path: string | undefined, quotas: Quotas): void {
  if (!path || !Object.keys(quotas).length) return;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.${process.pid}`, JSON.stringify(quotas), { mode: 0o600 });
    renameSync(`${path}.${process.pid}`, path);
  } catch {
    // yalnız sonraki açılışa ipucu
  }
}

/** Konseyde öneri yazanlar: açık üyeler. İki uygun üye çıkmazsa yedek de katılır; o da yoksa uygun olmayanlar kalır. */
export function seatsFor(council: Council, fit: (id: ProviderId) => boolean): ProviderId[] {
  const open = PROVIDERS.filter((id) => !council[id]?.off);
  const main = open.filter((id) => id !== RESERVE || council[id]?.off === false);
  const good = main.filter(fit);
  if (good.length < 2 && open.includes(RESERVE) && !main.includes(RESERVE) && fit(RESERVE)) good.push(RESERVE);
  return good.length < 2 ? [...new Set([...good, ...main])] : good;
}
