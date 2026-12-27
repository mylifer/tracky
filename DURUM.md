# Devir notu: Kum (tracky)

> Bu ilk not 27 Aralık 2026'da README'den ve commit geçmişinden çıkarıldı; sohbetlerde kalan
> kararları içermez. Yanlış ya da eksik görürsen düzelt.

## Şu an (27 Aralık 2026)

- Varsayılan dal `claude/jolly-faraday-eam05n`, sürüm **0.9.226**: projesiz bloklar artık
  kendiliğinden atanmıyor, onaya öneri olarak sunuluyor. Testler geçmeden sürüm etiketi oluşmuyor.
- GitHub'da yalnızca 0.9.226 sürümü duruyor; eskileri kullanıcının isteğiyle silindi.
- Zaman çizelgesinin Google Tablosu yalnızca yetkili hesaplara açık; aktarım bu ayarla denendi,
  çalışıyor. Tablo yeniden herkese açılmaz.
- 0.9.225: Analiz bölümü (Eğilimler, Müşteriler ve Aylık Rapor, Projeler, Bütçeler) sol alt menüye
  taşındı.

## Yarım kalan

- "Güvenlik" denetimi düşüyor: RUSTSEC-2026-0724 (`zbus` 5.19). `zbus` yalnızca Linux derlemesinde
  var, Mac ve Windows paketlerine girmiyor. Yok sayılıp sayılmayacağı kararlaştırılmadı
  (`.cargo/audit.toml`).
- Supabase: `0019_lww_state_merge.sql` göçünün sunucuda çalışıp çalışmadığı bilinmiyor. İş akışı
  `SUPABASE_DB_URL` sırrı olmadığı için göçleri kendisi uygulamıyor.

## Sıradaki adım

- Kullanıcıya sunulan, henüz kararlaştırılmamış fikirler: kayıtları başka bir yere yedekleme,
  ay kilitleme, izin ve tatil günleri.
