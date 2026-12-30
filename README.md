# sef

Claude Code, Codex ve Antigravity (`agy`) ajanlarını kendi aboneliklerinle tek terminalden çalıştırır: işi böler, paralel yaptırır, sonucu tek diff olarak önüne getirir.

## Kurulum
Node 22+, git ve giriş yapılmış en az bir CLI (`claude`, `codex`, `agy`) gerekir.

    npm install && npm run build
    npm link          # isteğe bağlı: `sef` komutunu ekler
    node dist/main.js [klasör]

ya da Finder'da `sef.command` dosyasına çift tıkla.

## Nasıl çalışır
Her ajan projenin kendine ait bir kopyasında (masa) tam yetkiyle çalışır: dosya okur, oluşturur, değiştirir, siler; komut ve test çalıştırır, paket kurar, skill kullanır. Masalar ayrı olduğu için ajanlar aynı anda çalışır ve birbirini ezmez. Senin klasörün yalnız diff'i `y` ile onaylayınca değişir. Boş klasörde de çalışır; proje sıfırdan kurulabilir.

Ajanlar ve şef konuşma boyunca aynı oturumda sürer: ikinci `/orch` veya `/konsey` projeyi baştan okumaz, yalnız arada değişen dosyaları öğrenir. Konu tamamen değişince `/new` de.

Projenin `AGENTS.md`, `CLAUDE.md` ve `GEMINI.md` kurallarını bütün ajanlar görür: her CLI kendi dosyasını yükler, kalanını sef oturumun başında bir kez verir.

| Ne zaman | Yaz | Ne olur |
|---|---|---|
| Soru, küçük ve orta iş | `metin` | Seçili ajan yapar, aynı oturumda sürer |
| Parçalara ayrılan iş | `/orch iş` | Şef planlar, ajanlar paralel yapar, şef birleştirir; iş bölünmüyorsa kendisi yapar |
| Yolu belli olmayan, önemli iş | `/konsey iş` | Claude ve Codex birbirinden bağımsız plan yazar, şef birini seçer, ayrılıkları sana gösterir, sen onaylarsın, ajanlar yapar |
| İkinci görüş | `/compare soru` | Hepsi aynı anda yanıtlar, dosya değişmez |

Küçük işi bölme, tek ajana ver: ilk gerçek denemede `/orch`'un planı ve birleştirmesi 95 sn ekledi, paralellik 39 sn kazandırdı.

### Kontrol noktaları
Yalnız dört yerde kontrol vardır:
1. Her ajan kendi değişikliğini kısa bir komutla dener. Ek model çağrısı yoktur.
2. Şef parçaları birleştirir ve projenin testini bir kez koşar. Tek görevli işte bu adım yoktur.
3. Şef planı riskli işaretlediyse (yetki, veri kaybı, para, eşzamanlılık, dış arayüz) işi yapmamış bir model sonucu bir kez denetler, bulguyu şef bir kez düzeltir.
4. Son söz senin: tek diff. `y` uygular, `n` reddeder, `d` düzelttirir: notunu yazarsın, işi yapan ajan kaldığı yerden tek çağrıyla düzeltir.

### Konsey
1. **Öneri:** Üyeler projeyi birbirini görmeden inceler ve kanıtıyla kısa bir plan yazar. Varsayılan üyeler Claude ve Codex'tir; `agy` yedektir: biri kapalıysa veya kotası dolduysa yerine girer. Üçünü birden istersen `/konsey agy açık`. Üç üyeli konseyde ikisi hazırken geç kalan, o ana kadar geçen süre kadar daha beklenir (en az 1 dk). Hiç beklemek istemezsen `/devam`.
2. **Plan:** Şef önerileri kimin yazdığını bilmeden okur, harmanlamaz: en sağlam olanı seçer, ötekinden yalnız doğruladığı eksikleri alır. Ayrıştıkları noktaları planda "Ayrılık" olarak görürsün; karar senin tercihine bağlıysa sana sorar.
3. **Onay:** Boş `Enter` onaylar; metin yazıp `Enter` dersen plan ona göre düzelir; `Ctrl+C` vazgeçer. Şef soru sorduysa yanıtla ya da `/onay` yaz.
4. **İş:** Görevler paralel yapılır. Öneri yazan ajan işine aynı oturumda devam eder.

`/orch` aynı akışın öneri ve onay adımı olmayan halidir; şefin sorusu varsa yine sorar.

