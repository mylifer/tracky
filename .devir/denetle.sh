#!/bin/sh
# Devir teslim kilidi. Claude Code, Codex ve Antigravity bunu kendiliğinden çalıştırır:
#   denetle.sh basla <arac>   oturum açılınca: DURUM.md'nin başını ajana gösterir
#   denetle.sh bitir <arac>   ajan işi bitirirken: kod değişti ama DURUM.md güncellenmediyse
#                             ajanı bir kez geri gönderir
# Yalnızca okur ve .git içine küçük bir işaret yazar. Hata olursa ajanı engellemez.
# Ayarları: .claude/settings.json, .codex/hooks.json, .agents/hooks.json

mod=$1
arac=$2
girdi=
[ -t 0 ] || girdi=$(cat 2>/dev/null | tr -d ' \t\r\n')

birak() {
  [ "$arac" = antigravity ] && { [ "$mod" = bitir ] && echo '{"decision":"stop"}' || echo '{}'; }
  exit 0
}

cd "$(dirname "$0")/.." 2>/dev/null || birak
[ -f DURUM.md ] || birak
gitdir=$(git rev-parse --absolute-git-dir 2>/dev/null) || birak
isaret=$gitdir/devir-oturum

# Kaydedilmemiş değişikliklerin parmak izi (DURUM.md sayılmaz)
parmak_izi() {
  { git status --porcelain -- . ':(exclude)DURUM.md'; git diff HEAD -- . ':(exclude)DURUM.md'; } 2>/dev/null | cksum | tr ' ' '-'
}

if [ "$mod" = basla ]; then
  # Sürdürülen ya da sıkıştırılan oturumda başlangıç noktası değişmez
  case $girdi in
    *'"source":"resume"'*|*'"source":"compact"'*) [ -f "$isaret" ] || yaz=1 ;;
    *) yaz=1 ;;
  esac
  [ -n "$yaz" ] && echo "$(git rev-parse HEAD 2>/dev/null) $(parmak_izi)" > "$isaret" 2>/dev/null
  [ "$arac" = antigravity ] && birak
  echo "Bu projenin devir notu DURUM.md. Başı aşağıda; devamını gerektiğinde dosyadan oku."
  echo "İş bitince ya da yarım kalınca DURUM.md'yi güncelle (kurallar: AGENTS.md, Devir teslim)."
  echo "-----"
  head -n 60 DURUM.md
  echo "----- Son commit'ler:"
  git log -8 --format='%h %cd %s' --date=short 2>/dev/null
  exit 0
fi

[ "$mod" = bitir ] || birak

# Bu turda zaten bir kez uyarıldıysa ya da iş kullanıcı/hata yüzünden kesildiyse bırak
case $girdi in
  *'"stop_hook_active":true'*|*'"continuationActive":true'*) birak ;;
  *'"fullyIdle":false'*|*'"terminationReason":"USER_CANCELED"'*|*'"terminationReason":"ERROR"'*) birak ;;
esac

# Not şu an yazılmış, henüz commit'lenmemiş
[ -n "$(git status --porcelain -- DURUM.md 2>/dev/null)" ] && birak

bas_commit=
bas_iz=
[ -f "$isaret" ] && read -r bas_commit bas_iz < "$isaret"

# Başlangıç: DURUM.md'nin son güncellenişi ile oturumun başı arasından yeni olanı
taban=$(git log -1 --format=%H -- DURUM.md 2>/dev/null)
if [ -n "$bas_commit" ] && git cat-file -e "$bas_commit^{commit}" 2>/dev/null; then
  if [ -z "$taban" ] || git merge-base --is-ancestor "$taban" "$bas_commit" 2>/dev/null; then
    taban=$bas_commit
  fi
fi

degisti=
if [ -n "$taban" ]; then
  git diff --quiet "$taban" HEAD -- . ':(exclude)DURUM.md' 2>/dev/null
  [ $? -eq 1 ] && degisti=1
fi
simdi=$(parmak_izi)
bos=$(printf '' | cksum | tr ' ' '-')
[ "$simdi" != "$bos" ] && [ "$simdi" != "$bas_iz" ] && degisti=1

[ -n "$degisti" ] || birak

mesaj="Bitirmeden önce: bu projede değişiklik var ama DURUM.md güncellenmedi. Sonraki yapay zekâ aracı yalnızca o dosyadan devam edecek. DURUM.md'ye şu anki durumu, yarım kalanları, denenip işe yaramayanları, kullanıcının kararlarını ve sıradaki adımı yaz; eskiyen satırları sil. Küçük bir değişiklikse tek satır yeter. Sonra AGENTS.md'deki Git kurallarına göre commit'leyip gönder. Bunu kullanıcıdan isteme, kendin yap; sonra asıl yanıtını kısaca yinele."

if [ "$arac" = antigravity ]; then
  printf '{"decision":"continue","reason":"%s"}\n' "$mesaj"
  exit 0
fi
printf '%s\n' "$mesaj" >&2
exit 2
