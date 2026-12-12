import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ShieldAlert, Trash2 } from "lucide-react";
import { api, type RuleAuditIssue, type RuleAuditReport, type RuleField, type Tag, type TagKind } from "../api";
import { Button } from "./ui/button";
import { friendlyError, toast, undoable, useChanged } from "../lib/feedback";
import { tagColor } from "../lib/tags";
import { cn } from "../lib/utils";

const FIELD_LABEL: Record<RuleField, string> = {
  app: "Uygulama",
  title: "Başlık",
  domain: "Adres",
};

type Filter = "all" | "shadowed" | "unused";

/**
 * Kural denetçisi: son 90 günde başka bir kural tarafından gölgelenen (çakışan) veya
 * hiç eşleşmeyen kuralları listeler ve tek tıkla (geri alınabilir) silmeye izin verir.
 */
export function RuleAuditor({
  kind,
  tags,
  rulesCount,
  onSelectTag,
  onChanged,
}: {
  kind: TagKind;
  tags: Tag[];
  rulesCount: number;
  onSelectTag: (tagId: string) => void;
  onChanged: () => Promise<void>;
}) {
  const [report, setReport] = useState<RuleAuditReport | null>(null);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rev, setRev] = useState(0);
  useChanged(() => setRev((v) => v + 1));

  useEffect(() => {
    let live = true;
    api.auditRules(90).then(
      (r) => live && setReport(r),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [rulesCount, rev]);

  const tagMap = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags]);

  const issues = useMemo(
    () => (report?.issues ?? []).filter((i) => i.kind === kind && tagMap.has(i.rule.tagId)),
    [report, kind, tagMap],
  );
  const shadowedCount = issues.filter((i) => i.reason === "shadowed").length;
  const unusedCount = issues.filter((i) => i.reason === "unused").length;

  const shown = useMemo(
    () => (filter === "all" ? issues : issues.filter((i) => i.reason === filter)),
    [issues, filter],
  );

  if (issues.length === 0) return null;

  async function removeRule(issue: RuleAuditIssue) {
    setBusyId(issue.rule.id);
    try {
      await undoable(api.deleteRule(issue.rule.id), `“${issue.rule.pattern}” kuralı silindi`);
      await onChanged();
    } catch (e) {
      toast(friendlyError(e), { tone: "error" });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-2.5 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 text-left font-medium text-amber-800 dark:text-amber-300"
      >
        <span className="flex flex-wrap items-center gap-2">
          <ShieldAlert className="size-3.5 shrink-0" />
          <span>
            Kural denetçisi: {issues.length} kural incelenmeli
            <span className="ml-1.5 font-normal text-amber-800/80 dark:text-amber-300/80">
              ({shadowedCount > 0 ? `${shadowedCount} çakışan` : ""}
              {shadowedCount > 0 && unusedCount > 0 ? " · " : ""}
              {unusedCount > 0 ? `${unusedCount} son ${report?.days ?? 90} günde eşleşmedi` : ""})
            </span>
          </span>
        </span>
        <ChevronDown className={cn("size-3.5 shrink-0 transition-transform", !open && "-rotate-90")} />
      </button>

      {open && (
        <div className="mt-2.5 space-y-2 border-t border-amber-500/20 pt-2.5">
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                ["all", `Tümü (${issues.length})`],
                ["shadowed", `Çakışan (${shadowedCount})`],
                ["unused", `Eşleşmeyen (${unusedCount})`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setFilter(id)}
                className={cn(
                  "rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                  filter === id
                    ? "bg-amber-500/25 text-amber-950 dark:text-amber-100"
                    : "text-muted-foreground hover:bg-amber-500/10 hover:text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <ul className="max-h-64 divide-y divide-amber-500/15 overflow-y-auto">
            {shown.map((issue) => {
              const tag = tagMap.get(issue.rule.tagId);
              const blocker = issue.shadowedBy ? tagMap.get(issue.shadowedBy.tagId) : null;
              return (
                <li
                  key={issue.rule.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-[11px]"
                >
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    {tag && (
                      <button
                        type="button"
                        onClick={() => onSelectTag(tag.id)}
                        className="inline-flex items-center gap-1 rounded bg-background/80 px-1.5 py-0.5 font-medium text-foreground hover:bg-accent"
                      >
                        <i className="size-2 rounded-full" style={{ background: tagColor(tag) }} />
                        {tag.name}
                      </button>
                    )}
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {FIELD_LABEL[issue.rule.field]}
                    </span>
                    <code className="rounded bg-background/70 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                      {issue.rule.pattern}
                    </code>
                    {issue.reason === "shadowed" ? (
                      <span className="text-amber-900/85 dark:text-amber-200/90">
                        · {issue.shadowedBy ? `“${issue.shadowedBy.pattern}”` : "başka kural"}
                        {blocker ? ` (${blocker.name})` : ""} tarafından gölgeleniyor
                      </span>
                    ) : (
                      <span className="text-muted-foreground">· son {report?.days ?? 90} günde eşleşmedi</span>
                    )}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busyId === issue.rule.id}
                    onClick={() => void removeRule(issue)}
                    className="h-6 gap-1 px-2 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 className="size-3" />
                    Sil
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
