//! Tarayıcı adresi okumanın platformdan bağımsız kısmı: önbellek ve adres çubuğu metninin
//! adres olup olmadığına karar verme.

use std::time::{Duration, Instant};

/// Aynı pencerede adres en çok bu sıklıkla yeniden okunur.
const REFRESH: Duration = Duration::from_secs(15);

/// Adres her gözlemde okunmaz: erişilebilirlik ağacında gezinmek saniyelik takibe göre
/// pahalıdır. Aynı uygulama ve başlık için `REFRESH` boyunca önceki sonuç kullanılır.
#[derive(Debug, Default)]
pub(crate) struct AddressCache {
    last: Option<Entry>,
}

#[derive(Debug)]
struct Entry {
    app_id: String,
    title: String,
    url: Option<String>,
    read_at: Instant,
    /// Ardışık boş okuma sayısı: bir kez boş dönünce önceki adres korunur, üst üste iki kez
    /// boş dönerse (örn. `about:blank` / `chrome://settings`) bayat adres temizlenir.
    misses: u8,
}

impl AddressCache {
    pub(crate) fn get(
        &mut self,
        app_id: &str,
        title: &str,
        read: impl FnOnce() -> Option<String>,
    ) -> Option<String> {
        let same = self
            .last
            .as_ref()
            .filter(|e| e.app_id == app_id && e.title == title);
        if let Some(e) = same
            && e.read_at.elapsed() < REFRESH
        {
            return e.url.clone();
        }
        // Aynı pencerede adres bir an okunamazsa (adres çubuğuna yazılıyor, sayfa yükleniyor)
        // önceki adres tek seferlik korunur; üst üste iki kez okunamazsa temizlenir.
        let fresh = read();
        let (url, misses) = match fresh {
            Some(u) => (Some(u), 0),
            None => match same {
                Some(e) if e.misses == 0 && e.url.is_some() => (e.url.clone(), 1),
                _ => (None, 2),
            },
        };
        self.last = Some(Entry {
            app_id: app_id.to_string(),
            title: title.to_string(),
            url: url.clone(),
            read_at: Instant::now(),
            misses,
        });
        url
    }
}

/// Adres çubuğundaki metin bir web adresi mi? (Yazılmakta olan arama metni, dosya adı veya
/// sürüm numarası değil.)
pub(crate) fn looks_like_address(text: &str) -> bool {
    let text = text.trim();
    if text.is_empty() || text.contains(char::is_whitespace) {
        return false;
    }
    let has_scheme = text.contains("://");
    if !(has_scheme || text.contains('.') || text.starts_with("localhost")) {
        return false;
    }
    let Some(domain) = tracky_core::url_util::domain_of(text) else {
        return false;
    };
    if !has_scheme && !text.starts_with("localhost") {
        // "0.9.74" gibi sürüm numaralarını (salt rakam + nokta, tam 4 oktet IPv4 hariç)
        // ve "main.rs" / "package.json" gibi dosya adlarını web adresi sanma.
        if domain.chars().all(|c| c.is_ascii_digit() || c == '.') && domain.split('.').count() != 4
        {
            return false;
        }
        const FILE_EXTS: &[&str] = &[
            "rs", "ts", "tsx", "js", "jsx", "json", "toml", "yaml", "yml", "md", "txt", "css",
            "scss", "html", "xml", "sql", "py", "rb", "go", "swift", "kt", "java", "c", "cpp", "h",
            "hpp", "sh", "zsh", "env", "lock", "log", "csv", "xlsx", "docx", "pdf", "png", "jpg",
            "jpeg", "svg", "gif", "webp", "zip", "dmg", "pkg",
        ];
        if let Some((_, ext)) = domain.rsplit_once('.')
            && FILE_EXTS.contains(&ext)
        {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caches_per_window_and_keeps_the_last_address() {
        let mut cache = AddressCache::default();
        let mut reads = 0;
        let mut read = |url: Option<&str>| {
            reads += 1;
            url.map(str::to_string)
        };
        assert_eq!(
            cache.get("chrome", "A", || read(Some("a.com"))).as_deref(),
            Some("a.com")
        );
        assert_eq!(
            cache.get("chrome", "A", || read(Some("b.com"))).as_deref(),
            Some("a.com")
        );
        assert_eq!(cache.get("chrome", "B", || read(None)), None);
        assert_eq!(reads, 2);
    }

    #[test]
    fn recognizes_addresses() {
        assert!(looks_like_address("github.com/mylifer/tracky"));
        assert!(looks_like_address("https://mail.google.com/mail/u/0/"));
        assert!(looks_like_address("localhost:3000"));
        assert!(!looks_like_address("rust borrow checker"));
        assert!(!looks_like_address("kum"));
        assert!(!looks_like_address(""));
    }
}
