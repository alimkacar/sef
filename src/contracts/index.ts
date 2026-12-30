/** Ortak sözleşme. */
import { z } from 'zod';

export const PROVIDERS = ['claude', 'codex', 'agy'] as const;
export type ProviderId = (typeof PROVIDERS)[number];
/** Konseyin yedeği: açıkça `açık` denmedikçe yalnız iki uygun üye yoksa katılır. İlk gerçek konseyde önerisi 370 sn sürdü, ötekiler 71 sn'de hazırdı. */
export const RESERVE: ProviderId = 'agy';
export type Mode = 'direct' | 'compare' | 'orch' | 'council';
/** Üç CLI'ın ortak düzeyleri, artan sırada. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];
/** Şefin seçebilecekleri: hız için kaliteden kısılamaz. Daha düşüğünü yalnız kullanıcı seçer. */
export const TASK_EFFORTS = ['high', 'xhigh', 'max'] as const;

// --- Modelden gelen yapılar (her zaman çalışma zamanında doğrulanır) ---
// OpenAI strict şema uyumu: bütün alanlar zorunlu, opsiyonel alan yok.
export const TaskSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  worker: z.string(), // "Uygulayıcılar" listesindeki ad
  instruction: z.string(),
  acceptance: z.array(z.string()), // işin bittiğini gösteren ölçütler
  files: z.array(z.string()), // değişmesi veya oluşturulması beklenen dosyalar
  dependsOn: z.array(z.string()),
  effort: z.enum(TASK_EFFORTS),
});
/** Şefin planı: /orch'ta doğrudan, /konsey'de üyelerin önerilerinden. */
export const PlanSchema = z.strictObject({
  goal: z.string(),
  findings: z.array(z.string()), // yeniden araştırılmayacak bilgiler
  decisions: z.array(z.strictObject({ topic: z.string(), decision: z.string(), reason: z.string() })),
  questions: z.array(z.string()), // yalnız kullanıcının karar verebileceği
  tasks: z.array(TaskSchema), // iş gerekmiyorsa boş
  risk: z.string(), // bağımsız denetim gerektiren risk; yoksa boş
});
/** Bağımsız denetim: yalnız planın riskli bulduğu işte, bir kez. */
export const VerdictSchema = z.strictObject({
  issues: z.array(z.strictObject({ path: z.string(), problem: z.string(), fix: z.string() })),
});
export type Task = z.infer<typeof TaskSchema>;
export type Plan = z.infer<typeof PlanSchema>;
export type Verdict = z.infer<typeof VerdictSchema>;
export type JsonSchema = Record<string, unknown>;

// --- Sağlayıcı ---
export interface ProviderRequest {
  taskId: string;
  model?: string;
  /** Yoksa CLI'ın kendi ayarı geçerlidir. */
  effort?: Effort;
  /** Sabit rol metni. Aynı profil için bayt bayt aynı olmalı (cache öneki). */
  system: string;
  /** Yarı sabit bağlam önce, dinamik görev en sonda. */
  prompt: string;
  schema?: JsonSchema;
  /** Verilirse o oturum sürdürülür; yoksa temiz oturum. */
  sessionId?: string;
  /** Ajanın masası: burada dosya yazar, komut çalıştırır; dışına yazamaz. */
  desk: string;
  /** Toplam süre sınırı; aşılırsa error:timeout. */
  timeoutMs: number;
}
/** input: cache'ten okunmayan ve cache'e yazılmayan girdi. Toplam girdi = input + cacheRead + cacheWrite. */
export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; /** son model çağrısının toplam girdisi */ context?: number }
export type ErrorCode = 'not_installed' | 'auth' | 'quota' | 'timeout' | 'crash' | 'protocol' | 'unsupported' | 'session_lost' | 'unknown';
export type AgentEvent =
  | { type: 'started'; sessionId: string }
  /** Yanıtlayan gerçek model; CLI bildirmezse gelmez. */
  | { type: 'model'; name: string }
  | { type: 'delta'; text: string }
  | { type: 'usage'; usage: Usage }
  /** Kullanılan araç; detail dosya, desen veya komuttur. */
  | { type: 'tool'; name: string; detail: string }
  /** schema verildiyse structured ayrıştırılmış ve zorunludur; yoksa error:protocol. */
  | { type: 'done'; text: string; structured?: unknown; sessionId?: string }
  | { type: 'error'; code: ErrorCode; message: string }
  | { type: 'cancelled' };
