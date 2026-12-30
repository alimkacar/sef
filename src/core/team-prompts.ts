import { PlanSchema, VerdictSchema, type FileSlice, type Plan, type ProviderId, type Task, type Verdict } from '../contracts/index.js';
import { MAX_TASKS } from './plan.js';
import { block, jsonSchema, onlyJson, requestPrompt, type Result } from './prompts.js';

// Kurallar istemdedir: bütün ajanlar aynı sistem ekini (cache önekini) kullanır.
export const PLAN_JSON = jsonSchema(PlanSchema);
export const VERDICT_JSON = jsonSchema(VerdictSchema);

/** Şefe görünen uygulayıcı. Konseyde ad yerine harf verilir: kendi önerisini kayırmasın. */
export interface Worker { label: string; provider: ProviderId; proposed: boolean; /** kotası bu hızla yetmez */ tight?: boolean }

export const proposalInstruction = (request: string): string => [
  'Bu bir konsey görevidir. Başka modeller aynı isteğe senden bağımsız öneri yazıyor; şef en güçlü planı seçecek. İşi şimdi yapma, planla.',
  'Önce ilgili dosyaları incele. Bir varsayımı kısa bir komutla sınayabiliyorsan sına; buradaki değişiklikler atılır.',
  'Şu başlıklarla, toplam en çok 400 kelimeyle yaz (istek soruysa sınır yok):',
  '## Bulgular: doğruladığın bilgiler "yol:satır" ile. İstek soruysa asıl yanıt budur, eksiksiz yaz.',
  '## Yaklaşım: seçtiğin çözüm, neden en iyisi olduğu ve ciddi olarak düşünüp elediğin yol.',
  '## Adımlar: dosyalar, sıra ve paralel yapılabilecek parçalar.',
  '## Riskler: gerçekten bozulabilecek şeyler; yoksa "yok".',
  'Modelini veya sağlayıcını yazma.',
  `\nİstek:\n${request}`,
].join('\n');

/** chief: /orch'ta şefin listedeki adı. Tek görevi şefin kendisi yapar; başka ajan projeyi baştan okurdu. */
const planRules = (chief: string | undefined): string => [
  '- findings: görevlerin dayanacağı doğrulanmış bilgiler, "yol:satır" ile. Başkası yeniden aramasın.',
  '- decisions: sonucu değiştiren kararlar ve kısa gerekçesi; en çok 6.',
  '- questions: kodla çözülemeyen ve sonucu değiştiren kullanıcı kararları; yoksa boş. Kendin makul karar verebileceğin şeyi sorma.',
  `- tasks: 0-${MAX_TASKS} görev. İstek yalnız soruysa boş bırak. Bağımsız parçaları farklı uygulayıcılara paralel dağıt; iş bölünmüyorsa TEK görev ver, yapay olarak bölme. Sıkı bağlı değişiklikleri aynı görevde tut.`,
  '- Ayrı test, inceleme, doğrulama veya belge görevi AÇMA. Her uygulayıcı kendi işini dener; birleştirmeyi ve son testi sen yapacaksın.',
  '- id: kısa ve benzersiz, örneğin g1. dependsOn: yalnız önceki görevin sonucunu gerçekten gerektirenler.',
  `- worker: "Uygulayıcılar" listesinden bir ad. Birden çok görevi farklı uygulayıcılara ver, paralel çalışabilsinler.${chief
    ? ` Tek görevse worker "${chief}" olsun: o sensin, projeyi zaten okudun ve kaldığın yerden sürdürürsün. Kullanıcı başka ajan istediyse ona ver.` : ''}`,
  '- instruction: planı görmeyen birinin de yapabileceği kadar açık olsun; paralel görevlerin paylaştığı arayüz, ad ve imzaları birebir yaz.',
  '- acceptance: işin bittiğini gösteren 1-4 somut ölçüt.',
  '- files: değişecek veya oluşturulacak dosyalar. Birbirine bağlı olmayan iki görev aynı dosyayı alamaz.',
  '- effort: normal iş high; zor veya çok dosyalı iş xhigh; en zor iş max.',
  '- risk: yalnız hata pahalıysa doldur: yetki ve güvenlik, veri kaybı veya veri geçişi, para, eşzamanlılık, dışarıya açık arayüzün kırılması. Doluysa sonuç bağımsız bir ajana bir kez denetletilir. Diğer bütün işlerde boş metin.',
].join('\n');

