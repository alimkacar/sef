import { homedir } from 'node:os';
import type { AgentEvent, ErrorCode } from '../../contracts/index.js';

export type ErrorEvent = Extract<AgentEvent, { type: 'error' }>;
export interface CliInfo { name: string; login: string }

/** E-posta, anahtar ve ev dizinini gizler, kısaltır. */
export function sanitize(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<e-posta>')
    .replace(/\b(sk-|ya29\.|eyJ|Bearer\s+)[\w.\-]{8,}/g, '<gizli>')
    .replaceAll(homedir(), '~')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export function classify(text: string): 'auth' | 'quota' | undefined {
  if (/usage limit|rate.?limit|quota|limit reached|hit your .{0,20}limit|resource.?exhausted|\b429\b/i.test(text)) return 'quota';
  if (/not logged in|logged out|please (run \/login|log ?in|sign ?in)|unauthorized|unauthenticated|authentication|invalid api key|\b401\b/i.test(text)) return 'auth';
  return undefined;
}

/** CLI'ın eski oturumu bulamadığını bildiren metinler. */
const LOST = /no rollout found|(thread|conversation|session)[^.]{0,80}not found|no conversation found/i;

/** Geçersiz ya da hesaba kapalı model/efor: oturum sağlamdır, seçim değişmelidir. */
const MODEL = /invalid model|selected model|requires usage credits|model\b.{0,80}\b(not (exist|found|supported|available)|does not)/i;

export function failure(cli: CliInfo, code: ErrorCode, detail?: string): ErrorEvent {
  const base: Record<ErrorCode, string> = {
    not_installed: `${cli.name} CLI bulunamadı. Kurulu ve PATH üzerinde olduğunu denetleyin.`,
    auth: `${cli.name} girişi geçersiz veya süresi dolmuş. \`${cli.login}\` ile giriş yapın.`,
    quota: `${cli.name} kullanım kotası doldu. Sıfırlanmasını bekleyin veya başka sağlayıcı seçin.`,
    timeout: `${cli.name} süre sınırını aştı.`,
    crash: `${cli.name} süreci beklenmedik şekilde kapandı.`,
    protocol: `${cli.name} beklenmeyen biçimde yanıt verdi.`,
    unsupported: `${cli.name} bu isteği desteklemiyor.`,
    session_lost: `${cli.name} eski oturumu bulamadı.`,
    unknown: `${cli.name} isteği tamamlayamadı.`,
  };
  const extra = detail && code !== 'auth' && code !== 'quota' ? ` (${sanitize(detail)})` : '';
  return { type: 'error', code, message: base[code] + extra };
}

/** CLI'ın bildirdiği hata metninden olay üretir. */
export function reported(cli: CliInfo, text: string): ErrorEvent {
  return failure(cli, classify(text) ?? (LOST.test(text) ? 'session_lost' : MODEL.test(text) ? 'unsupported' : 'unknown'), text);
}

/** Terminal olay gelmeden biten süreç. stderr metni olaya konmaz. */
export function exited(cli: CliInfo, exit: { code: number | null; error?: string; stderr: string }): ErrorEvent {
  if (exit.error === 'ENOENT') return failure(cli, 'not_installed');
  if (LOST.test(exit.stderr)) return failure(cli, 'session_lost');
  return failure(cli, classify(exit.stderr) ?? 'crash', exit.error ?? (exit.code === null ? undefined : `çıkış kodu ${exit.code}`));
}