### Üç abonelik tek havuz
- Şef, kimin kotasının dar olduğunu bilir ve hacimli işi ötekilere verir. "Dar", kalan payın sıfırlanmaya kalan süreye yetmemesidir; yirmi dakika sonra sıfırlanacak dolu bir pencere dar sayılmaz, çünkü kullanılmayan payı yanar.
- Kotası biten ajanın işi başkasına geçer. Yarım kalan değişikliği yeni ajan diff olarak görür, dosyalarına karışmaz.
- Şefin kotası biterse o işin şefliği ötekine (Claude veya Codex) geçer.
- Kotası %90'ı geçen ajana yeni iş verilmez. Tek ajanla çalışırken kota biterse konuşma `/codex devam et` gibi bir komutla başka ajanda sürer.

## Komutlar
| Girdi | Ne yapar |
|---|---|
| `Shift+Tab` | Hedefi değiştirir: claude → codex → agy → hepsi → orkestra → konsey (seçim hatırlanır) |
| `/claude` `/codex` `/agy` | Hedefi doğrudan seçer |
| `@yol`, `@yol:10-40` | Dosyayı veya satır aralığını isteğe ekler (`@` yazınca liste açılır) |
| `/model opus`, `/model codex gpt-6.2-sol`, `/model şef opus` | Modeli seçer; `/model auto` CLI'ın kendi modeline döner |
| `/effort xhigh`, `/effort codex max`, `/effort şef high` | Düşünme düzeyi: low, medium, high, xhigh, max (agy'de en çok xhigh); `auto` CLI'ın ayarı |
| `/konsey codex gpt-6.3-astra xhigh` | Üyenin öneri modeli ve eforu; `kapalı`/`açık` üyeyi çıkarır, geri alır |
| `/skills`, `/<skill> metin` | Skill'leri listeler, seçili hedefte çalıştırır |
| `/geri` | Son uygulanan değişikliği geri alır; yinelersen bir öncekini. Sonradan elle değiştirdiğin dosya varsa hiçbir şeye dokunmaz |
| `/history`, `/history 2` | Eski konuşmaları listeler, açar |
| `/new` `/help` `/quit` | Yeni konuşma, yardım, çıkış |

Tuşlar: boş girişte `↑/↓` konuşmayı kaydırır, `Ctrl+P` önceki istem, `Tab` ajan listesi, sonra `1-9` ayrıntı, `Esc` geri, `PgUp/PgDn/End` kaydırma, incelemede `y`/`d`/`n` ve `←/→` önceki/sonraki dosya, `Ctrl+J` yeni satır, `Ctrl+C` iptal (boşta iki kez: çıkış).
Ekransız: `sef -p "metin"` (diff'i yalnız gösterir).

Konuşma aynı klasörde kaldığı yerden sürer. Hedef değişince yeni ajan önceki yanıtları görür. Yeşil, sarı ve kırmızı yalnız durum bildirir; diğer renkler ajanındır. Girişin üstündeki çizgide `◆` varsa sıra sendedir.

## Sınırlar
- Veri ve bağımlılıklar (`.gitignore`'daki klasörler, 10 MB'tan büyük dosyalar, toplamı 100 MB'ı aşan projede ağır veri klasörleri) masaya yalnız kopya olarak gider: ajan kullanır ama oradaki değişiklik projene dönmez. Kopyalar APFS klonudur, yer kaplamaz; klon desteklemeyen diskte bu veri verilmez ve ekranda yazar. `.venv` salt okunur bağlanır.
- `.gitignore`'daki tek tek küçük dosyalar (yerel ayarlar) ve gizli dosyalar (`.env`, anahtarlar) hiç verilmez. `.env.example` serbesttir.
- Şef yalnız Claude veya Codex olabilir.
- Aynı konuşma iki pencerede açılırsa ikincisi kopyasıyla devam eder.

## Güvenlik
- Sınırı CLI'ların kendi sandbox'ı uygular: ajan yalnız kendi masasına yazar; ev dizinin, projenin `.env`, anahtar ve kimlik dosyaları kapalıdır. Ağda yalnız paket kayıtları (npm, PyPI, crates.io) açıktır. Claude ve Codex sandbox kurulamazsa çalışmaz. Antigravity'nin sınırı kendi `--sandbox` kipine bırakılmıştır.
- Ajan çalışırken sen bir dosyayı değiştirdiysen onay o dosyayı ezmez, uygulama durur.
- Okunan dosyaların içeriği ilgili sağlayıcıya gider. Ne yapıldığı `Tab`, `1` ile görünür.
- API anahtarıyla ücretli kullanıma geçilmez.

Masalar `~/.local/state/sef/work/`, konuşmalar `~/.local/state/sef/sessions/` altındadır; silmek için klasörü sil. Son bilinen kotalar `quotas.json` dosyasındadır. Ölçümler ve `y`/`n`/`d`/`/geri` kararların `runs.jsonl` dosyasına yazılır (istem, kod ve yanıt içermez). Mimari: `docs/SPEC.md`.
