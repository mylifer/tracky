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

## Yayın

- Sürüm numarası `app/src-tauri/tauri.conf.json`, `app/package.json` ve
  `app/src-tauri/Cargo.toml` içinde birlikte artırılır.
- **Dikkat:** yeni sürüm numarası **hangi dala gönderilirse gönderilsin** yayın kendiliğinden
  başlar ve kurulu uygulamalar güncellenir.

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
- Depo **herkese açık**: şifre, anahtar, gerçek kişisel veri (ad, e-posta, konum, tutar) yazılmaz.
- `.devir/denetle.sh` bunu kendiliğinden denetler: kod değişip not güncellenmediyse
  işi bitirmeden seni bir kez geri gönderir. Kaldırma, devre dışı bırakma.