export interface QuotaWindow { label: '5s' | '7g'; usedPercent: number; resetsAt?: number /* epoch ms */ }
export interface Quota { windows: QuotaWindow[] }
export interface ProviderHealth { available: boolean; authMode: 'subscription' | 'api' | 'unknown'; reason?: string }
/** efforts yoksa sağlayıcının genel düzeyleri geçerlidir; boşsa model efor almaz. */
export interface ModelInfo { id: string; efforts?: readonly Effort[]; note?: string }
/** Model ve eforu seçilebilen yerler; chief: baş ajan (/orch ve /konsey planı, sentezi). */
export type ModelSlot = ProviderId | 'chief';
/** Konsey üyesinin ayarı; boş alanlarda /model ve /effort seçimi, o da yoksa CLI'ın ayarı geçerlidir. */
export interface Seat { model?: string; effort?: Effort; /** yok: varsayılan (yedekte bekler); false: kullanıcı açtı */ off?: boolean }
export type Council = Partial<Record<ProviderId, Seat>>;
export interface Provider {
  readonly id: ProviderId;
  readonly capabilities: {
    resume: boolean;
    /** schema, süren oturumun cache'ini bozmadan bayrakla verilebilir; yoksa şema istemdedir. */ schemaInSession: boolean;
    /** İçeriği istemde verilen dosyayı kendi aracıyla okumadan düzenleyebilir (Claude'un Edit'i önce Read ister). */ takesFiles: boolean;
    /** Kabul edilen düzeyler, artan sırada. */ efforts: readonly Effort[];
  };
  /** Kurulum ve giriş denetimi; model çağrısı yapmaz, sonucu önbelleklenebilir. */
  probe(): Promise<ProviderHealth>;
  /** Hiç throw etmez. Tam olarak bir terminal olay (done|error|cancelled) ile biter. */
  run(req: ProviderRequest, signal: AbortSignal): AsyncIterable<AgentEvent>;
  /** Beklenen istek için süreci önceden açar; model çağrısı yapmaz. */
  warm?(req: Pick<ProviderRequest, 'model' | 'effort' | 'system' | 'desk' | 'sessionId'>): void;
  /** keep dışındaki oturumların bekleyen süreçlerini kapatır. */
  release?(keep: readonly string[]): void;
  /** Seçilebilen modeller; model çağrısı yapmaz. */
  models?(): Promise<readonly ModelInfo[]>;
  /** Proje kökünden kendiliğinden yüklediği yönerge dosyaları (AGENTS.md gibi); kalanını sef verir. */
  rules?(): readonly string[];
  /** Son bilinen kota; model çağrısı yapmaz. */
  quota(): Promise<Quota | null>;
  /** Başlattığı bütün alt süreçleri kapatır; idempotent. */
  dispose(): Promise<void>;
}

// --- Çalışma alanı ---
export interface FileSlice { ref: string; path: string; text: string }
export interface Review {
  diff: string; // unified diff, git üretir
  diffHash: string;
  files: { path: string; kind: 'new' | 'changed' | 'deleted'; added: number; removed: number }[];
  /** Boş değilse uygulanamaz. */ conflicts: { path: string; reason: string }[];
}
export type ApplyResult = { ok: true; files: string[] } | { ok: false; reason: string; rolledBack: boolean };
/**
 * Proje ve ajanların masaları. Masa, projenin ajana ait yalıtılmış kopyasıdır; sürüm, içeriğin değişmez kaydıdır.
 * Projeye yalnız apply yazar.
 */
export interface Workspace {
  readonly root: string;
  listFiles(): Promise<string[]>;
  /** Kök dışı, gizli ve ikili dosyada hata atar. */
  read(ref: string): Promise<FileSlice>;
  /** Yeni çalışma: okuma önbelleğini boşaltır. */
  beginRun(): void;
  /** Projenin şu anki hali. data: masalara yalnız kopya olarak giden veri; skipped: hiç verilmeyenler. */
  snapshot(): Promise<{ version: string; data: string[]; skipped: string[] }>;
  /** İki sürüm arasında değişen dosyalar; sürüm artık yoksa boş. */
  changed(from: string, to: string): Promise<string[]>;
  /** Masayı sürüme getirir; sürüm verilmezse kaldığı yerden sürer. Klasörünü döndürür. */
  openDesk(name: string, version?: string): Promise<string>;
  /** Sürümleri masaya birleştirir; çakışan dosyaları döndürür. */
  merge(desk: string, versions: readonly string[]): Promise<string[]>;
  /** Çakışma işareti kalan dosyalar. */
  unresolved(desk: string, files: readonly string[]): Promise<string[]>;
  /** Masadaki değişiklikleri sürüm yapar. files: değişenler; left: alınmayanlar (gizli, büyük, sembolik bağ). */
  save(desk: string, title: string): Promise<{ version: string; files: string[]; left: string[] }>;
  review(base: string, version: string): Promise<Review>;
  /** at: uygulamanın kimliği (çalışmanın başlangıç zamanı); geri alma hangi turun geri alındığını bununla bildirir. */
  apply(review: Review, approvedDiffHash: string, at?: number): Promise<ApplyResult>;
  /** Son uygulanan değişikliği geri alır; sonradan değişen dosya varsa hiçbir şey yazmaz. Geri alınacak yoksa undefined. */
  undo(): Promise<(ApplyResult & { at: number }) | undefined>;
  dispose(): Promise<void>;
}

