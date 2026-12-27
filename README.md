# Kum

Rize / Timely benzeri, macOS ve Windows'ta pencerelerde geçirilen süreyi takip eden masaüstü uygulaması.

**Teknoloji:** Tauri + Rust (çekirdek), React + TypeScript (arayüz), SQLite (yerel), Supabase (senkronizasyon).

## Yol haritası

- [x] 1. Çekirdek: veri modeli, sync'e hazır SQLite şeması, oturum motoru (idle/uyku tespiti), domain çıkarma
- [x] 2. Platform katmanı: macOS ve Windows'ta aktif pencere, sekme adı, idle süresi, gizlilik ayarları (macOS gerçek makinede doğrulandı)
- [x] 3. Tauri uygulaması: arka planda takip, menü çubuğu/tray, karşılama ve izin ekranı, otomatik başlatma
- [x] 4. Arayüz: gün (zaman çizelgesi) ve hafta raporları, uygulama/başlık dökümü, ayarlar
- [x] 5. Kategoriler / projeler: uygulama ve başlık kuralları, hazır kategoriler, geçmişe dönük sınıflandırma
- [x] 6. Supabase senkronizasyonu: e-posta/şifre ile giriş, 5 dakikada bir eşitleme, son yazan kazanır
- [x] 7. Paketleme ve CI: her push'ta Mac/Windows paketleri, `v*` etiketiyle sürüm, macOS'ta sabit (kendinden imzalı) sertifika
- [x] 8. Otomatik güncelleme: 6 saatte bir denetim, arka planda indirme, imza doğrulama, tek tıkla kurulum
- [x] 9. Oturum düzenleme: takvimdeki bloğu kategoriye atama ya da silme, elle kayıt ekleme; takvimde sürükleyerek
      seçilen aralığı kategoriye atama, silme ya da elle kayda çevirme
- [x] 10. Kategori limitleri: günlük sınır, %80'de ve dolunca bildirim, özette limit çubukları
- [ ] 11. ~~Odak modu~~: kaldırıldı (zamanlayıcı, odak koruması, odak skoru ve süresi)
- [x] 12. Kullanım kolaylıkları: takvimde boş alana tıklayarak kayıt, klavye kısayolları (←/→, T, 1/2/3, +/−/0, /),
      süreli duraklatma, görünüm seçimi (sistem/açık/koyu), hafta/ay öne çıkanları
- [x] 13. Uygulama çizelgesi: gün ve hafta görünümünde uygulama ve pencere başlığı bazında Gantt çizelgesi
- [x] 14. Gün sonu özeti: seçilen saatte (varsayılan 18:00) süre, hedef ve en çok kategori bildirimi; yeni haftanın
      ilk çalışmasında geçen haftanın özeti (önceki haftaya göre değişim, en yoğun gün)
- [x] 15. Otomatik öneriler: pencere başlıklarından projeler (VS Code, JetBrains, Xcode, terminal, GitHub),
      tanınan uygulama/sitelerden kategoriler; onayla ya da yoksay, tamamen yerel
- [x] 16. Yakınlaştırma: gün/hafta takviminde ve uygulama çizelgesinde ⌘ + kaydırma, kıstırma, +/− ve 0
- [x] 17. Arama: başlıkta ya da uygulama adında geçen ifadeye göre süre, günlük dağılım, uygulamalar, pencereler (`/`)
- [x] 18. Eğilimler: proje ve kategorilerin son 8/12/26 haftadaki haftalık süresi, bu hafta ve haftalık ortalama
- [x] 19. Proje hedefleri: proje başına haftalık saat; hafta özeti ve eğilimlerde ilerleme, dolunca bildirim
- [x] 20. Zaman çizelgesi: projeye atanan süreden günlük iş kayıtları (başlangıç, saat, Working/Online/F2F,
      açıklama, taraf, birim), gözden geçirip firmanın Excel dosyasına biçimini koruyarak ekleme
- [x] 21. Outlook takvimi: yayımlanan ICS bağlantısından toplantılar (tekrarlar, saat dilimleri, iptaller); konusu
      proje kuralına uyan toplantı zaman çizelgesine Online/F2F kayıt olarak girer ve o sürede takip edilen işin
      yerini alır; diğerleri gün kartında seri olarak projeye atanır ya da yoksayılır
- [x] 22. Google Sheets: kayıtlar tabloya eklenen Apps Script web uygulamasıyla (OAuth gerekmeden) Excel'deki
      kurallarla yazılır; aynı kayıt iki kez yazılmaz
- [x] 23. Müşteriler: projeler bir müşteriye bağlanır; Müşteriler sayfası, müşteriye göre gruplanan projeler,
      raporda müşteri dökümü; zaman çizelgesi şablonundaki firma müşteri olarak eklenir
- [x] 24. Boşta geçen süre: bilgisayardan uzakta (3 dk girdi yok ya da uyku) geçen süre takvimde taralı "Boşta"
      bloğu olur; çalışma süresine sayılmaz, tıklayıp projeye/kategoriye atanınca ya da elle kayda çevrilince
      sayılır (zaman çizelgesine F2F girer). En uzun boşluk ayarlanabilir (varsayılan 3 sa; gece kaydedilmez)
