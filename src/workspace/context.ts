/** Ajanların ortak bağlamı: her ajanın kendi başına bulacağı şeyi sef bir kez ve hazır verir. Model çağrısı yoktur. */
import { readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { FileSlice } from '../contracts/index.js';

/** Projenin ajanlara yazdığı yönergeler. Her CLI yalnız bir kısmını kendisi yükler. */
const RULE_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];
const MAX_RULES = 24_000;
const MAX_MAP = 3_000;
/** Göreve eklenen dosyaların toplam sınırı; sığmayanı ajan kendisi okur. */
const MAX_FILES = 24_000;

/** Masadaki metin dosyası; yoksa, ikiliyse veya kısayol masanın dışını gösteriyorsa boş. */
async function textOf(desk: string, path: string): Promise<string> {
  const base = await realpath(desk);
  const real = await realpath(join(base, path)).catch(() => '');
  const text = real.startsWith(base + sep) ? await readFile(real, 'utf8').catch(() => '') : '';
  return text.includes('\0') ? '' : text;
}

/**
 * CLI'ın kendisinin yüklemediği yönergeler. loaded: onun yükledikleri; aynı metin veya oradan `@dosya` ile çağrılan dosya ikinci kez verilmez.
 */
export async function missingRules(desk: string, loaded: readonly string[]): Promise<{ name: string; text: string }[]> {
  const texts = new Map<string, string>();
  for (const name of RULE_FILES) {
    const text = (await textOf(desk, name)).trim();
    if (text) texts.set(name, text);
  }
  const known = loaded.flatMap((name) => texts.get(name) ?? []);
  const found: { name: string; text: string }[] = [];
  for (const [name, text] of texts) {
    const pointer = RULE_FILES.some((other) => text === `@${other}` && texts.has(other));
    if (loaded.includes(name) || pointer || known.some((k) => k === text || k.includes(`@${name}`))) continue;
    known.push(text);
    found.push({ name, text: text.length > MAX_RULES ? `${text.slice(0, MAX_RULES)}\n[kırpıldı; tamamı ${name} dosyasında]` : text });
  }
  return found;
}

/** Klasör başına tek satır. Sığmazsa yalnız sayılar, o da sığmazsa ilk iki düzey: her ajan aynı listeyi yeniden çıkarmasın. */
export function projectMap(files: readonly string[], max = MAX_MAP): string {
  const group = (depth: number) => {
    const groups = new Map<string, string[]>();
    for (const file of files) {
      const parts = file.split('/');
      const dir = parts.slice(0, Math.min(parts.length - 1, depth)).join('/');
      groups.set(dir, [...groups.get(dir) ?? [], parts.at(-1)!]);
    }
    return [...groups].sort(([a], [b]) => (a < b ? -1 : 1));
  };
  const all = group(Infinity);
  const full = all.map(([dir, names]) => `${dir || '.'}/: ${names.join(' ')}`).join('\n');
  if (full.length <= max) return full;
  const counts = (groups: ReturnType<typeof group>) => groups.map(([dir, names]) => `${dir || '.'}/: ${dir ? `${names.length} dosya` : names.join(' ')}`).join('\n');
  const text = counts(all).length <= max ? counts(all) : counts(group(2));
  return text.length <= max ? text : `${text.slice(0, max)}\n…`;
}

/** Görevin dosyaları, sınıra sığdığı kadar. */
export async function deskFiles(desk: string, paths: readonly string[]): Promise<FileSlice[]> {
  const found: FileSlice[] = [];
  let room = MAX_FILES;
  for (const path of new Set(paths)) {
    const text = await textOf(desk, path);
    if (!text || text.length > room) continue;
    room -= text.length;
    found.push({ ref: path, path, text });
  }
  return found;
}