// --- Arayüz durumu ---
export type TaskStatus = 'waiting' | 'running' | 'done' | 'error' | 'cancelled' | 'skipped';
export interface TaskView {
  id: string; provider: ProviderId; title: string; status: TaskStatus;
  text: string; model?: string; effort?: Effort; startedAt?: number; endedAt?: number; usage?: Usage; error?: string; notice?: string;
  /** Kullanılan araçlar, sırayla. */ log?: string[];
  /** log satırlarının zamanı (epoch ms); aynı uzunluk ve sıra. */ logAt?: number[];
  /** Sonucunu beklediği görevlerin id'leri. */ dependsOn?: string[];
  /** Bu görevin değiştirdiği dosya sayısı. */ changed?: number;
}
/** Bitmiş bir soru-yanıt turu. */
export interface Turn {
  at: number; endedAt?: number; prompt: string; mode: Mode; summary: string;
  tasks: { provider: ProviderId; title: string; status: TaskStatus; text: string; error?: string; tools?: number; model?: string; usage?: Usage }[];
  /** summary şefin sentezidir; yanıtların dökümü değildir. */ synthesized?: boolean;
  /** Önerilen değişikliğin sonucu. */ decision?: Decision;
  /** Konseyin planı (okunur metin). */ plan?: string;
}
/** Özetin başına kodun yazdığı uyarı listelerinin başlıkları; arayüz bunları ayrı renkte gösterir ve sayar. */
export const ALERTS = { failed: 'Tamamlanamayan görevler:', open: 'Bağımsız denetimin bulguları:' } as const;
export type Decision = 'pending' | 'applied' | 'rejected' | 'failed' | 'revised' | 'undone';
export interface Skill { name: string; description: string; dir: string; text: string }
/** proposing: konsey üyeleri öneri yazıyor; approval: plan kullanıcının onayını bekliyor. */
export type Phase = 'idle' | 'proposing' | 'planning' | 'approval' | 'running' | 'merging' | 'review' | 'applying';
export interface AppState {
  root: string; /** ekrandaki son turdan öncekiler */ history: readonly Turn[]; skills: readonly Skill[]; /** @ tamamlama için */ files: readonly string[];
  mode: Mode; /** süren/son çalıştırmanın modu; mode kalıcı tercihtir */ activeMode?: Mode; chief: string; target: ProviderId; /** kullanıcının seçtiği düzey; yoksa CLI'ın kendi ayarı */ efforts: Partial<Record<ModelSlot, Effort>>;
  council: Council; /** konseyin planı; questions: yanıt bekleyen soru sayısı (varsa boş Enter onaylamaz) */ plan?: { text: string; questions: number };
  /** kullanıcının seçtiği model; yoksa CLI'ın kendi ayarı */ models: Partial<Record<ModelSlot, string>>; catalog: Partial<Record<ProviderId, readonly ModelInfo[]>>; phase: Phase; runStartedAt?: number;
  prompt?: string; /** modellere gönderilen dosya ref'leri */ sentRefs: string[]; tasks: TaskView[]; summary: string; synthesized?: boolean; decision?: Decision; review?: Review;
  quotas: Partial<Record<ProviderId, Quota>>; health: Partial<Record<ProviderId, ProviderHealth>>; message?: { level: 'info' | 'error'; text: string };
}
export interface Controller {
  /** Değişmez anlık görüntü; bildirimler en sık 66 ms'de bir gelir. */
  getSnapshot(): AppState;
  subscribe(fn: () => void): () => void;
  submit(input: string): void;
  cancel(): void;
  /** approval: boş metin planı onaylar (soru varsa onaylamaz), dolu metin baş ajana düzeltme notudur. */
  answerPlan(note: string): void;
  approve(diffHash: string): void;
  reject(): void;
  /** İncelenen değişikliği atmadan düzelttirir; sonuç yeniden incelemeye gelir. */
  revise(note: string): void;
  dispose(): Promise<void>;
}
