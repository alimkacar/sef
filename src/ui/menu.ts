/** `/komut`, `/skill` ve `@dosya` tamamlama. Saf hesap. */
import { EFFORTS, PROVIDERS, type AppState, type ModelInfo, type ProviderId } from '../contracts/index.js';
import { COMMANDS } from '../core/commands.js';
import type { ComposerState } from './composer.js';

export interface MenuItem { label: string; description: string }
export interface Menu {
  /** Değiştirilecek metnin başı (sonu imleçtir). */
  from: number;
  items: MenuItem[];
  /** Yazılan metin zaten tam bir seçenek: Enter gönderir. */
  exact: boolean;
}
const MAX_ITEMS = 50;

const modelItem = (id: ProviderId, m: ModelInfo): MenuItem => ({
  label: m.id, description: [id, m.efforts?.length ? `efor ${m.efforts[0]}…${m.efforts.at(-1)}` : '', m.note ?? ''].filter(Boolean).join(' · '),
});
const AUTO: MenuItem = { label: 'auto', description: "CLI'ın kendi ayarı" };
const effortItem = (label: string): MenuItem => ({ label, description: '' });

/** `/konsey üye [model] değer`. Serbest iş metninde eşleşme çıkmaz. */
function councilMenu(state: AppState, composer: ComposerState): Menu | null {
  const match = /^\/konsey\s+(?:(claude|codex|agy)\s+(?:(\S+)\s+)?)?(\S*)$/.exec(composer.text);
  if (!match) return null;
  const id = match[1] as ProviderId | undefined;
  const model = match[2];
  const query = match[3]!;
  const typed = query.toLowerCase();
  const starts = (items: MenuItem[]) => items.filter((i) => i.label.startsWith(typed));
  let items: MenuItem[];
  if (!id) items = starts(PROVIDERS.map((label) => ({ label, description: 'konsey üyesi' })));
  else {
    const models = state.catalog[id] ?? [];
    if (model === undefined) {
      items = [
        ...models.map((m) => modelItem(id, m)).filter((i) => i.label.toLowerCase().includes(typed)),
        ...starts([...EFFORTS.map(effortItem), AUTO, { label: 'kapalı', description: 'konseyden çıkar' }, { label: 'açık', description: 'konseye al' }]),
      ];
    } else {
      const found = models.find((m) => m.id === model);
      items = found ? starts((found.efforts ?? EFFORTS).map(effortItem)) : [];
      // Efor isteğe bağlı: hiçbir şey yazılmadıysa Enter yalnız modeli gönderir.
      if (!typed && items[0]) items[0] = { ...items[0], description: 'Tab seçer · Enter eforsuz gönderir' };
    }
  }
  if (!items.length) return null;
  const exact = items.some((i) => i.label === query) || (model !== undefined && !query);
  return { from: composer.cursor - query.length, items, exact };
}

export function findMenu(state: AppState, composer: ComposerState): Menu | null {
  // Geçmişten çağrılan metinde ok tuşları geçmişte gezinmeye devam etsin.
  if (composer.index !== null) return null;
  const before = composer.text.slice(0, composer.cursor);
  const slash = /^\/([\w:-]*)$/.exec(composer.text);
  if (slash && before === composer.text) {
    const query = slash[1]!.toLowerCase();
    const all = [...COMMANDS, ...state.skills.filter((s) => !COMMANDS.some((c) => c.name === s.name))]
      .map((c) => ({ label: `/${c.name}`, description: c.description }));
    const starts = all.filter((c) => c.label.toLowerCase().startsWith(`/${query}`));
    const contains = query ? all.filter((c) => !starts.includes(c) && c.label.toLowerCase().includes(query)) : [];
    const items = [...starts, ...contains];
    return items.length ? { from: 0, items, exact: all.some((c) => c.label === composer.text) } : null;
  }
  const model = /^\/model\s+(?:(claude|codex|agy|chief|şef|sef)\s+)?([\w.:/[\]-]*)$/.exec(composer.text);
  if (model && before === composer.text) {
    const [, slot, query = ''] = model;
    const own = !slot ? state.target : (PROVIDERS as readonly string[]).includes(slot) ? slot as ProviderId : 'claude';
    // Hedef yazılmadıysa seçili ajanınkiler önce, diğerleri sonra.
    const items = (slot ? [own] : [own, ...PROVIDERS.filter((id) => id !== own)]).flatMap((id) => (state.catalog[id] ?? []).map((m) => modelItem(id, m)));
    const shown = [AUTO, ...items].filter((i) => i.label.toLowerCase().includes(query.toLowerCase()));
    return shown.length ? { from: composer.cursor - query.length, items: shown, exact: shown.some((i) => i.label === query) } : null;
  }
  if (before === composer.text) {
    const council = councilMenu(state, composer);
    if (council) return council;
  }
  const effort = /^\/effort\s+(?:(?:claude|codex|agy|chief|şef|sef)\s+)?([a-z]*)$/.exec(composer.text);
  if (effort && before === composer.text) {
    const items = [AUTO, ...EFFORTS.map(effortItem)].filter((i) => i.label.startsWith(effort[1]!));
    return items.length ? { from: composer.cursor - effort[1]!.length, items, exact: items.some((i) => i.label === effort[1]) } : null;
  }
  const at = /(?:^|\s)@(\S*)$/.exec(before);
  if (!at) return null;
  const query = at[1]!.toLowerCase();
  const ranked: string[][] = [[], [], []];
  for (const file of state.files) {
    const path = file.toLowerCase();
    if (/\s/.test(file)) continue; // @ref boşluk içeremez
    if (path.startsWith(query)) ranked[0]!.push(file);
    else if (path.slice(path.lastIndexOf('/') + 1).startsWith(query)) ranked[1]!.push(file);
    else if (path.includes(query)) ranked[2]!.push(file);
  }
  const items = ranked.flat().slice(0, MAX_ITEMS).map((file) => ({ label: `@${file}`, description: '' }));
  return items.length ? { from: composer.cursor - at[1]!.length - 1, items, exact: state.files.includes(at[1]!) } : null;
}

export function acceptMenu(composer: ComposerState, menu: Menu, index: number): ComposerState {
  const insert = `${menu.items[Math.min(index, menu.items.length - 1)]!.label} `;
  return {
    ...composer,
    text: composer.text.slice(0, menu.from) + insert + composer.text.slice(composer.cursor),
    cursor: menu.from + insert.length,
    index: null,
  };
}
