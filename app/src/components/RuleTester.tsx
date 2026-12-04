import { useEffect, useState } from "react";
import { FlaskConical, ChevronDown, ChevronRight } from "lucide-react";
import { api, type RuleExplanation, type RuleField, type Tag, type UsageTotal } from "../api";
import { Input } from "./ui/input";
import { Badge } from "./ui/badge";
import { tagColor } from "../lib/tags";
import { cn } from "../lib/utils";

const FIELD_LABEL: Record<RuleField, string> = {
  domain: "Site",
  title: "Başlık",
  app: "Uygulama",
};

/**
 * Kural test ve öncelik simülatörü: örnek bir pencere başlığı, site adresi veya uygulama kimliği
 * yazıldığında hangi projenin/kategorinin kazanacağını ve gölgede kalan kuralları gösterir.
 */
export function RuleTester({
  tags,
  apps,
  onSelectTag,
}: {
  tags: Tag[];
  apps: UsageTotal[];
  onSelectTag?: (tagId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [url, setUrl] = useState("");
  const [appId, setAppId] = useState("");
  const [result, setResult] = useState<RuleExplanation | null>(null);

  const hasInput = !!(title.trim() || url.trim() || appId.trim());

  useEffect(() => {
    if (!open || !hasInput) {
      setResult(null);
      return;
    }
    let alive = true;
    const t = setTimeout(() => {
      api.testRules(appId, title, url || null).then(
        (r) => alive && setResult(r),
        () => alive && setResult(null),
      );
    }, 120);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [open, hasInput, appId, title, url]);

  const tagOf = (id: string | null) => (id ? tags.find((t) => t.id === id) : undefined);
  const project = tagOf(result?.project ?? null);
  const category = tagOf(result?.category ?? null);

  return (
    <div className="rounded-xl border bg-card">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <FlaskConical className="size-3.5 shrink-0" />
        <span>Kural dene</span>
        <span className="text-[11px] font-normal text-muted-foreground/80">
          — Başlık, site veya uygulama yapıştırıp hangi kuralın kazandığını gör
        </span>
        {open ? <ChevronDown className="ml-auto size-3.5" /> : <ChevronRight className="ml-auto size-3.5" />}
      </button>
      {open && (
        <div className="space-y-2.5 border-t px-3.5 py-3">
          <div className="grid gap-2 sm:grid-cols-3">
            <Input
              className="h-8 text-xs"
              placeholder="Pencere başlığı (örn. LOY-214)"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              aria-label="Test pencere başlığı"
            />
            <Input
              className="h-8 text-xs"
              placeholder="Web adresi (örn. jira.togg.com)"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              aria-label="Test web adresi"
            />
            <Input
              className="h-8 text-xs"
              list="rule-tester-apps"
              placeholder="Uygulama kimliği (isteğe bağlı)"
              value={appId}
              onChange={(e) => setAppId(e.target.value)}
              aria-label="Test uygulama kimliği"
            />
            <datalist id="rule-tester-apps">
              {apps.map((a) => (
                <option key={a.key} value={a.key}>
                  {a.label}
                </option>
              ))}
            </datalist>
          </div>
          {hasInput && result && (
            <div className="space-y-2 rounded-lg bg-muted/40 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-muted-foreground">
                  Proje:{" "}
                  {project ? (
                    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                      <i className="size-2 rounded-full" style={{ background: tagColor(project) }} />
                      {project.name}
                    </span>
                  ) : (
                    <span>Eşleşmedi</span>
                  )}
                </span>
                <span className="text-muted-foreground">
                  Kategori:{" "}
                  {category ? (
                    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                      <i className="size-2 rounded-full" style={{ background: tagColor(category) }} />
                      {category.name}
                    </span>
                  ) : (
                    <span>Eşleşmedi</span>
                  )}
                </span>
              </div>
              {result.matches.length > 0 ? (
                <ul className="space-y-1 border-t pt-1.5">
                  {result.matches.map((m, idx) => {
                    const tag = tagOf(m.rule.tagId);
                    return (
                      <li key={`${m.rule.id}-${idx}`} className="flex items-center gap-2 text-[11px]">
                        <Badge variant={m.winner ? "default" : "secondary"} className="h-4 px-1.5 text-[10px]">
                          {m.winner ? "Kazanan" : "Gölgede"}
                        </Badge>
                        <span className="text-muted-foreground">{FIELD_LABEL[m.rule.field]}:</span>
                        <code className="rounded bg-background px-1 py-0.5 text-[11px]">{m.rule.pattern}</code>
                        <span className="text-muted-foreground">→</span>
                        <button
                          type="button"
                          onClick={() => tag && onSelectTag?.(tag.id)}
                          className={cn(
                            "inline-flex items-center gap-1 font-medium",
                            onSelectTag ? "hover:underline" : "cursor-default",
                          )}
                        >
                          <i className="size-2 rounded-full" style={{ background: tagColor(tag) }} />
                          {tag?.name ?? m.rule.tagId}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-[11px] text-muted-foreground">Hiçbir kural eşleşmedi.</p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
