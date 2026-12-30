# sef mimarisi
TypeScript (ESM, NodeNext), Ink 8, zod 4, vitest. Arayüz dili Türkçe. Tipler: `src/contracts/index.ts`.

| Katman | Yer | Görevi |
|---|---|---|
| Masalar | `workspace/` | Ajanların çalıştığı yalıtılmış kopyalar, birleştirme, diff, projeye yazma |
| Sağlayıcılar | `providers/` | CLI'ları çalıştırır, olaylarını ortak biçime çevirir, sandbox sınırını verir |
| Çekirdek | `core/` | Konuşma, oturumlar, `team.ts` (şefli iş), ölçüm |
| Arayüz | `ui/`, `bridge/` | Terminal ekranı; yerel uygulama için JSON köprüsü |

## Masalar (`workspace/desks.ts`)
- Yer: `~/.local/state/sef/work/<proje>-<özet>/<pencere>/`. `repo.git` sef'in kendi deposudur; her masa onun bir worktree'sidir. Kullanıcının klasörüne ve git geçmişine yazılmaz. İki pencere ayrı takım kullanır (`lock`).
- Adlar: `claude`, `codex`, `agy` (konuşma ve ilk iş), `<ajan>-2` (aynı ajanın paralel ikinci işi), `sef` (şefin planı ve birleştirme), `<ajan>-denetim`.
- `snapshot`: projenin kaydedilmemiş değişiklikler dahil hali. Alınmayan: `.gitignore`, gizli dosyalar (`policy.ts`), 10 MB üstü, alt depolar, kod dışı toplamı 100 MB'ı aşan projede ağır veri klasörleri (`data.ts`, `heavyParts`; kod dosyası hiçbir zaman veri sayılmaz).
- Veri ve bağımlılık (`data.ts`): yok sayılan klasörler, büyük dosyalar ve ağır klasörler masaya APFS klonu olarak gider, içlerindeki gizli dosyalar ayıklanır, değişince yenilenir. Sürüme girmez. Klon desteklenmiyorsa verilmez (gerçek kopya yapılmaz). macOS'ta dosya sistemi `mount` çıktısından okunur: `cp -c` desteklenmeyen diskte sessizce gerçek kopya yapar, Node'un zorunlu klon bayrağı ise macOS'ta hiç çalışmaz. Açılış en çok 3 sn bekler. `.venv` bağlanır.
- `save`: masadaki değişikliği sürüm yapar; gizli, büyük ve sembolik bağlı dosyalar alınmaz ve görevde yazılır.
- `merge`: başka masaların sürümünü birleştirir; çakışan dosya işaretli kalır, sonraki ajan çözer. İşaret kalırsa inceleme uygulanamaz.
- `apply` (`writer.ts`): onay `diffHash`'e bağlıdır. Yazmadan önce her dosyanın hâlâ başlangıçtaki halinde olduğu denetlenir; yazma atomiktir, hatada geri alınır.
- `undo` (`/geri`): uygulanan sürüm çiftleri deponun `refs/sef/uygulanan/<zaman>` ref'lerinde durur (en çok 20), sef kapansa da kalır. Aynı yazma yolu ters yönde kullanılır: dosyalar uygulanan halde değilse hiçbir şey yazılmaz. Tur geçmişte `undone` olur.
- Ortak bağlam (`context.ts`): model çağrısı olmadan üretilir. Yeni oturum ilk mesajında dosya haritasını (`HARITA`, en çok 3.000 harf; büyük projede klasör başına sayı) alır: her ajan aynı listeyi yeniden çıkarmaz. Görevin dosyaları isteme hazır konur (`deskFiles`, toplam 24.000 harf): yeni oturumda hepsi, sürende yalnız değişenler. Claude hariç (`takesFiles`): Edit aracı dosyayı önce Read ile okumuş olmayı ister.
- Yönergeler: her CLI yalnız kendi dosyasını yükler (`Provider.rules`: Claude `CLAUDE.md`, o da klasöre güvenildiyse; Codex `AGENTS.md`; agy `AGENTS.md` ve `GEMINI.md`). Kalanı `invoke`, yeni oturumun ilk mesajında `KURAL` bloğu olarak verir. Sistem istemine konmaz: dosya değişince süreç havuzu ve önbellek bozulmasın. Aynı metin ikinci kez verilmez.

