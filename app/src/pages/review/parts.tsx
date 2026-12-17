import { useState } from "react";
import { CheckCircle2 } from "lucide-react";
import { Button } from "../../components/ui/button";

/** Gözden geçir sayfasının yardımcı parçaları: yükleme iskeleti, boş durum ve gizlenenler. */

export function ReviewSkeleton() {
  return (
    <div className="space-y-2.5">
      <div className="skeleton h-4 w-56 rounded-full" />
      <div className="skeleton h-[260px] rounded-2xl" />
    </div>
  );
}

export function AllDone() {
  return (
    <div className="flex flex-col items-center gap-3 rounded-2xl border border-dashed px-6 py-12 text-center">
      <div className="grid size-12 place-items-center rounded-2xl bg-gradient-to-br from-emerald-400 to-teal-500 text-white shadow-md shadow-emerald-500/20">
        <CheckCircle2 className="size-6" />
      </div>
      <div>
        <p className="text-[15px] font-semibold">Tertemiz</p>
        <p className="mt-1 text-[13px] text-muted-foreground">Bu dönemde atanmamış süre yok.</p>
      </div>
    </div>
  );
}

export function IgnoredList({ keys, onShow }: { keys: string[]; onShow: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="px-1 text-xs text-muted-foreground">
      <button
        type="button"
        className="rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        Gizlenenler ({keys.length}) {open ? "▴" : "▾"}
      </button>
      {open && (
        <ul className="mt-2 flex flex-wrap gap-1.5">
          {keys.map((k) => (
            <li key={k} className="inline-flex items-center gap-1 rounded-md border bg-card py-0.5 pr-0.5 pl-2">
              <span>{k.replace(/^(site|app):/, "")}</span>
              <Button size="sm" variant="ghost" className="h-5 px-1.5 text-[11px]" onClick={() => onShow(k)}>
                Göster
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
