# Kum (tracky)

macOS ve Windows'ta pencerelerde geçirilen süreyi izleyen masaüstü uygulaması. Uygulamanın adı
**Kum**, deponun adı `tracky`. Tauri + Rust (çekirdek), React + TypeScript (arayüz), SQLite
(yerel), Supabase (eşitleme). Özellikler, klasör yapısı ve kurulum: `README.md`.

## Kullanıcıyla çalışma biçimi

- Kullanıcının kodlama eğitimi yok. Sade Türkçe ve kısa yaz: ne oldu, neden oldu, ne değişti.

## Kurallar

- Gün planının (Plan sütunu) davranışı `docs/gun-plani.md`'dedir ve kullanıcıyla tek tek
  kararlaştırılmıştır. Kod o belgeye uyar; kural değişecekse önce belge değişir.
- Göndermeden önce README, "Geliştirme" bölümündeki denetimler çalıştırılır (Rust: fmt, clippy,
  test; `app/`: build, format:check, test).
- Commit başlıkları Türkçedir: `feat(alan): …`, `fix(alan): …`, `chore: sürüm …`.

- Kullanıcının onayladığı kayıtlar (plan blokları, zaman çizelgesi satırları) kendiliğinden
  değiştirilmez: eşleşme bulunsa bile öneri olarak gösterilir, kullanıcı onaylar, geri alınabilir.

## Gizlilik (depo herkese açık)

Gönderilen her şeyi herkes görür: kod, test, yorum, belge, commit başlığı ve açıklaması, dal adı,
PR metni, sürüm notu, test çıktısı. Sonradan silmek yetmez, geçmişte kalır.

- Gerçek **şirket, müşteri, proje, ürün, kişi adı** yazılmaz. Gerçek **e-posta, tablo ya da belge
  bağlantısı, iç site adresi, iş takip numarası** da yazılmaz. Kullanıcı sohbette söylemiş ya da
  ekran görüntüsünde görünmüş olsa bile.
- Hata gerçek bir kayıtla bulunduysa test ve açıklama uydurma karşılığıyla yazılır. Hazır
  örnekler: `Acme`, `Aksu`, `Toya`, `Tulpara`, `Lavanta`, `Kaan Soylu`, `ali@acme.com`,
  `jira.firma.com`. Bunlar bilerek uydurmadır; gerçek adla değiştirilmez.
- Arayüzdeki örnek yazılar ("örn. …") da uydurma ad kullanır; kurulum dosyasıyla dağıtılır.
- Commit'ten önce `git diff --staged` ve commit iletisi bu gözle okunur. Emin değilsen gönderme,
  kullanıcıya sor.
- Gizli bir bilgi gönderildiğini fark edersen dur ve kullanıcıya hemen söyle. Üstüne yeni commit
  atmak onu silmez; bilginin kendisini commit'e, PR'a ya da `DURUM.md`'ye yazma.

## Git

- Geçmiş 27 Aralık 2026'da yeniden yazıldı. **O tarihten önce indirilmiş kopyalardan hiçbir şey
  gönderilmez, birleştirilmez, alınmaz.** İşe başlarken denetle:
  `git rev-list --max-parents=0 HEAD` tek satır vermeli ve `2b8111612b06` ile başlamalı.
  Değilse dur, kullanıcıya söyle, depoyu yeni bir klasöre baştan indir.
- `git push --force`, `git push --tags`, `git push --mirror` ve
  `--allow-unrelated-histories` kullanılmaz. Gönderim reddedilirse zorlama; nedenini bul.
- Commit kimliği GitHub'ın gizli adresi olmalı: `git config user.email` çıktısı
  `@users.noreply.github.com` ile bitmiyorsa commit atmadan önce düzelt.

## Yayın

- Sürüm numarası `app/src-tauri/tauri.conf.json`, `app/package.json` ve
  `app/src-tauri/Cargo.toml` içinde birlikte artırılır.
- **Dikkat:** yeni sürüm numarası **hangi dala gönderilirse gönderilsin** yayın kendiliğinden
  başlar ve kurulu uygulamalar güncellenir.
- Yayın testlere bağlıdır (`release.yml`: arayüz ve çekirdek testleri geçmeden etiket oluşmaz).
  Bu kapı kaldırılmaz; test geçsin diye test silinmez, atlanmaz, gevşetilmez.
- Yayın "bitti" sayılmadan önce sürümün GitHub'da taslak kalmadığına ve hem Mac hem Windows
  dosyası olduğuna bakılır. Mac işi bazen uzun süre sırada bekler; düşerse yalnızca o iş
  yeniden başlatılır.
- Kurulu uygulamalar güncellemeyi bu depodan okur. Depo gizli yapılmaz, silinmez, adı
  değiştirilmez; son sürüm ve `v*` etiketleri silinmez. İmza anahtarı (Actions sırları)
  değiştirilmez: kaybolursa kurulu uygulamalar bir daha güncellenemez.

## Devir teslim (bütün yapay zekâ araçları için)

Bu projede farklı zamanlarda farklı araçlar çalışır (Claude, Codex, Antigravity).
Ortak hafıza sohbetler değil, bu depodur.

- **Başlarken:** depoyu güncelle, `DURUM.md`'yi ve son commit'leri oku. Not kodla
  çelişirse koda güven ve notu düzelt.
- **İş bitince ya da yarım kalınca**, son yanıttan önce `DURUM.md`'yi güncelle: şu anki
  durum, yarım kalanlar, denenip işe yaramayanlar, kullanıcının kararları ve nedenleri,
  sıradaki adım. Kullanıcıdan hatırlatma ya da onay bekleme.
- `DURUM.md` değişiklik listesi değildir, onu git tutar. En üstte güncel durum durur;
  eskiyen ayrıntı kısaltılır ya da silinir (git geçmişinde kalır).
- Kalıcı kurallar `DURUM.md`'ye değil bu dosyaya yazılır.
- Not, kodla aynı commit'te gider. Yalnızca not değiştiyse başlığa `[skip ci]` yazılır.
- Depo **herkese açık**: şifre, anahtar, gerçek kişisel veri (ad, e-posta, konum, tutar) ve iş
  bilgisi yazılmaz (yukarıdaki Gizlilik bölümü).
- `.devir/denetle.sh` bunu kendiliğinden denetler: kod değişip not güncellenmediyse
  işi bitirmeden seni bir kez geri gönderir. Kaldırma, devre dışı bırakma.