- [x] 25. Web sitesi kuralları: tarayıcının adresi okunur (macOS'ta Erişilebilirlik, Windows'ta UI Automation),
      sorgu ve parça atılarak saklanır; `jira.toya.com` ya da `github.com/firma` gibi kurallar projeye/kategoriye
      bağlar. Gizli pencerelerde ve başlığı gizlenen uygulamalarda adres kaydedilmez
- [x] 26. Yedekler: haftada bir otomatik (son 8 saklanır), elle yedek ve yedekten geri yükleme (şimdiki veri
      silinmez, yedek klasörüne taşınır)
- [x] 27. Zaman çizelgesi hatırlatması: cuma (varsayılan 17:00) bu hafta aktarılmamış günleri bildirir
- [x] 28. Gözden geçir: projeye düşmeyen süre siteye ve uygulamaya göre gruplanır; grup ya da başlık tek tıkla
      projeye atanır, istenirse kural eklenir. Öncesinde ve sonrasında çalışılan proje önerilir; başlıktaki iş
      anahtarından (`LAV-214`) kural öneki çıkar. Boşta süre de buradan atanır, gruplar gizlenebilir
- [x] 29. Kural önizlemesi: kural eklenmeden son 30 günde ne kadar sürenin geçeceği, ne kadarının başka projeden
      alınacağı ve etkilenen pencereler gösterilir
- [x] 30. Geri al: takvimde atama, silme, elle kayıt; kural ve proje/kategori silme; zaman çizelgesi satırı.
      Silmede onay sorulmaz, alttaki bildirimden geri alınır
- [x] 31. Komut paleti (⌘K / Ctrl+K), ⌘1–5 sayfalar, ⌘F arama, ⌘, ayarlar; macOS'ta Git menüsü. Bildirime
      tıklayınca ilgili sayfa (gün, hafta, zaman çizelgesi) açılır; menü çubuğundan "Gözden geçir"
- [x] 32. Zaman çizelgesi açıklamaları: kaydın iş anahtarları ve süreye göre en önemli başlıkları (yerel, ücretsiz)
- [x] 33. Görünüm: kum tonlarında marka rengi, hedef halkaları, canlı kart, iskelet yükleme, sayfa geçişleri,
      okunur hata mesajları, karşılamada proje adımı (elle ya da zaman çizelgesi şablonundan)
- [x] 34. Haftayı kapat: aktarmadan önce dönem denetimi (atanmamış süre, projesiz toplantılar, günlük saati
      tutmayan ya da kaydı olmayan iş günleri, boş açıklamalar, takipte değişen satırlar) ve her birine düzeltme
      bağlantısı; tek düğmeyle gönder. Gün kartında saat farkı rozeti, boş açıklama vurgusu
- [x] 35. Hazır açıklamalar: proje başına açıklama metni (başlıklardan açıklama çıkmayan önerilere yazılır);
      gün kartında "Önceki günden kopyala" boş açıklamaları aynı projenin son açıklamalarıyla doldurur (geri alınır)
- [x] 36. Proje seçici: projeler müşteriye göre gruplanır, son seçilen 5 proje en üstte; 12 ve daha fazla projede
      yanındaki alanla süzülür (Enter ilk eşleşeni seçer). Liste Windows'ta da sorunsuz olsun diye yerel kalır
- [x] 37. Takvimde renk merceği: gün/hafta blokları kategori ya da proje renginde; proje görünümünde atanmamış
      süre taralı "Atanmamış" bloktur, lejantta projeler toplamlarıyla
- [x] 38. Menü çubuğu ve canlı kart: şu anki iş bir projeye düşüyorsa proje adı ve bugünkü süresi
      ("Portal · 5sa 20dk"); menü çubuğundan "Zaman Çizelgesini Aç"
- [x] 39. Terimler ve erişilebilirlik: henüz atanmamış süre "Atanmamış", elle proje yok denen süre "Projesiz";
      kenar çubuğu rozetlerinin anlamı ekran okuyucuda, düğmelerde klavye odak halkası
- [x] 40. Tek işlemde geri alma: geri alma ve kurallı atama hep ya da hiç çalışır (depo işlemleri SQLite
      `SAVEPOINT` ile iç içe geçer); yarıda kalan bir geri alma hiçbir şeyi değiştirmez, yeniden denenebilir
- [x] 41. Müşteri raporu: ay ve müşteri seçilir; projelerin gün gün saatleri (zaman çizelgesi satırları ya da
      takip edilen süre), satır ve gün toplamları. Excel'e aktarma (kaydetme penceresi) ve yazdır / PDF
- [x] 42. Proje arşivi: biten proje arşivlenir; seçicilerden kalkar, kuralları yeni süreyi sınıflandırmaz, önerilere
      ve hedef bildirimlerine girmez. Geçmiş kayıtlar ve rapor toplamları korunur (kurala uyan eski oturumlar
      arşivlerken projeye sabitlenir). Projeler sayfasında kapalı "Arşiv" bölümü; arşivleme geri alınabilir, eşitlenir
