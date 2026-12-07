import { useEffect, useMemo, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { BudgetUsage, Client, ClientContract, ContractExtraItem, Tag } from "../api";
import { tagColor } from "../lib/tags";
import { cn } from "../lib/utils";
import { BudgetMeter } from "./Budget";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const CURRENCIES = [
  { code: "TRY", label: "TRY (₺)" },
  { code: "USD", label: "USD ($)" },
  { code: "EUR", label: "EUR (€)" },
] as const;

const WEEKS_PER_MONTH = 4.33;

type DraftItem = { id: number; label: string; amount: string };
type PriceSource = "daily" | "monthly" | null;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function numStr(v: number | null | undefined): string {
  return v != null && Number.isFinite(v) ? String(v).replace(".", ",") : "";
}

function parseNum(s: string): number | null {
  const t = s.trim();
  if (!t) return null;
  // Türkçe binlik ayracı: "150.000" ya da "150.000,50" → 150000 / 150000.5
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) {
    const grouped = Number(t.replace(/\./g, "").replace(",", "."));
    return Number.isFinite(grouped) && grouped >= 0 ? grouped : null;
  }
  const direct = Number(t.replace(",", "."));
  if (Number.isFinite(direct) && direct >= 0) return direct;
  const grouped = Number(t.replace(/\./g, "").replace(",", "."));
  if (Number.isFinite(grouped) && grouped >= 0) return grouped;
  return null;
}

function formatMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat("tr-TR", {
      style: "currency",
      currency,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${amount.toLocaleString("tr-TR", { maximumFractionDigits: 2 })} ${currency}`;
  }
}

function formatAg(v: number): string {
  return round1(v).toLocaleString("tr-TR", { maximumFractionDigits: 1 });
}

export function ClientContractEditor({
  client,
  contract,
  budget,
  dayHours,
  color,
  projects,
  onSave,
  onOpenProject,
}: {
  client: Client;
  contract: ClientContract | undefined;
  budget?: BudgetUsage;
  dayHours: number;
  color: string;
  projects: Tag[];
  onSave: (contract: ClientContract | null) => Promise<void>;
  onOpenProject: (id: string) => void;
}) {
  const initialTotal = contract?.totalDays ?? client.budgetDays ?? null;

  const [monthlyDays, setMonthlyDays] = useState(numStr(initialTotal));
  const [weeklyDays, setWeeklyDays] = useState(numStr(contract?.weeklyDays));
  const [dailyRate, setDailyRate] = useState(numStr(contract?.dailyRate));
  const [monthlyInvoice, setMonthlyInvoice] = useState(numStr(contract?.monthlyInvoice));
  const [priceSource, setPriceSource] = useState<PriceSource>(
    contract?.monthlyInvoice != null ? "monthly" : contract?.dailyRate != null ? "daily" : null,
  );
  const [vatRate, setVatRate] = useState(numStr(contract?.vatRate ?? 20));
  const [currency, setCurrency] = useState(contract?.currency || "TRY");
  const [items, setItems] = useState<DraftItem[]>(() =>
    (contract?.extraItems ?? []).map((it, i) => ({
      id: i + 1,
      label: it.label,
      amount: numStr(it.amount),
    })),
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const t = contract?.totalDays ?? client.budgetDays ?? null;
    setMonthlyDays(numStr(t));
    setWeeklyDays(numStr(contract?.weeklyDays));
    setDailyRate(numStr(contract?.dailyRate));
    setMonthlyInvoice(numStr(contract?.monthlyInvoice));
    setPriceSource(contract?.monthlyInvoice != null ? "monthly" : contract?.dailyRate != null ? "daily" : null);
    setVatRate(numStr(contract?.vatRate ?? 20));
    setCurrency(contract?.currency || "TRY");
    setItems(
      (contract?.extraItems ?? []).map((it, i) => ({
        id: i + 1,
        label: it.label,
        amount: numStr(it.amount),
      })),
    );
  }, [client.id, client.budgetDays, contract]);

  function effectiveDays(mStr: string, wStr: string): number | null {
    const m = parseNum(mStr);
    if (m != null && m > 0) return m;
    const w = parseNum(wStr);
    if (w != null && w > 0) return round1(w * WEEKS_PER_MONTH);
    return null;
  }

  function syncPrice(days: number | null, source: PriceSource, curDaily: string, curMonthly: string) {
    if (!days || days <= 0) return;
    if (source === "monthly") {
      const m = parseNum(curMonthly);
      if (m != null && m > 0) setDailyRate(numStr(round2(m / days)));
    } else if (source === "daily") {
      const d = parseNum(curDaily);
      if (d != null && d > 0) setMonthlyInvoice(numStr(round2(d * days)));
    }
  }

  function handleWeeklyChange(val: string) {
    setWeeklyDays(val);
    const w = parseNum(val);
    if (w != null && w > 0) {
      const autoDays = round1(w * WEEKS_PER_MONTH);
      setMonthlyDays(numStr(autoDays));
      syncPrice(autoDays, priceSource, dailyRate, monthlyInvoice);
    }
  }

  function handleMonthlyDaysChange(val: string) {
    setMonthlyDays(val);
    const d = parseNum(val);
    if (d != null && d > 0) {
      if (!weeklyDays.trim()) setWeeklyDays(numStr(round1(d / WEEKS_PER_MONTH)));
      syncPrice(d, priceSource, dailyRate, monthlyInvoice);
    }
  }

  function handleMonthlyInvoiceChange(val: string) {
    setMonthlyInvoice(val);
    setPriceSource("monthly");
    const inv = parseNum(val);
    const days = effectiveDays(monthlyDays, weeklyDays);
    if (inv != null && inv > 0 && days != null && days > 0) {
      setDailyRate(numStr(round2(inv / days)));
    } else if (!val.trim()) {
      setDailyRate("");
    }
  }

  function handleDailyRateChange(val: string) {
    setDailyRate(val);
    setPriceSource("daily");
    const r = parseNum(val);
    const days = effectiveDays(monthlyDays, weeklyDays);
    if (r != null && r > 0 && days != null && days > 0) {
      setMonthlyInvoice(numStr(round2(r * days)));
    } else if (!val.trim()) {
      setMonthlyInvoice("");
    }
  }

  const parsed = useMemo(() => {
    const days = parseNum(monthlyDays);
    const weekly = parseNum(weeklyDays);
    const rate = parseNum(dailyRate);
    const invoice = parseNum(monthlyInvoice);
    const vat = parseNum(vatRate) ?? 20;
    const extraItems: ContractExtraItem[] = items
      .map((it) => ({ label: it.label.trim(), amount: parseNum(it.amount) ?? 0 }))
      .filter((it) => it.label.length > 0 || it.amount > 0);
    const extraSum = extraItems.reduce((s, it) => s + it.amount, 0);
    const calcDays = days ?? (weekly ? round1(weekly * WEEKS_PER_MONTH) : null);
    const baseMonthly = invoice ?? (rate != null && calcDays != null ? round2(rate * calcDays) : 0);
    const monthlyNet = baseMonthly + extraSum;
    const monthlyVat = monthlyNet * (vat / 100);
    const monthlyGross = monthlyNet + monthlyVat;
    return { days, weekly, rate, invoice, vat, extraItems, calcDays, monthlyNet, monthlyVat, monthlyGross };
  }, [monthlyDays, weeklyDays, dailyRate, monthlyInvoice, vatRate, items]);

  const dirty = useMemo(() => {
    const prevTotal = contract?.totalDays ?? client.budgetDays ?? null;
    const prevItems = contract?.extraItems ?? [];
    const itemsChanged =
      prevItems.length !== parsed.extraItems.length ||
      prevItems.some((p, i) => p.label !== parsed.extraItems[i]?.label || p.amount !== parsed.extraItems[i]?.amount);
    return (
      (parsed.days ?? null) !== (prevTotal ?? null) ||
      (parsed.weekly ?? null) !== (contract?.weeklyDays ?? null) ||
      (parsed.rate ?? null) !== (contract?.dailyRate ?? null) ||
      (parsed.invoice ?? null) !== (contract?.monthlyInvoice ?? null) ||
      parsed.vat !== (contract?.vatRate ?? 20) ||
      currency !== (contract?.currency || "TRY") ||
      itemsChanged
    );
  }, [contract, client.budgetDays, parsed, currency]);

  const allocatedProjects = useMemo(() => projects.filter((p) => (p.budgetDays ?? 0) > 0), [projects]);
  const allocatedTotal = useMemo(
    () => allocatedProjects.reduce((s, p) => s + (p.budgetDays ?? 0), 0),
    [allocatedProjects],
  );
  const budgetDays = parsed.days ?? 0;
  const remainingDays = budgetDays - allocatedTotal;

  async function handleSave() {
    setSaving(true);
    try {
      const hasAny =
        parsed.days != null ||
        parsed.weekly != null ||
        parsed.rate != null ||
        parsed.invoice != null ||
        parsed.extraItems.length > 0;
      const next: ClientContract | null = hasAny
        ? {
            period: "monthly",
            totalDays: parsed.days,
            weeklyDays: parsed.weekly,
            dailyRate: parsed.rate,
            monthlyInvoice: parsed.invoice,
            vatRate: parsed.vat,
            currency,
            extraItems: parsed.extraItems,
          }
        : null;
      await onSave(next);
    } finally {
      setSaving(false);
    }
  }

  async function handleClear() {
    setSaving(true);
    try {
      await onSave(null);
    } finally {
      setSaving(false);
    }
  }

  const hasExisting = !!contract || (client.budgetDays ?? 0) > 0;

  return (
    <div className="space-y-3 rounded-lg border bg-muted/20 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="text-xs font-medium text-foreground">Aylık bütçe & fatura</div>
          <div className="text-[11px] text-muted-foreground">Her ayın 1'inde otomatik yenilenir.</div>
        </div>
        <select
          value={currency}
          onChange={(e) => setCurrency(e.target.value)}
          className="h-7 rounded-md border bg-background px-2 text-xs"
          aria-label="Para birimi"
        >
          {CURRENCIES.map((c) => (
            <option key={c.code} value={c.code}>
              {c.label}
            </option>
          ))}
        </select>
      </div>

      {/* Temiz 2x2 grid */}
      <div className="grid grid-cols-2 gap-2.5">
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-muted-foreground">Haftalık çalışma günü</span>
          <Input
            inputMode="decimal"
            className="h-8 text-right text-xs tabular"
            placeholder="ör. 3"
            value={weeklyDays}
            onChange={(e) => handleWeeklyChange(e.target.value)}
          />
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-muted-foreground">Aylık bütçe (adam-gün)</span>
          <Input
            inputMode="decimal"
            className="h-8 text-right text-xs tabular"
            placeholder="ör. 12"
            value={monthlyDays}
            onChange={(e) => handleMonthlyDaysChange(e.target.value)}
          />
        </label>
        <div className="grid grid-cols-[1fr_4.5rem] gap-1.5">
          <label className="space-y-1">
            <span className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
              <span>Aylık fatura</span>
              {priceSource === "daily" && monthlyInvoice && (
                <span className="text-[10px] font-normal text-primary">oto</span>
              )}
            </span>
            <Input
              inputMode="decimal"
              className="h-8 text-right text-xs tabular"
              placeholder="KDV hariç"
              value={monthlyInvoice}
              onChange={(e) => handleMonthlyInvoiceChange(e.target.value)}
            />
          </label>
          <label className="space-y-1">
            <span className="block text-[11px] font-medium text-muted-foreground">KDV %</span>
            <Input
              inputMode="decimal"
              className="h-8 text-right text-xs tabular"
              placeholder="20"
              value={vatRate}
              onChange={(e) => setVatRate(e.target.value)}
            />
          </label>
        </div>
        <label className="space-y-1">
          <span className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
            <span>Günlük ücret (KDV hariç)</span>
            {priceSource === "monthly" && dailyRate && (
              <span className="text-[10px] font-normal text-primary">oto</span>
            )}
          </span>
          <Input
            inputMode="decimal"
            className="h-8 text-right text-xs tabular"
            placeholder="otomatik"
            value={dailyRate}
            onChange={(e) => handleDailyRateChange(e.target.value)}
          />
        </label>
      </div>

      {/* Ek fatura kalemleri (boşsa tek satır) */}
      <div className="space-y-1.5">
        {items.map((it) => (
          <div key={it.id} className="flex items-center gap-1.5">
            <Input
              className="h-7 flex-1 text-xs"
              placeholder="Ek kalem (ör. Lisans, danışmanlık)"
              value={it.label}
              onChange={(e) =>
                setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, label: e.target.value } : x)))
              }
            />
            <Input
              inputMode="decimal"
              className="h-7 w-28 text-right text-xs tabular"
              placeholder="KDV hariç"
              value={it.amount}
              onChange={(e) =>
                setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, amount: e.target.value } : x)))
              }
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-7 text-muted-foreground hover:text-destructive"
              onClick={() => setItems((prev) => prev.filter((x) => x.id !== it.id))}
              aria-label="Kalemi kaldır"
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        ))}
        <button
          type="button"
          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
          onClick={() =>
            setItems((prev) => [...prev, { id: (prev[prev.length - 1]?.id ?? 0) + 1, label: "", amount: "" }])
          }
        >
          <Plus className="size-3" /> Ek fatura kalemi ekle
        </button>
      </div>

      {/* Kompakt aylık + yıllık özet */}
      {parsed.monthlyNet > 0 && (
        <div className="space-y-1 rounded-md border bg-background/80 px-3 py-2 text-xs tabular">
          <div className="flex justify-between">
            <span className="text-muted-foreground">
              Aylık ({formatMoney(parsed.monthlyNet, currency)} + %{formatAg(parsed.vat)} KDV)
            </span>
            <span className="font-medium text-foreground">{formatMoney(parsed.monthlyGross, currency)}</span>
          </div>
          <div className="flex justify-between text-[11px] text-muted-foreground">
            <span>Yıllık (×12{parsed.calcDays ? ` · ${formatAg(parsed.calcDays * 12)} ag/yıl` : ""})</span>
            <span>{formatMoney(parsed.monthlyGross * 12, currency)}</span>
          </div>
        </div>
      )}

      {/* Bu ayki gerçekleşen kullanım */}
      {budget && <BudgetMeter usage={budget} dayHours={dayHours} color={color} />}

      {/* Proje bütçe dağılımı (yalnızca bütçe veya pay varsa) */}
      {(budgetDays > 0 || allocatedTotal > 0) && (
        <div className="space-y-1.5 border-t pt-2">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-medium text-muted-foreground">Proje dağılımı</span>
            <span
              className={cn(
                "tabular",
                budgetDays > 0 && remainingDays < 0 ? "font-medium text-destructive" : "text-muted-foreground",
              )}
            >
              {formatAg(allocatedTotal)}
              {budgetDays > 0 ? ` / ${formatAg(budgetDays)} ag` : " ag"}
              {budgetDays > 0 &&
                (remainingDays >= 0
                  ? ` · ${formatAg(remainingDays)} ag boşta`
                  : ` · ${formatAg(-remainingDays)} ag aşım`)}
            </span>
          </div>
          {allocatedProjects.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {allocatedProjects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onOpenProject(p.id)}
                  className="inline-flex items-center gap-1.5 rounded-md border bg-background px-2 py-0.5 text-[11px] hover:bg-accent"
                >
                  <i className="size-2 rounded-full" style={{ background: tagColor(p) }} />
                  <span className="max-w-32 truncate">{p.name}</span>
                  <span className="font-medium tabular">{formatAg(p.budgetDays ?? 0)} ag</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        {hasExisting && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 text-xs text-muted-foreground hover:text-destructive"
            disabled={saving}
            onClick={handleClear}
          >
            Temizle
          </Button>
        )}
        <Button type="button" size="sm" className="h-7 text-xs" disabled={saving || !dirty} onClick={handleSave}>
          {saving ? "Kaydediliyor…" : "Kaydet"}
        </Button>
      </div>
    </div>
  );
}
