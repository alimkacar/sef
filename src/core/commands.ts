import { EFFORTS, PROVIDERS, type Effort, type Mode, type ModelSlot, type ProviderId } from '../contracts/index.js';

export type RunKind = Mode;
export type Command =
  /** approve: bekleyen konsey planını onayla; proceed: geç kalan üyeyi beklemeden planla. */
  | { type: 'empty' | 'help' | 'new' | 'quit' | 'skills' | 'approve' | 'proceed' | 'undo' }
  | { type: 'history'; index?: number }
  | { type: 'set'; mode: Mode; target?: ProviderId }
  | { type: 'run'; kind?: RunKind; target?: ProviderId; persist?: true; skill?: string; text: string; refs: string[] }
  /** level yoksa gösterir; auto CLI'ın kendi ayarına döner. */
  | { type: 'effort'; target?: ModelSlot; level?: Effort | 'auto' }
  /** name yoksa gösterir; auto CLI'ın kendi modeline döner; şefte Claude'unkine. */
  | { type: 'model'; slot?: ModelSlot; name?: string }
  /** Konsey üyesinin ayarı; hiçbir alan yoksa gösterir. */
  | { type: 'seat'; target: ProviderId; name?: string; level?: Effort | 'auto'; off?: boolean }
  | { type: 'invalid'; message: string };

export const HELP = [
  'Düz metin  seçili ajana git: sorar, dosya değiştirir, yeni dosya açar, komut ve test çalıştırır. Diff onayına gelir',
  'Shift+Tab  hedefi değiştir: claude → codex → agy → hepsi → orkestra → konsey',
  '/claude /codex /agy [metin]  hedefi değiştir (metin varsa gönder) · /direct  tek hedefe dön',
  '/orch iş  şef böler, ajanlar paralel yapar, şef birleştirip bir kez test eder',
  '/konsey iş  Claude ve Codex ayrı ayrı plan önerir, şef birini seçer, sen onaylarsın, sonra /orch gibi sürer',
  '/konsey codex [model] [efor]|auto|kapalı|açık  üyeyi ayarla (agy yedektir) · /onay  planı onayla · /devam  geç kalan üyeyi bekleme',
  '/compare soru  hepsi aynı anda yanıtlar, dosya değişmez',
  '/model [claude|codex|agy|şef] ad  modeli sen seç (ör. /model opus) · /model auto  CLI ayarına dön',
  '/effort [claude|codex|agy|şef] low…max  düşünme düzeyini sen seç · /effort auto  CLI ayarına dön',
  'İncelemede  y uygula · d düzelttir (aynı ajan sürdürür) · n reddet · ←/→ dosya',
  '/geri  son uygulanan değişikliği geri al (yinelersen bir öncekini)',
  '@yol veya @yol:10-40  dosyayı isteğe ekle',
  '/skills  skill listesi · /<skill> [metin]  seçili hedefte skill çalıştır',
  '/history  eski konuşmalar · /history 2  ikinciyi aç · /new  yeni konuşma',
  '↑/↓ (boş girişte), PgUp/PgDn  konuşmada kaydır · Ctrl+P  önceki istem · Tab 1  ajan ayrıntısı · /quit  çık',
].join('\n');

/** Tamamlama menüsü. */
export const COMMANDS: readonly { name: string; description: string }[] = [
  { name: 'claude', description: 'Hedef: Claude' },
  { name: 'codex', description: 'Hedef: Codex' },
  { name: 'agy', description: 'Hedef: Antigravity' },
  { name: 'compare', description: 'Aynı isteği hepsine gönder' },
  { name: 'orch', description: 'Şef böler, ajanlar paralel yapar, şef birleştirir' },
  { name: 'konsey', description: 'İki model ayrı planlar, onaylarsın, sonra ajanlar yapar' },
  { name: 'direct', description: 'Tek hedefe dön' },
  { name: 'model', description: 'Model seç: /model opus, /model codex gpt-…, /model auto' },
  { name: 'effort', description: 'Düşünme düzeyi: low, medium, high, xhigh, max, auto' },
  { name: 'geri', description: 'Son uygulanan değişikliği geri al' },
  { name: 'history', description: 'Eski konuşmalar' },
  { name: 'skills', description: 'Skill listesi' },
  { name: 'new', description: 'Yeni konuşma' },
  { name: 'help', description: 'Yardım' },
  { name: 'quit', description: 'Çık' },
];

/** "@yol" yalnız satır başında veya boşluktan sonra ref sayılır (e-posta değil). */
export function parseRefs(text: string): string[] {
  const refs = [...text.matchAll(/(?<=^|\s)@(\S+)/g)].map((m) => m[1]!.replace(/[.,;:!?)\]}'"`]+$/, ''));
  return [...new Set(refs.filter(Boolean))];
}