export function planPrompt(input: {
  proposals: readonly Result[]; workers: readonly Worker[]; chief?: string | undefined; slices: readonly FileSlice[]; history: string; request: string;
}): string {
  return requestPrompt({
    history: input.history, slices: input.slices, results: input.proposals,
    instruction: [
      input.proposals.length
        ? [
          'Bu işin şefisin. "Öneri" blokları aynı isteğe birbirinden bağımsız yazılmış planlardır. İşi şimdi yapma.',
          'Önerileri harmanlama, SEÇ: kanıtı en sağlam ve en yalın olanı omurga al. Ötekinden yalnız omurgadaki bir hatayı veya atlanmış durumu gösteren maddeyi, kanıtını koda bakarak doğruladıktan sonra ekle.',
          'Sonucu değiştiren her ayrılığı decisions\'a "Ayrılık: konu" başlığıyla yaz; gerekçede iki görüşü ve seçimini söyle. Kod ayrılığı çözmüyorsa ve bu bir kullanıcı tercihiyse kendin seçme, iki seçeneğiyle questions\'a yaz.',
        ].join('\n')
        : 'Bu işin şefisin. Projeyi planlamaya yetecek kadar incele ve işi bir plana dök. İşi şimdi yapma.',
      planRules(input.chief),
      `Uygulayıcılar: ${input.workers.map((w) => `${w.label}${w.tight ? ' (kotası dar)' : ''}`).join(', ')}. ${input.workers.some((w) => w.tight) && !input.workers.every((w) => w.tight)
        ? 'Kotası dar olana yalnız küçük iş ver, hacimli işi ötekilere bırak. ' : ''}Hepsi dosya yazabilir, komut çalıştırabilir ve aynı anda, birbirinden yalıtılmış kopyalarda çalışır.`,
      onlyJson(PLAN_JSON),
      `İstek:\n${input.request}`,
    ].join('\n\n'),
  });
}

export const revisePrompt = (note: string): string => [
  'Kullanıcı planı gördü ve şunu yazdı:', note,
  'Planı buna göre düzelt; değişmesi gerekmeyen kısımları koru. Yanıtlanan soruyu questions listesinden çıkar. Yanıtın yine YALNIZ aynı şemada tam plan (JSON) olsun.',
].join('\n\n');

/** fresh: ajan bu işte daha önce öneri yazmadı, plan veya görev yapmadı. */
export function workPrompt(input: { task: Task; plan: Plan; fresh: boolean; files: readonly FileSlice[]; /** önceki ajanın yarım bıraktığı diff */ left?: string; history: string; results: readonly Result[]; conflicts: readonly string[] }): string {
  const { task, plan } = input;
  return requestPrompt({
    history: input.history, slices: input.files, results: [...input.results, ...(input.left ? [{ label: 'yarım kalan çalışma', text: input.left }] : [])],
    instruction: [
      input.fresh ? '' : 'Plan onaylandı. Önceki önerinde plandan ayrılan ne varsa bırak; yalnız aşağıdaki görevi yap.',
      `Genel hedef: ${plan.goal}`,
      input.fresh && plan.findings.length ? `Doğrulanmış bilgiler (yeniden araştırma):\n- ${plan.findings.join('\n- ')}` : '',
      plan.decisions.length ? `Alınan kararlar:\n- ${plan.decisions.map((d) => `${d.topic}: ${d.decision}`).join('\n- ')}` : '',
      `Görevin: ${task.title}\n${task.instruction}`,
      task.files.length ? `Beklenen dosyalar: ${task.files.join(', ')}` : '',
      input.files.length ? 'DOSYA blokları klasöründeki güncel hallerdir; yeniden okumadan düzenle.' : '',
      task.acceptance.length ? `Bitti sayılması için:\n- ${task.acceptance.join('\n- ')}` : '',
      input.conflicts.length ? `Önceki görevler birleştirilirken şu dosyalarda çakışma işareti kaldı, önce onları çöz: ${input.conflicts.join(', ')}` : '',
      plan.tasks.length > 1 ? 'Diğer görevler başka ajanlarda, aynı anda sürüyor; onların dosyalarına dokunma. Eksik kalan parçaları şef birleştirirken tamamlayacak.' : '',
      input.left ? 'Bu göreve başlayan ajan sürdüremedi. "yarım kalan çalışma" onun diff\'idir ve klasöründe YOKTUR; doğru bulduğun kısmını kullan, gerisini bırak.' : '',
      'İşi bitir ve değiştirdiğin kısmı deneyen en kısa komutu çalıştır. Sonunda 2-5 satırla yaz: ne yaptın, hangi komutla denedin, ne açık kaldı.',
    ].filter(Boolean).join('\n\n'),
  });
}

