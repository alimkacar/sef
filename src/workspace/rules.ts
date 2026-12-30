import { readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';

/** Projenin ajanlara yazdığı yönergeler. Her CLI yalnız bir kısmını kendisi yükler. */
const RULE_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];
const MAX_CHARS = 24_000;

/**
 * CLI'ın kendisinin yüklemedikleri. loaded: onun yükledikleri; aynı metin veya oradan `@dosya` ile çağrılan dosya ikinci kez verilmez.
 */
export async function missingRules(desk: string, loaded: readonly string[]): Promise<{ name: string; text: string }[]> {
  const base = await realpath(desk);
  const texts = new Map<string, string>();
  for (const name of RULE_FILES) {
    // Kısayol masanın dışını gösteriyorsa okunmaz.
    const path = await realpath(join(base, name)).catch(() => '');
    const text = path.startsWith(base + sep) ? (await readFile(path, 'utf8').catch(() => '')).trim() : '';
    if (text) texts.set(name, text);
  }
  const known = loaded.flatMap((name) => texts.get(name) ?? []);
  const found: { name: string; text: string }[] = [];
  for (const [name, text] of texts) {
    const pointer = RULE_FILES.some((other) => text === `@${other}` && texts.has(other));
    if (loaded.includes(name) || pointer || known.some((k) => k === text || k.includes(`@${name}`))) continue;
    known.push(text);
    found.push({ name, text: text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n[kırpıldı; tamamı ${name} dosyasında]` : text });
  }
  return found;
}