## Şefli iş (`core/team.ts`)
Tek motor: `[öneriler] → plan → [onay] → paralel iş → birleştirme → [denetim] → inceleme`. Fazlar: `proposing`, `planning`, `approval`, `running`, `merging`, `review`.
- Öneri yalnız `/konsey`'dedir: üyeler paralel ve birbirini görmeden yazar (`seatsFor`: Claude ve Codex; `RESERVE` olan agy yalnız ikisinden biri uygun değilse veya kullanıcı `açık` dediyse). Harfleri her çalışmada karışır; şef kimin yazdığını görmez. Düşen üye kalanları durdurmaz. Yalnız süresi dolan üye iş yapmaya aday kalır. İki öneri hazır olunca kalanlar en çok bir o kadar süre daha beklenir (en az 60 sn): ilk gerçek konseyde iki öneri 71 sn'de hazırken üçüncüsü 370 sn sürmüştü.
- Plan (`PlanSchema`, `validatePlan`): 0-6 görev. Konseyde şef harmanlamaz, bir öneriyi omurga alır; ayrılıklar `decisions`'ta "Ayrılık: …" olarak, kullanıcı tercihi gerektirenler `questions`'ta görünür. Birbirine bağlı olmayan iki görev aynı dosyayı alamaz. Geçersiz plan aynı oturumda düzeltilir. Onay `/konsey`'de her zaman, `/orch`'ta yalnız şefin sorusu varsa istenir.
- İş: ajan başına en çok iki görev aynı anda. İlki ajanın ana masasında ve oturumunda, paralel ikincisi geçici masada. `/orch`'ta şef kendine düşen görevi planladığı oturumda ve masada yapar: projeyi okumuştur, ayrı bir oturum baştan okurdu (ilk denemede o işin %15'i). İş bölünmüyorsa tek görevi kendine verir. Bağımlı görev öncekilerin sürümü birleştirilmiş masada başlar ve ajana, bildiği dosyalardan hangilerinin değiştiği söylenir. Düşen görevin bağımlısı atlanır, diğerlerinin işi kalır.
- Birleştirme: şef sonuçları kendi masasında birleştirir, çakışmayı çözer, projenin testini bir kez koşar ve yanıtı yazar. Tek görevde bu çağrı yoktur; sıfır görevde şef yalnız yanıtlar.
- Devir: `quota` veya `auth` ile düşen ajan `run.spent`'e yazılır ve o çalışmada bir daha denenmez. Görev, payı uygun olan başka ajana temiz masada verilir; yarım değişiklik yalnız diff olarak isteme girer. Şef düşerse `backupChief` (Claude ↔ Codex) yeni oturumda konuşma geçmişi, istek ve planla sürdürür.
- Denetim: yalnız `plan.risk` doluysa, bir kez; önce işi yapmamış sağlayıcı seçilir. Bulgu varsa şef bir kez düzeltir. Bulgular `summary` başına `ALERTS.open` başlığıyla yazılır.

Çağrı sayısı (n görev): `/orch` 1 görevde 2, n görevde n+2. `/konsey` buna üye sayısını ekler. Riskte +1, bulgu varsa +2.

Kural: yeni bir kontrol adımı eklenmez; kontrol gerekiyorsa var olan dört noktadan birine girer (ajanın denemesi, şefin tek testi, riskte tek denetim, kullanıcı onayı).

## Oturum, geçmiş, ayar
- Konuşma boyunca süren oturumlar (`SessionKey`): her ajanın bir, şefin bir (`sef-<sağlayıcı>`). Soru, `/compare`, `/orch` ve `/konsey` hepsi `converse` üzerinden bunları sürdürür; proje her işte baştan okunmaz. Denetim ve paralel ikinci iş temiz oturumdadır.
- Oturuma yalnız görmediği verilir: kaçırdığı turlar (`historyBlock`, en çok 24.000 karakter; kendi katıldığı turun planı yeniden gönderilmez), onay sonucu ve masasını son gördüğünden beri değişen dosyaların adları (`Session.version`).
- Şefli işte 60 bin token'ı aşmış ve önbelleği soğumuş (55 dk veya model değişimi) oturum yenilenir; tek ajanda yalnız uyarılır.
- Tek ajanın değişikliği de incelemeye gelir. Reddedilen değişiklik masadan silinir. `/compare` değişiklikleri uygulanmaz.
- Düzeltme (`revise`): sonucun sahibi (tek görevde ajan, birleştirmede şef) aynı oturum ve masada sürdürür; diff yine projenin ilk haline göre çıkar. Olmazsa önceki inceleme geri gelir.
- `session_lost` geçmişle bir kez yeni oturum açar. Kota, giriş, zaman aşımı ve iptal oturumu silmez; `crash`/`protocol`/`unknown` üst üste ikincide yeniler.
- Model: kullanıcının seçimi > CLI ayarı; şef `models.chief` > `models.claude` > `opus`. Efor: kullanıcı > plan > CLI.
- Kota (`core/quota.ts`): %90'ı geçen ajana iş verilmez, konseyde yerine yedek girer; başka uygun ajan yoksa kalır. `isTight`: kalan pay < sıfırlanmaya kalan sürenin oranı; şefin istemine "kotası dar" olarak girer ve payı daralan şef tek işi kendine almaz. Claude kotasını ancak ilk yanıtta bildirdiği için son bilinenler `quotas.json`'da saklanır, sıfırlanan pencere atılır. Ücretli API'ye geçiş yok.
- Konuşmalar `~/.local/state/sef/sessions/<kök özeti>/<id>.json` (0600), kilidi bir pencerededir. `-p` geçmişe dokunmaz.

