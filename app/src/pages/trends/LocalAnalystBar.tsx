import { useCallback, useState } from "react";
import { Sparkles } from "lucide-react";
import { Button } from "../../components/ui/button";
import { useLatest } from "../../lib/latest";
import { answerSmartQuery, type SmartAnswer } from "../../lib/smartQuery";

const ANALYST_PRESETS = [
  "Son 3 ayda en verimli günüm",
  "Bu ay en verimli saatim",
  "Hangi müşteri en çok toplantı yiyor",
  "Geçen aya göre değişim",
  "Bu ay derin odak oranım",
  "Bu ay en çok hangi uygulama",
];

/** Sıfır maliyetli, %100 yerel SQLite analisti: Eğilimler sayfasından tek tıkla veya yazarak soru sor. */
export function LocalAnalystBar() {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<SmartAnswer | null>(null);
  const [loading, setLoading] = useState(false);
  const [miss, setMiss] = useState(false);
  const latest = useLatest();

  const ask = useCallback(
    async (q: string) => {
      const trimmed = q.trim();
      if (!trimmed) return;
      const current = latest();
      setQuestion(trimmed);
      setLoading(true);
      setMiss(false);
      try {
        const res = await answerSmartQuery(trimmed);
        if (!current()) return;
        setAnswer(res);
        setMiss(!res);
      } catch {
        if (!current()) return;
        setAnswer(null);
        setMiss(true);
      } finally {
        if (current()) setLoading(false);
      }
    },
    [latest],
  );

  return (
    <div className="space-y-2.5 rounded-xl border bg-card/80 px-4 py-3 shadow-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Sparkles className="size-3.5 text-primary" />
          Yerel Analist
        </span>
        <span className="rounded-full bg-success/12 px-2 py-0.5 text-[10px] font-medium text-success">
          %100 yerel · ücretsiz
        </span>
        <form
          className="flex min-w-52 flex-1 items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            void ask(question);
          }}
        >
          <input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Verine sor: son 3 ayda en verimli günüm, hangi müşteri en çok toplantı yiyor…"
            aria-label="Yerel analiste soru sor"
            className="h-7 min-w-0 flex-1 rounded-md border bg-background px-2.5 text-xs outline-none focus:ring-2 focus:ring-ring/40"
          />
          <Button type="submit" size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={loading}>
            {loading ? "…" : "Sor"}
          </Button>
        </form>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {ANALYST_PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => void ask(p)}
            className="rounded-full border border-border/70 bg-muted/40 px-2.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:bg-primary/10 hover:text-foreground"
          >
            {p}
          </button>
        ))}
      </div>
      {answer && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/25 bg-primary/8 px-3 py-2">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-primary">{answer.title}</div>
            {answer.detail && <div className="text-[11px] text-muted-foreground">{answer.detail}</div>}
          </div>
          <div className="shrink-0 text-sm font-semibold text-foreground tabular">{answer.value}</div>
        </div>
      )}
      {miss && !loading && (
        <p className="text-[11px] text-muted-foreground">
          Bu soruya yerel veriyle doğrudan yanıt çıkarılamadı — yukarıdaki örneklerden birini deneyebilirsin.
        </p>
      )}
    </div>
  );
}