/** Ad CLI'a argüman olarak gider: bayrak gibi başlayamaz. */
const MODEL_NAME = /^[a-z0-9][\w.:/[\]-]*$/i;
const isProvider = (word: string | undefined): word is ProviderId => (PROVIDERS as readonly string[]).includes(word ?? '');
const isEffort = (word: string | undefined): word is Effort => (EFFORTS as readonly string[]).includes(word ?? '');
const slotOf = (word: string | undefined): ModelSlot | undefined =>
  (/^(chief|şef|sef)$/.test(word ?? '') ? 'chief' : isProvider(word) ? word : undefined);

/** "codex [model] [efor]|auto|kapalı|açık"; bu biçimde değilse iş metnidir. */
function parseSeat(text: string): Command | undefined {
  const [target, first, second, ...rest] = text.trim().split(/\s+/);
  if (!isProvider(target) || rest.length) return undefined;
  const seat = { type: 'seat' as const, target };
  if (first === undefined) return seat;
  if (second === undefined) {
    if (/^(kapalı|kapali|off)$/.test(first)) return { ...seat, off: true };
    if (/^(açık|acik|on)$/.test(first)) return { ...seat, off: false };
    if (first === 'auto') return { ...seat, name: 'auto', level: 'auto' };
    if (isEffort(first)) return { ...seat, level: first };
    return MODEL_NAME.test(first) ? { ...seat, name: first } : undefined;
  }
  return MODEL_NAME.test(first) && (second === 'auto' || isEffort(second)) ? { ...seat, name: first, level: second } : undefined;
}

export function parseCommand(input: string, skills: readonly { name: string }[] = []): Command {
  const line = input.trim();
  if (!line) return { type: 'empty' };
  // "/usr/bin ..." gibi yollar komut değildir.
  const match = /^\/([\w:-]*)(?=\s|$)\s*([\s\S]*)$/.exec(line);
  if (!match) return { type: 'run', text: line, refs: parseRefs(line) };
  const name = match[1]!;
  const text = match[2]!;
  const run = { type: 'run' as const, text, refs: parseRefs(text) };

  if (name === 'help' || name === 'new' || name === 'quit' || name === 'skills') return { type: name };
  if ((PROVIDERS as readonly string[]).includes(name)) {
    const target = name as ProviderId;
    return text ? { ...run, kind: 'direct', target, persist: true } : { type: 'set', mode: 'direct', target };
  }
  if (name === 'direct' || name === 'compare' || name === 'orch') {
    return text ? { ...run, kind: name } : { type: 'set', mode: name };
  }
  if (name === 'onay') return { type: 'approve' };
  if (name === 'devam') return { type: 'proceed' };
  if (name === 'geri') return { type: 'undo' };
  if (name === 'konsey') {
    if (!text) return { type: 'set', mode: 'council' };
    return parseSeat(text) ?? { ...run, kind: 'council' };
  }
  if (name === 'history') {
    if (!text) return { type: 'history' };
    return /^[1-9]\d*$/.test(text) ? { type: 'history', index: Number(text) } : { type: 'invalid', message: 'Kullanım: /history [sıra]' };
  }
  if (name === 'model') {
    const words = text.split(/\s+/).filter(Boolean);
    const slot = slotOf(words[0]);
    const [model, ...rest] = slot ? words.slice(1) : words;
    if (rest.length || (model !== undefined && !MODEL_NAME.test(model))) {
      return { type: 'invalid', message: 'Kullanım: /model [claude|codex|agy|şef] <ad>|auto' };
    }
    return { type: 'model', ...(slot ? { slot } : {}), ...(model ? { name: model } : {}) };
  }
  if (name === 'effort') {
    const words = text.split(/\s+/).filter(Boolean);
    const target = slotOf(words[0]);
    if (target) words.shift();
    const [level, ...rest] = words;
    if (rest.length || (level !== undefined && level !== 'auto' && !(EFFORTS as readonly string[]).includes(level))) {
      return { type: 'invalid', message: `Kullanım: /effort [claude|codex|agy|şef] ${EFFORTS.join('|')}|auto` };
    }
    return { type: 'effort', ...(target ? { target } : {}), ...(level ? { level: level as Effort | 'auto' } : {}) };
  }
  if (skills.some((s) => s.name === name)) return { ...run, kind: 'direct', skill: name };
  return { type: 'invalid', message: `Bilinmeyen komut veya skill: /${name} (/help, /skills)` };
}