## Sağlayıcılar
Ortak sınır `providers/shared/access.ts`: masa yazılır; araç zinciri ve skill klasörleri okunur; ev dizini ve proje kapalı; ağ yalnız `REGISTRIES`. Masada ayrıca gizli dosya kuralı yoktur, çünkü oraya hiç kopyalanmazlar; genel `*.pem`/`credentials*` kuralı paketleri bozar. API anahtarları alt süreç ortamından silinir.
- Claude: kalıcı `claude -p` süreci, `cwd` masa. `--permission-mode dontAsk --append-system-prompt`, araçlar `Read,Skill,Edit,Write,Bash`: ilk gerçek denemede 12 araç çağrısının hiçbiri Grep veya Glob değildi, tanımları ise her adımda yeniden okunuyordu. `--settings` ile OS sandbox'ı zorunludur (`failIfUnavailable`, `allowUnsandboxedCommands: false`), hook'lar kapalıdır. Proje ayarları yalnız klasöre Claude Code'da güvenildiyse yüklenir. Kendi oturumunda `--json-schema` önbelleği bozduğundan şema istemdedir.
- Başlangıç metni: araç tanımı, talimat ve skill listesi oturumdaki her araç adımında yeniden okunur; en büyük gizli maliyet budur. Claude'da commit/PR yönergesi kapalı, skill açıklamaları 80 harf (`skillListingMaxDescChars`; geçersiz değer bütün ayarları düşürür, en az 1); skill'in tamamı açılınca yüklenir. Codex'te `goals` ve alt ajanlar (`agents.enabled=false`) kapalı. Gerçek Mac'te 85 skill ile `/context` ölçümü: 200 harfte 20,4 binden 14,9 bin token'a indi (31 Aralık 2026).
- Codex: tek `codex app-server`, thread başına masa. `default_permissions="sef"` profili etkin değilse istek gönderilmez. Uygulama ve MCP sunucuları kapatılır; `mcp_servers={}` yetmez, her ad ayrı kapatılır. macOS'ta PATH'te var olan ama kapalı bir klasör "yok" yerine "yasak" (EPERM) döner, Node komut aramayı orada keser ve npm 255 ile düşer; bu yüzden `/System/Cryptexes` okunur (30 Aralık 2026'da gerçek Mac'te doğrulandı).
- agy: `--settings … --sandbox --mode accept-edits --add-dir <masa>`, `toolPermission: proceed-in-sandbox`. Sistem istemi ve şema bayrağı yoktur; şema istemdedir. Gerçek CLI ile dosya yazdı ve komut çalıştırdı (30 Aralık 2026).
- Süreçler oturum başına 10 dk açık kalır (`shared/pool.ts`); `warm()` sıradaki isteği karşılayacak olanı (ajan, `/orch`'ta şef, `/konsey`'de üyeler) model çağırmadan hazırlar. İptal: protokol, SIGTERM, SIGKILL; ortak Codex sunucusu öldürülmez.

## Köprü (`sef --bridge [klasör]`)
Yerel macOS uygulaması sef'i alt süreç olarak çalıştırır; ağ yok, konuşmalar TUI ile ortaktır.
- stdout: satır başına bir JSON. İlk satır `{"hello":{"protocol":1,"commands":[…]},"patch":{AppState}}`, sonrakiler `{"patch":{…}}`: yalnız değişen üst düzey alanlar, silinen alan `null`. En sık 100 ms'de bir.
- stdin: `submit{text}`, `cancel`, `answerPlan{note}`, `approve{hash}`, `reject`, `revise{note}`, `quit` (alan adı `type`). Geçersiz satır `{"error":"…"}` yazdırır.
- Bu sürümde değişen alanlar: `mode` artık `edit` olamaz; `review.files[].kind` (`new`/`changed`/`deleted`) `baseHash` yerine geldi; `review.conflicts[]` yalnız `path` ve `reason` taşır.

## Ekran
- Ajan rengi yalnız kimliktir; yeşil, sarı, kırmızı yalnız durumdur. Bilgi hiçbir yerde yalnız renkle verilmez (`NO_COLOR`).
- Çok ajanlı iş sürerken aşama çizgisi (`trackLine`) ve pano (`boardLines`). `/compare` yanıtları biten hemen ve ayrı gösterilir.
- Girişin üstündeki çizgi: faz, süre, `◆` = sıra kullanıcıda. 20 sn'den uzun iş sırayı bırakınca zil çalar.
- İnceleme: önce uyarılar, sonra özet, dosya listesi (yeni/silinecek), satır numaralı diff. `y` uygula, `d` düzelt, `n` reddet, ←/→ dosya.

## Ölçüm
`~/.local/state/sef/runs.jsonl`: sağlayıcı, model, efor, mod, aşama (`step`), aynı isteğin kimliği (`run`), araç sayısı, ilk token, süre, token, sonuç kodu. Kullanıcının kararı ayrı satırdır (`decision`): sonucun sahibi, dosya ve satır sayısı, incelemeye kadar beklenen süre. İstem, kod, yanıt ve yol yazılmaz.