- [x] 43. Sözleşme bütçesi: proje ve müşteri başına anlaşılan adam-gün (zaman çizelgesindeki gün saatiyle, yoksa
      8 sa); bugüne kadar yazılan süreyle kıyas Projeler, Müşteriler ve Eğilimler'de (kalan bütçe eğrisi, bu hızla
      kaç haftada biteceği). %80'de ve dolunca birer kez bildirim; eşitlenir
- [x] 44. Blok ayrıntısı: takvimde bloğa tıklayınca uygulamaların altında o blokta zaman geçirilen pencereler
      (başlık, site, süre) ve her birinin projesi ya da "Atanmamış" görünür; pencere tek başına projeye atanır
      (geri alınabilir)
- [x] 45. Atama önerileri en az 15 dakikalık süre için: Gözden geçir, özet kartı, zaman çizelgesi ve "Haftayı kapat"
      daha kısa grupları, başlıkları ve boşta süreyi önermez (grubu atamak kısaları da kapsar)
- [x] 46. Kural önerileri: son 30 günde elle atanan süreden kural öğrenilir (başlıktaki iş anahtarı öneki `LAV-`,
      editör klasörü/GitHub reposu, site ya da `github.com/firma/repo` yolu). En az iki günde ya da üç ayrı atamada,
      toplam 15 dk ve üstü; uyan sürenin en az %80'i o projede, başka projeden en çok %10 alır, aynı kural yoksa
      ve yoksayılmadıysa. Gözden geçir'in üstünde gerekçe ve önizlemeyle "Kural ekle" / "Önerme"; elle atamadan
      sonra bildirimde "Kural yap" (ikisi de geri alınabilir)
- [x] 47. Yapay zekâyla yaz: zaman çizelgesi açıklamalarını Claude yazar (isteğe bağlı, kendi Anthropic API
      anahtarınla). Gün kartında "Yapay zekâyla yaz" ve "Hepsini yeniden yaz", "Haftayı kapat"ta dönemin boş
      açıklamaları; gün başına bir istek, satırın pencere başlıkları, iş anahtarları ve geçmiş açıklamaların
      üslubuyla. Elle yazılan açıklamaya dokunulmaz; sonuç hemen yazılır, bildirimden geri alınır
- [x] 48. Toplantı → proje önerileri: projesi belli olmayan toplantıya, daha önce atanan serilerden öğrenilen
      katılımcı alan adı (kendi ve gmail.com gibi genel alan adları hariç), düzenleyen ve konu sözcükleriyle ya da
      konuda geçen proje/müşteri adı ve kuralın bağladığı iş anahtarıyla proje önerilir ("→ Portal", gerekçesi
      ipucunda); tek tıkla ya da "Önerilenleri ata" ile seri atanır. Takvim katılımcı yayımlamıyorsa konu ve
      düzenleyen yeter; belirsizse, arşivdeki projeye ya da 15 dakikadan kısa toplantıya öneri yok. Gün takvimindeki
      toplantı menüsünde de görünür
- [x] 49. Projeye özel zaman çizelgeleri: her firmanın çizelgesi (Excel ya da Google Sheets) ayrıdır ve yalnızca
      ona bağlanan projelerin işini alır; bir proje tek bir çizelgeye bağlanır (Ayarlar → Zaman çizelgeleri, birden
      çok firmada sayfanın üstünde seçici). Satırın birimi dosyadaki birimlerden seçilir, projesi değişmez. Önceki
      sürümün tek çizelgesi firmanın çizelgesi olur; ona eşlemesi olan projeler ve adı (ya da müşterisinin adı)
      firmayla aynı olan projeler girer
- [x] 50. Canlı satırlar: onay adımı yok; raporda çizelgenin projelerine atanan süre hemen "gönderilecek" satır
      olur. İlk düzenlemede (birleştirme, silme, gönderme) satır kaydedilir ve kapsadığı takip aralıklarını
      saklar; bu aralıklar yeniden önerilmez, sonradan atanan iş (sabah unutulan da) kendi saatinde yeni satır
      olur. Satırlar seçilip birleştirilir (aynı gün ve proje: en erken başlangıç, toplam süre, açıklamalar),
      gönderilir ya da silinir; hepsi geri alınır, silinenler gün kartından geri getirilir, "Sıfırla" günü takipten
      yeniden kurar. Kaydedilen satırın işi raporda başka projeye alınırsa satır "takipte değişti" olur ve
      güncellenmeden gönderilmez. Toplu gönderim henüz başlamamış işi (ileri tarihli toplantı) göndermez; müşteri
      raporunun zaman çizelgesi kaynağı sayfadaki satırlardır
- [x] 51. Zaman çizelgesi eşitlemesi: kaydedilen, birleştirilen, gönderilen ve silinen satırlar diğer bilgisayara
      da gider (silme yumuşak, son yazan kazanır); aktarılmış satır orada bir daha gönderilmez. Sunucuda
      `supabase/migrations/0010` yoksa eşitlemenin geri kalanı sürer