export function finalPrompt(input: {
  plan: Plan; results: readonly Result[]; conflicts: readonly string[];
  /** Planı yapan oturum değilse: isteği ve konuşmayı da görmeli. */ unaware?: { request: string; history: string };
}): string {
  const { plan, unaware } = input;
  const context = unaware ? [`Kullanıcının isteği:\n${unaware.request}`, `Plan: ${plan.goal}`, plan.findings.length ? `Bulgular:\n- ${plan.findings.join('\n- ')}` : ''].filter(Boolean).join('\n\n') : '';
  const history = unaware?.history ?? '';
  if (!plan.tasks.length) {
    return requestPrompt({ history, instruction: [context, 'Dosya değişikliği gerekmedi. Topladığın bilgiyle kullanıcının isteğini şimdi tam olarak yanıtla. Önerilerden ve bu süreçten söz etme.'].filter(Boolean).join('\n\n') });
  }
  return requestPrompt({
    history, results: input.results,
    instruction: [
      context,
      'Görevler bitti. Bütün ajanların değişiklikleri çalışma klasörüne birleştirildi; sonuç raporları yukarıda.',
      input.conflicts.length ? `1. Şu dosyalarda çakışma işareti var, iki tarafın amacını koruyarak çöz: ${input.conflicts.join(', ')}` : '1. Parçaların birbirine uyduğundan emin ol; eksik bağlantıyı tamamla.',
      '2. Projenin kendi derleme veya test komutunu BİR KEZ çalıştır. Hata varsa düzelt ve yalnız düzelttiğin kısmı yeniden dene. Çalıştırılabilir bir şey yoksa atla.',
      '3. Kullanıcıya kısa ve tutarlı tek bir yanıt yaz: ne değişti, neyle denendi, ne açık kaldı. Harflerden ve iç süreçten söz etme. Diff kullanıcının onayına kendiliğinden sunulacak.',
    ].filter(Boolean).join('\n'),
  });
}

const MAX_DIFF_CHARS = 60_000;
/** Denetçi temiz oturumdadır, sonucun bulunduğu bir kopyada çalışır ve yazarın gerekçesini görmez. */
export const reviewPrompt = (input: { request: string; risk: string; diff: string }): string => [
  block('SONUC', 'değişiklik', input.diff.length > MAX_DIFF_CHARS ? `${input.diff.slice(0, MAX_DIFF_CHARS)}\n[kırpıldı; tamamı çalışma klasöründe]` : input.diff),
  `Kullanıcının isteği:\n${input.request}`,
  `Denetim nedeni: ${input.risk}`,
  [
    'Yukarıdaki değişikliği başka ajanlar yaptı; çalışma klasöründe uygulanmış halde. Denetim nedenine odaklanarak incele. Dosya değiştirme.',
    '- Yalnız kullanıcının bilmeden onaylaması zararlı olacak gerçek hataları yaz. Üslup, tercih, ek test isteği ve olası iyileştirme yazma; emin değilsen yazma.',
    '- Sorun yoksa issues boş.',
    onlyJson(VERDICT_JSON),
  ].join('\n'),
].join('\n\n');

export const fixPrompt = (verdict: Verdict): string => [
  `Bağımsız denetim birleşik sonuçta şunları buldu:\n${verdictText(verdict)}`,
  'Haklı olanları çalışma klasöründe düzelt ve kısa bir komutla dene. Katılmadığını uygulama, nedenini yaz. Sonunda her bulgu için bir satır yaz: düzeltildi mi, neden düzeltilmedi.',
].join('\n\n');

export const verdictText = (verdict: Verdict): string =>
  verdict.issues.map((i) => `- ${i.path}: ${i.problem} Öneri: ${i.fix}`).join('\n') || 'Sorun bulunmadı.';

/** Kullanıcının onayladığı metin; burada harflerin kim olduğu açıktır. */
export function renderPlan(plan: Plan, workers: readonly Worker[]): string {
  const name = (label: string): string => workers.find((w) => w.label === label)?.provider ?? label;
  const section = (title: string, lines: readonly string[]): string => (lines.length ? `## ${title}\n${lines.join('\n')}` : '');
  const many = plan.tasks.length > 1;
  return [
    plan.goal,
    section('Yanıtın gereken sorular', plan.questions.map((q, i) => `${i + 1}. ${q}`)),
    section('Görevler', plan.tasks.map((t, i) => [
      `${i + 1}. **${t.title}**: ${name(t.worker)}, efor ${t.effort}`,
      ...(t.files.length ? [`   Dosyalar: ${t.files.join(', ')}`] : []),
      ...(t.dependsOn.length ? [`   Önce: ${t.dependsOn.map((d) => plan.tasks.find((x) => x.id === d)?.title ?? d).join(', ')}`] : []),
      ...t.acceptance.map((a) => `   - ${a}`),
    ].join('\n'))),
    section('Kararlar', plan.decisions.map((d) => `- **${d.topic}**: ${d.decision}${d.reason ? ` (${d.reason})` : ''}`)),
    section('Son adım', plan.tasks.length ? [
      ...(many ? ['- Şef değişiklikleri birleştirir ve projenin testini bir kez koşar'] : []),
      ...(plan.risk ? [`- Başka bir model sonucu bir kez denetler: ${plan.risk}`] : []),
      '- Diff onayına gelir; onaylamadan projen değişmez',
    ] : []),
  ].filter(Boolean).join('\n\n');
}
