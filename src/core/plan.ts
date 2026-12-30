import type { Plan } from '../contracts/index.js';

export const MAX_TASKS = 6;

/** Saf doğrulama; boş liste = geçerli plan. */
export function validatePlan({ tasks }: Plan, workers: readonly { label: string }[]): string[] {
  const errors: string[] = [];
  if (tasks.length > MAX_TASKS) errors.push(`En çok ${MAX_TASKS} görev olabilir: ${tasks.length}`);
  const ids = new Set<string>();
  for (const task of tasks) {
    if (!/^[a-z][\w-]{0,23}$/.test(task.id) || RESERVED.includes(task.id)) errors.push(`Geçersiz görev id: "${task.id}" (g1 gibi yaz)`);
    if (ids.has(task.id)) errors.push(`Yinelenen görev id: ${task.id}`);
    ids.add(task.id);
    if (!workers.some((w) => w.label === task.worker)) errors.push(`${task.id}: olmayan uygulayıcı ${task.worker}`);
  }
  const missing = tasks.flatMap((t) => t.dependsOn.filter((d) => !ids.has(d)).map((d) => `${t.id}: olmayan bağımlılık ${d}`));
  if (missing.length) return [...errors, ...missing];

  /** Görevin doğrudan ve dolaylı beklediği her şey. */
  const before = new Map<string, Set<string>>();
  for (let grew = true; grew;) {
    grew = false;
    for (const task of tasks) {
      if (before.has(task.id) || !task.dependsOn.every((d) => before.has(d))) continue;
      before.set(task.id, new Set(task.dependsOn.flatMap((d) => [d, ...before.get(d)!])));
      grew = true;
    }
  }
  if (before.size < ids.size) return [...errors, 'Görev bağımlılıklarında döngü var'];
  // Aynı anda çalışan iki görev aynı dosyayı değiştirmesin: çakışma baştan önlenir.
  tasks.forEach((a, i) => tasks.slice(i + 1).forEach((b) => {
    if (before.get(a.id)!.has(b.id) || before.get(b.id)!.has(a.id)) return;
    const shared = a.files.filter((f) => b.files.includes(f));
    if (shared.length) errors.push(`${shared.join(', ')} hem ${a.id} hem ${b.id} görevinde; tek görevde topla veya birini diğerine bağla`);
  }));
  return errors;
}

/** Şefin ekrandaki kendi adımları. */
export const RESERVED: readonly string[] = ['chief', 'final', 'review'];