- [x] 52. Eşitleme döngüsü duvar saatine bakar (30 sn'de bir); hata olunca 1 dakikada yeniden dener, pencere
      odaklanınca (son denemeden 1 dk geçtiyse) eşitler. Menüde "Şimdi Eşitle (son: SS:DD)"; 15 dakikadan uzun
      süredir eşitlenemiyorsa uyarı. Her deneme veri klasöründeki `sync.log`'a yazılır
- [x] 53. Oturumun ataması (kategori, proje) ve silinmesi içerikten ayrı zamanla (`state_at`) eşitlenir: başka
      bilgisayarda süren oturumu takip uzatırken, bu arada yapılan atamayı ya da silmeyi geri almaz.
      `supabase/migrations/0012` yoksa oturumlar eskisi gibi bütün olarak eşitlenir
- [x] 54. Hangi bilgisayar: blok ayrıntısında bloğun bilgisayarı (birden çoksa payıyla), ipucunda adı; raporun
      üstünde bilgisayar filtresi (Tümü / her bilgisayar ve süresi). Yalnızca aralıkta birden çok bilgisayar varsa
      görünür. Adlar sistemden gelir (`device:<kimlik>` ayarı, eşitlenir), Ayarlar → Senkronizasyon'da değiştirilir
- [x] 55. Uygulama simgesi: dilimlenmiş cam küre (Dilim), menü çubuğunda tek renkli hâli. Ayarlar → Genel'de Kum
      (turuncu, varsayılan) ya da Kobalt (mavi); seçilen simge macOS'ta Dock'ta, ⌘⇥'de, Hakkında'da ve Finder'da
      (pakete özel simge, `Icon\r`; güncellemeden sonra açılışta yeniden konur), Windows'ta pencerede ve görev
      çubuğunda görünür (kısayollarda Kum kalır). Seçim cihaza özgüdür (`app_icon`, eşitlenmez)
- [x] 56. Anında eşitleme: eşitlenen veriyi değiştiren bir komuttan en geç 4 saniye sonra eşitlenir ve
      bir şey gönderildiyse öteki bilgisayarlar dürtülür (`sync_nudges`, `supabase/migrations/0017`);
      onlar Supabase Realtime ile duyup hemen eşitler. Realtime'a ulaşılamazsa eşitleme 5 dakikada bir sürer
- [x] 57. Güncellemeler bilgisayar başında kimse yokken (10 dk girdi yok; video, görüşme ve zaman çizelgesi
      aktarımı sürmüyor) kendiliğinden kurulur; Ayarlar → Hakkında'dan kapatılır. Kurulan sürümün notları
      (sürümün feat/fix commit'lerinden) ilk açılışta kenar çubuğunda "Yenilikler" kartında
- [x] 58. Yapay zekâ modeli seçimi (Opus 5.5, Sonnet 5.5, Haiku 5.5); her isteğin yaklaşık tutarı yazma
      bildiriminde, bu bilgisayarın bu ayki toplamı Ayarlar → Yapay zekâ'da (yanıttaki jeton sayısından)
- [x] 59. Sunucu şeması denetimi: Ayarlar → Senkronizasyon'da Supabase'de çalıştırılmamış göçler, etkileri ve
      tek tıkla kopyalanan SQL
- [x] 60. Eski kayıtları sadeleştirme (Ayarlar → Veriler, varsayılan kapalı): 6 ay, 1 yıl ya da 2 yıldan eski
      oturumların pencere başlığı ve adres yolu silinir; süre, uygulama, alan adı, kategori ve proje kalır.
      Kuralla projeye düşen süre önce oturuma yazılır, rapor toplamları değişmez. Açılınca önce yedek alınır,
      sonra günde bir kez çalışır
- [x] 61. Açılış: uygulama çizelgesi, ay takvimi, çizelge görünümü ve karşılama ihtiyaç anında yüklenir
- [x] 62. Yan takvim: Gün/Hafta raporlarında ve zaman çizelgesinde sağ panelde Outlook benzeri küçük ay takvimi;
      seçili dönem vurgulanır, bir güne tıklayınca o güne/haftaya/aya gidilir (çizelgede gelecek seçilemez)
- [x] 63. Projeler ve Müşteriler: "Geçen ay" (önceki ayın tamamıyla kıyaslanır) ve küçük takvimden seçilen özel aralık
      (aynı uzunluktaki önceki aralıkla kıyaslanır)
- [x] 64. Ana sayı zaman çizelgesine yazılan saat: Projeler, Müşteriler, proje detayı, Gün/Hafta/Ay özeti ve
      Eğilimler (projeler) çizelge saatini gösterir; takip edilen süre altında küçük yazılır. Çizelge kurulmamışsa
      takip edilen süre ana sayı kalır
- [x] 65. Değişim grafiği: Projeler, Müşteriler ve proje sayfasında haftalık (26 hafta), aylık (12 ay) ve yıllık
      (3 yıl) seçilebilen büyük grafik; ana sayının kaynağıyla (çizelge saati ya da takip edilen süre)
- [x] 66. Gün planı (`docs/gun-plani.md`): 1 Kasım 2026 ve sonrası için Gün görünümünde "Plan" sütunu; ham kayda
      yazmadan takvim etkinliklerinden ve yerel modelden ("Öner") kesik çizgili öneriler üretilir, onaylanan bloklar
      doğrudan zaman çizelgesine gider ve bilgisayarlar arasında eşitlenir (`plan_blocks`)
- [x] 67. Alt projeler (mikro projeler / subkategoriler): proje altında alt proje önerileri, birleştirme, akıllı
      eşleştirme ve eşleşen projesiz bloklara onaylı proje önerisi; üst dönem filtresiyle uyumlu haftalık/aylık dağılım
      ve tablo görünümü
- [x] 68. Zaman çizelgesi & arayüz cilaları: gün kartından o günün takvimine tek tıkla atlama, Plan sütunu üst onay
      şeridi, akıcı sayfa/grafik mikro animasyonları ve tek kaynaklı bütçe/toplantı yardımcılarıyla mimari değişmez
      testleri

## Yapı

```
crates/tracky-core/       Platformdan bağımsız çekirdek
  engine.rs               Gözlemleri oturumlara çevirir (idle, uyku, kısa geçişler)
  store/                  SQLite: göçler, oturum kaydı, ayarlar, raporlama sorguları; taxonomy.rs
                          (etiketler, kurallar, müşteriler, öneriler), timesheet.rs (zaman çizelgesi),
                          edits.rs (geri alma, atanmamış süre)
  inbox.rs                Atanmamış süreyi gruplama, muhtemel proje, kural önizlemesi
  learn.rs                Elle atamalardan kural önerileri (iş anahtarı, başlıktaki proje, site)
  blocks.rs               Takvimdeki çalışma blokları, molalar, bağlam değişimi
  privacy.rs              Gizlilik: duraklatma, hariç uygulamalar, başlık gizleme, adres temizleme
  browser.rs              Tarayıcı tanıma, sekme adı temizleme, gizli pencere tespiti
  platform.rs             Her OS'un uygulayacağı ActivityProvider trait'i
  classify.rs             Kategoriler, projeler, kurallar ve varsayılan kategoriler
  calendar.rs             iCalendar (.ics) ayrıştırma: tekrar kuralları, VTIMEZONE, istisnalar
  timesheet.rs            Oturum ve toplantılardan günlük iş kaydı önerileri
  ai.rs                   Yapay zekâyla açıklama: satırın başlıkları/iş anahtarları, istem, yanıt temizliği
  budget.rs               Sözleşme bütçeleri: adam-gün, harcanan süre, %80/%100 bildirimleri
  report.rs               Gün/hafta raporu (kategori, proje, uygulama, gün, zaman çizelgesi)
  client_report.rs        Aylık müşteri raporu: proje × gün saat tablosu
  tracker.rs              Gözlem → gizlilik → motor → depolama hattı
  url_util.rs             URL'den domain çıkarma, adres temizleme, web sitesi kuralı eşleştirme
crates/tracky-platform/   macOS (Erişilebilirlik API) ve Windows (Win32, UI Automation) gözlemcileri
crates/tracky-probe/      Takibi terminalden denemek için araç
crates/tracky-sync/       Supabase istemcisi (Auth + PostgREST)
crates/tracky-xlsx/       Zaman çizelgesini Excel dosyasına ya da (Apps Script ile) Google Sheets'e ekleme;
                          müşteri raporunu yeni Excel dosyasına yazma
supabase/migrations/      Sunucu şeması (tablolar, RLS, çakışma kuralı)
app/                      Kum masaüstü uygulaması (Tauri + React)
  src/                    Arayüz: karşılama, gün/hafta raporları, kategoriler, ayarlar
  src-tauri/              Takip iş parçacığı, menü çubuğu, komutlar
```

## Uygulamayı geliştirmek

```sh
cd app
npm install
npm run tauri dev      # geliştirme modunda aç
npm run tauri build    # .app/.dmg (macOS) ya da kurulum dosyası (Windows) üret
```

Hazır paketler: GitHub **Actions** sekmesindeki son başarılı çalıştırmada
`kum-macos-arm64` (.dmg) ve `kum-windows-x64` (kurulum .exe).

- **macOS:** Paket Kum'un kendinden imzalı sertifikasıyla imzalanır (Apple onaylı değil).
  İlk açılışta "geliştirici doğrulanamadı" uyarısında uygulamaya sağ tıklayıp **Aç** deyin,
  *Sistem Ayarları → Gizlilik ve Güvenlik → Yine de Aç* seçin ya da
  `xattr -cr /Applications/Kum.app` çalıştırın. İmza kimliği sabit olduğu için Erişilebilirlik
  izni güncellemelerde korunur. Ad-hoc imzalı eski bir sürümden (0.2.0 ve öncesi) geçerken
  izni bir kez daha vermek gerekir.
- Veriler: macOS'ta `~/Library/Application Support/com.kum.app/kum.db`,
  Windows'ta `%APPDATA%\com.kum.app\kum.db`. Yedekler aynı klasördeki `backups/` altında
  (*Ayarlar → Veriler*).

## Takibi denemek (tracky-probe)

Rust kuruluysa:

```sh
cargo run --release -p tracky-probe            # takibi başlat, Ctrl+C ile durdur ve özet gör
cargo run --release -p tracky-probe -- report  # bugünün özeti
cargo run --release -p tracky-probe -- exclude com.1password.1password   # hiç kaydetme
cargo run --release -p tracky-probe -- hide-title com.apple.mail         # başlığı kaydetme
cargo run --release -p tracky-probe -- privacy                           # ayarları göster
```

Rust kurmadan: GitHub'da **Actions** sekmesindeki son başarılı çalıştırmanın altından
`tracky-probe-macos-arm64` ya da `tracky-probe-windows-x64` dosyasını indirin.

- Uygulama kimliği (`exclude` için) takip sırasında köşeli parantez içinde yazdırılır:
  macOS'ta bundle id, Windows'ta exe yolu.
- **macOS:** İlk çalıştırmada Erişilebilirlik izni istenir. İzin, aracı çalıştıran
  uygulamaya (Terminal, iTerm, VS Code...) verilir. İndirilen dosya imzasız olduğu için
  önce `xattr -d com.apple.quarantine tracky-probe && chmod +x tracky-probe` çalıştırın.
- **Windows:** İzin gerekmez. SmartScreen uyarısında "Ek bilgi > Yine de çalıştır".

## Geliştirme

CI'daki denetimlerin aynısı:

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo check -p tracky-core --no-default-features   # çekirdek depo olmadan da derlenmeli
cargo test --workspace

cd app
npm run build          # tsc + vite
npm run format:check   # Prettier (satır genişliği 120, .prettierrc)
npm test               # Vitest; saat dilimi Europe/Berlin'e sabit (yaz saati testleri)
```

Windows platform kodu macOS'ta da denetlenebilir:
`rustup target add x86_64-pc-windows-msvc && cargo clippy -p tracky-platform --target x86_64-pc-windows-msvc`.

## Zaman çizelgesi: Outlook takvimi ve Google Sheets

**Outlook takvimi:** Outlook web'de *Ayarlar → Takvim → Paylaşılan takvimler → Takvim yayımla*
ile takvimi "Tüm ayrıntılar" (en az "Başlıklar ve konumlar") düzeyinde yayımla, **ICS**
bağlantısını Kum'da *Ayarlar → Bağlantılar → Outlook takvimi* alanına yapıştır. Kum takvimi
15 dakikada bir okur. Konusu bir projenin başlık kuralına uyan toplantı o projeye yazılır; diğerleri
gün kartında listelenir, seçilen proje serinin tüm tekrarlarına uygulanır. Bağlantıyı bilen herkes
takvimi görebilir; şirket yayımlamayı kapattıysa bu seçenek Outlook'ta görünmez.

**Google Sheets:** *Ayarlar → Zaman çizelgeleri → Google Sheets'e bağla* (ya da yeni firma için *Başka firmanın
zaman çizelgesi*) betiği gösterir. Her firmanın tablosuna aynı betik eklenir. Tabloda
*Uzantılar → Apps Script*'e yapıştır, *Dağıt → Yeni dağıtım → Web uygulaması* ("Ben" olarak yürüt,
erişim "Herkes") ile dağıt ve `…/exec` adresini Kum'a gir. Betik yalnızca Kum'un anahtarını taşıyan
istekleri kabul eder, kayıtları ilk sayfaya Excel aktarımıyla aynı kurallarla ekler ve aynı kaydı
iki kez yazmaz. Betik `crates/tracky-xlsx/src/apps_script.gs` dosyasındadır.

## Zaman çizelgesi: yapay zekâyla açıklama

İsteğe bağlıdır ve varsayılan olarak kapalıdır. [console.anthropic.com](https://console.anthropic.com)
→ *API Keys*'ten bir anahtar oluştur, Kum'da *Ayarlar → Yapay zekâ* bölümünde aç, anahtarı gir ve
**Bağlantıyı dene** ile dene. Sonra zaman çizelgesinde gün kartındaki **Yapay zekâyla yaz** ya da
"Haftayı kapat" panelindeki **Boş açıklamaları yapay zekâyla yaz** düğmesine bas.

- **Ne yazılır:** aktarılmamış satırlardan açıklaması boş ya da otomatik (başlıklardan, hazır açıklamadan)
  gelenler. Elle yazılan açıklamaya yalnızca gün kartındaki **Hepsini yeniden yaz** dokunur. Sonuç hemen
  kaydedilir; bildirimdeki **Geri al** satırları önceki haline döndürür.
- **Ne gönderilir:** yalnızca düğmeye basınca ve yalnızca `api.anthropic.com`'a; yazılacak satırların proje
  ve müşteri adı, türü, saati ve başlangıcı; o satırın süresindeki en çok 15 pencere başlığı (süreleriyle),
  iş anahtarları ve site adları ya da toplantı konusu; üslup örneği olarak o projeye daha önce yazdığın en
  çok 10 açıklama (projede hiç yoksa diğer projelerden 5). Anahtar yalnızca bu bilgisayarda, işletim
  sisteminin anahtar deposunda durur; eşitlenmez ve günlüğe yazılmaz.
- **Maliyet:** gün başına bir istek (düşük çaba), ücreti senin API hesabından düşer; hafta için en çok
  beş-yedi istek. Model *Ayarlar → Yapay zekâ*'dan seçilir (seçim bilgisayarlar arasında eşitlenir):
  Claude Opus 5.5 (varsayılan, en iyi sonuç), Claude Sonnet 5.5 (yarı fiyatına) ya da Claude Haiku 5.5
  (en ucuz). Açıklama yazmak kısa bir iş olduğu için daha ucuz modeller çoğu zaman yeter.

## Cihazlar arası senkronizasyon (Supabase)

Veriler varsayılan olarak yalnızca bilgisayarda kalır. Mac ve Windows'ta birleşik rapor için:

1. [supabase.com](https://supabase.com) üzerinde ücretsiz bir proje oluştur.
2. **SQL Editor**'da `supabase/migrations/` altındaki dosyaları sırayla (`0001_…` … `0019_…`) çalıştır.
   Önceki bir sürümden geliyorsan yalnızca yeni dosyaları çalıştırman yeterli; dosyaları tekrar çalıştırmak
   zararsızdır. Giriş yaptıktan sonra **Ayarlar → Senkronizasyon → Sunucu şeması** hangi dosyaların eksik
   olduğunu ve her birinin neyi etkilediğini gösterir; **SQL'i kopyala** eksiklerin hepsini tek seferde
   SQL Editor'a yapıştırılacak hâle getirir. Eşitleme eksik dosyalarla da sürer, yalnızca ilgili veri taşınmaz;
   dosya sonradan çalıştırılınca bekleyenler kendiliğinden gönderilir.

   | Dosya | Ne yapar / çalıştırılmazsa |
   | --- | --- |
   | `0001_kum_sync.sql` | Temel tablolar (oturumlar, kategoriler/projeler, kurallar). Zorunlu. |
   | `0002_session_category.sql` | Oturumun kategorisi. Zorunlu. |
   | `0003_writer.sql` | Bilgisayarlar kendi gönderdiklerini geri indirmez; yoksa eşitleme eskisi gibi, daha yavaş sürer. |
   | `0004_session_project.sql` | Elle verilen projeler. Kum 0.4'ten itibaren zorunlu. |
   | `0005_clients.sql` | Müşteriler ve projelerin müşterisi. Kum 0.6'dan itibaren zorunlu. |
   | `0006_domain_rules.sql` | Web sitesi kuralları; yoksa web sitesi kuralı eklenince `rules_field_check` hatası. |
   | `0007_archive_budget.sql` | Proje arşivi ve sözleşme bütçeleri. |
   | `0008_settings.sql` | Ayarlar (zaman çizelgeleri, Google Sheets, takvim, gizlilik, hedefler, görünüm, yapay zekâ modeli). |
   | `0009_harden_grants.sql` | Tablo yetkilerini daraltır (anon rolünün yetkisi kalmaz); gerekmez ama önerilir. |
   | `0010_timesheet_entries.sql` | Zaman çizelgesi satırları (kaydedilen, gönderilen, silinen). |
   | `0011_timesheet_state.sql` | Satırların durum zamanı ve danışman adı. |
   | `0012_session_state.sql` | Atama ve silme, başka bilgisayarda süren oturumdan ayrı eşitlenir. |
   | `0013_session_block_from.sql` | Takvimde elle bölünen bloklar. |
   | `0014_calls.sql` | Görüşmeler; toplantı katılımı bütün bilgisayarlarla yargılanır. |
   | `0015_session_passive.sql` | Girdisiz izleme (video, görüşme). |
   | `0016_timesheet_marks.sql` | Zaman çizelgesine gönderilen bloklar öteki bilgisayarda da görünür. |
   | `0017_sync_nudges.sql` | Anında eşitleme (Realtime); yoksa değişiklikler en geç 5 dakikada gider. |
   | `0018_plan_blocks.sql` | Gün planının onaylı blokları; yoksa her bilgisayar kendi planını görür. |
   | `0019_lww_state_merge.sql` | Atama ve silmeler sunucuda ayrı birleşir; yoksa iki bilgisayar aynı anda çalışırken bir atama ya da silme kaybolabilir. |

   Yapay zekâ API anahtarı hiçbir dosyayla eşitlenmez; her bilgisayarda ayrıca girilir.
3. **Project Settings → API** sayfasından **Project URL** ve **anon / publishable** anahtarını kopyala.
4. Kum'da **Ayarlar → Senkronizasyon** bölümüne bu ikisini gir, sonra e-posta ve şifreyle
   **Hesap oluştur** (ya da **Giriş yap**). E-posta doğrulaması açıksa önce gelen bağlantıya tıkla.
5. Diğer bilgisayarda aynı proje bilgileri ve aynı hesapla giriş yap. Sürüm iş akışında
   `KUM_SUPABASE_URL` ve `KUM_SUPABASE_ANON_KEY` depo değişkenleri (*Settings → Secrets and variables
   → Actions → Variables*) tanımlıysa bu proje uygulamaya varsayılan olarak gömülür; yeni bilgisayarda
   yalnızca e-posta ve şifreyle giriş yapmak yeter.

**Ücretsiz plandaki proje sınırı dolduysa** Kum, başka bir uygulamanın projesinde ayrı bir şemada
çalışabilir: 2. adımda göçler yerine `supabase/kum_schema.sql` dosyasını çalıştır, *Project Settings →
Data API → Exposed schemas* listesine `kum` ekle ve Kum'da **Şema** alanına `kum` yaz. Diğer
uygulamanın tablolarına dokunulmaz; ancak kullanıcı listesi ve kota o projeyle ortaktır.

Nasıl çalışır: her satırın kimliği UUID'dir; değişen satırlar gönderilir, sunucuda son çekimden
beri değişenler alınır. Aynı satır iki cihazda değiştiyse daha yeni olan kazanır. Silmeler
yumuşaktır, o yüzden silinenler de eşitlenir. Satır güvenliği (RLS) sayesinde her kullanıcı yalnız
kendi verisini görür. Ayarlardan cihazdan bağımsız olanlar da eşitlenir; giriş yapılan cihazda
hesapta kayıtlı ayarlar o cihazın varsayılanlarının yerine geçer. Bağlantı bilgileri, oturum,
izin kurulumu ve takibin duraklatılması yalnızca o cihazda kalır.

## Sürüm çıkarmak

**Bir kerelik kurulum:** güncelleme imzalama anahtarını GitHub'da
*Settings → Secrets and variables → Actions → New repository secret* ile
`TAURI_SIGNING_PRIVATE_KEY` adıyla ekle (anahtar dosyasının içeriği). Anahtarın şifresi
yoksa `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` gerekmez. Anahtarı yedekle: kaybolursa
kurulu uygulamalar yeni sürümleri kabul etmez (açık anahtar `tauri.conf.json` içinde).

**macOS imza sertifikası (bir kerelik):** `bash scripts/macos-sign-cert.sh` kendinden imzalı
bir kod imzalama sertifikası üretir (`~/.kum-signing`). İki secret ekle:
`MACOS_CERTIFICATE` = `kum-codesign.p12.base64` dosyasının içeriği,
`MACOS_CERTIFICATE_PASSWORD` = `kum-codesign.password` dosyasının içeriği. CI ve sürüm iş
akışları sertifikayı geçici bir anahtar zincirine aktarıp paketi onunla imzalar; secret yoksa
ad-hoc imzaya döner. Klasörü yedekle: sertifika değişirse kullanıcılar izni bir kez daha verir.

**Apple notarization (isteğe bağlı):** İlk açılıştaki "geliştirici doğrulanamadı" uyarısını kaldırır;
yıllık ücretli [Apple Developer](https://developer.apple.com/programs/) üyeliği gerekir.

1. Apple Developer hesabında (*Certificates, Identifiers & Profiles*) bir **Developer ID Application**
   sertifikası oluştur, Anahtar Zinciri'nden özel anahtarıyla birlikte `.p12` olarak dışa aktar.
2. `MACOS_CERTIFICATE` secret'ını bu `.p12`'nin base64'üyle (`base64 -i kum.p12 | pbcopy`),
   `MACOS_CERTIFICATE_PASSWORD`'ı da dışa aktarırken verdiğin parolayla değiştir.
3. Üç secret ekle: `APPLE_ID` (Apple hesabının e-postası), `APPLE_PASSWORD`
   ([appleid.apple.com](https://appleid.apple.com) → *Uygulamaya özel parolalar*'dan alınan parola, hesap
   parolası değil), `APPLE_TEAM_ID` (Developer hesabındaki 10 karakterlik ekip kimliği).

Sonraki sürümden itibaren paket Apple'a onaylatılır ve onay pakete eklenir; iş akışı Gatekeeper'ın
paketi kabul ettiğini de denetler. Üçü birden verilmezse iş akışı hata verir; hiçbiri yoksa eskisi gibi
notarize etmeden devam eder. **İmza sertifikası değiştiği için Erişilebilirlik izni bir kez daha
verilir** (Sistem Ayarları → Gizlilik ve Güvenlik → Erişilebilirlik'te Kum'u kaldırıp yeniden ekle).

1. `app/src-tauri/tauri.conf.json`, `app/package.json` ve `app/src-tauri/Cargo.toml` içindeki sürümü artır.
2. Commit'le ve push'la. Sürümün etiketi yoksa ve en son sürümden yeniyse `Sürüm` iş akışı
   `v0.3.0` etiketini kendisi oluşturur (hangi daldan push'landığı fark etmez). Elle etiketlemek de
   olur: `git tag v0.3.0 && git push origin v0.3.0`
3. İş akışı Mac/Windows paketlerini imzalar ve `latest.json` ile birlikte yayınlanmış bir
   Release'e yükler.

### Otomatik güncelleme

Kum açılıştan 30 sn sonra ve sonra 6 saatte bir
`releases/latest/download/latest.json` dosyasını denetler. Yeni sürüm varsa arka planda
indirir ve imzasını doğrular; kurulum kullanıcı onayıyla yapılır (menü çubuğunda
**Güncellemeyi Yükle**, kenar çubuğundaki bildirim ya da *Ayarlar → Güncellemeler*).
Kurulumdan sonra uygulama yeniden başlar.

macOS paketi kendinden imzalı sabit bir sertifikayla imzalanır; Erişilebilirlik izni güncellemelerde
korunur. Apple Developer hesabıyla (yıllık ücretli) imzalanıp notarize edilene kadar ilk açılışta
"geliştirici doğrulanamadı" uyarısı çıkar.
