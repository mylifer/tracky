import { useEffect, useMemo, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { BudgetPeriod, BudgetUsage, Client, ClientContract, ContractExtraItem, Tag } from "../api";
import { tagColor } from "../lib/tags";
import { cn } from "../lib/utils";
import { BudgetMeter, budgetPeriodLabel } from "./Budget";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const CURRENCIES = [
  { code: "TRY", symbol: "₺", label: "TRY (₺)" },
  { code: "USD", symbol: "$", label: "USD ($)" },
  { code: "EUR", symbol: "€", label: "EUR (€)" },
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
  const defaultPeriod: BudgetPeriod = contract?.period ?? (contract ? "total" : "monthly");
  const initialTotal = contract?.totalDays ?? client.budgetDays ?? null;

  const [period, setPeriod] = useState<BudgetPeriod>(defaultPeriod);
  const [totalDays, setTotalDays] = useState(numStr(initialTotal));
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

  // Müşteri veya başka cihazdan gelen sözleşme değiştiğinde formu eşitle.
  useEffect(() => {
    const p: BudgetPeriod = contract?.period ?? (contract ? "total" : "monthly");
    const t = contract?.totalDays ?? client.budgetDays ?? null;
    setPeriod(p);
    setTotalDays(numStr(t));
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

  /** Aylık adam-gün hesabı: aylık modda girilen bütçe (yoksa haftalık × 4,33), toplam modda haftalık × 4,33. */
  function monthlyDaysFor(p: BudgetPeriod, totalStr: string, weeklyStr: string): number | null {
    const w = parseNum(weeklyStr);
    const t = parseNum(totalStr);
    if (p === "monthly") {
      if (t != null && t > 0) return t;
      if (w != null && w > 0) return round1(w * WEEKS_PER_MONTH);
      return null;
    }
    if (w != null && w > 0) return round1(w * WEEKS_PER_MONTH);
    return null;
  }

  /** Gün sayısı değiştiğinde günlük ücret ↔ aylık fatura alanını çift yönlü güncelle. */
  function syncPriceForDays(days: number | null, source: PriceSource, curDaily: string, curMonthly: string) {
    if (!days || days <= 0) return;
    if (source === "monthly") {
      const m = parseNum(curMonthly);
      if (m != null && m > 0) setDailyRate(numStr(round2(m / days)));
    } else if (source === "daily") {
      const d = parseNum(curDaily);
      if (d != null && d > 0) setMonthlyInvoice(numStr(round2(d * days)));
    }
  }

  function handlePeriodChange(next: BudgetPeriod) {
    setPeriod(next);
    const w = parseNum(weeklyDays);
    let nextTotal = totalDays;
    if (next === "monthly" && w != null && w > 0 && !totalDays.trim()) {
      nextTotal = numStr(round1(w * WEEKS_PER_MONTH));
      setTotalDays(nextTotal);
    }
    const mDays = monthlyDaysFor(next, nextTotal, weeklyDays);
    syncPriceForDays(mDays, priceSource, dailyRate, monthlyInvoice);
  }

  function handleWeeklyDaysChange(val: string) {
    setWeeklyDays(val);
    const w = parseNum(val);
    if (w != null && w > 0) {
      const autoMonthlyDays = round1(w * WEEKS_PER_MONTH);
      let nextTotal = totalDays;
      if (period === "monthly") {
        nextTotal = numStr(autoMonthlyDays);
        setTotalDays(nextTotal);
      }
      const effectiveMonthlyDays = period === "monthly" ? autoMonthlyDays : autoMonthlyDays;
      syncPriceForDays(effectiveMonthlyDays, priceSource, dailyRate, monthlyInvoice);
    }
  }

  function handleTotalDaysChange(val: string) {
    setTotalDays(val);
    const t = parseNum(val);
    if (period === "monthly" && t != null && t > 0) {
      if (!weeklyDays.trim()) {
        setWeeklyDays(numStr(round1(t / WEEKS_PER_MONTH)));
      }
      syncPriceForDays(t, priceSource, dailyRate, monthlyInvoice);
    }
  }

  function handleDailyRateChange(val: string) {
    setDailyRate(val);
    setPriceSource("daily");
    const r = parseNum(val);
    const mDays = monthlyDaysFor(period, totalDays, weeklyDays);
    if (r != null && r > 0 && mDays != null && mDays > 0) {
      setMonthlyInvoice(numStr(round2(r * mDays)));
    } else if (!val.trim()) {
      setMonthlyInvoice("");
    }
  }

  function handleMonthlyInvoiceChange(val: string) {
    setMonthlyInvoice(val);
    setPriceSource("monthly");
    const m = parseNum(val);
    const mDays = monthlyDaysFor(period, totalDays, weeklyDays);
    if (m != null && m > 0 && mDays != null && mDays > 0) {
      setDailyRate(numStr(round2(m / mDays)));
    } else if (!val.trim()) {
      setDailyRate("");
    }
  }

  const parsed = useMemo(() => {
    const total = parseNum(totalDays);
    const weekly = parseNum(weeklyDays);
    const rate = parseNum(dailyRate);
    const monthly = parseNum(monthlyInvoice);
    const vat = parseNum(vatRate) ?? 20;
    const extraItems: ContractExtraItem[] = items
      .map((it) => ({ label: it.label.trim(), amount: parseNum(it.amount) ?? 0 }))
      .filter((it) => it.label.length > 0 || it.amount > 0);
    const extraSum = extraItems.reduce((s, it) => s + it.amount, 0);
    const effectiveMonthlyDays =
      period === "monthly"
        ? (total ?? (weekly ? round1(weekly * WEEKS_PER_MONTH) : null))
        : weekly
          ? round1(weekly * WEEKS_PER_MONTH)
          : null;
    const baseMonthly =
      monthly ?? (rate != null && effectiveMonthlyDays != null ? round2(rate * effectiveMonthlyDays) : 0);
    const monthlySubtotal = baseMonthly + extraSum;
    const monthlyVat = monthlySubtotal * (vat / 100);
    const monthlyGross = monthlySubtotal + monthlyVat;
    const contractNet = period === "total" && total && rate ? total * rate : null;
    const contractGross = contractNet != null ? contractNet * (1 + vat / 100) : null;
    const estimatedWeeks = period === "total" && total && weekly && weekly > 0 ? total / weekly : null;
    return {
      total,
      weekly,
      rate,
      monthly,
      vat,
      extraItems,
      extraSum,
      effectiveMonthlyDays,
      baseMonthly,
      monthlySubtotal,
      monthlyVat,
      monthlyGross,
      contractNet,
      contractGross,
      estimatedWeeks,
    };
  }, [period, totalDays, weeklyDays, dailyRate, monthlyInvoice, vatRate, items]);

  const dirty = useMemo(() => {
    const prevPeriod: BudgetPeriod = contract?.period ?? (contract ? "total" : "monthly");
    const prevTotal = contract?.totalDays ?? client.budgetDays ?? null;
    const prevItems = contract?.extraItems ?? [];
    const itemsChanged =
      prevItems.length !== parsed.extraItems.length ||
      prevItems.some((p, i) => p.label !== parsed.extraItems[i]?.label || p.amount !== parsed.extraItems[i]?.amount);
    return (
      period !== prevPeriod ||
      (parsed.total ?? null) !== (prevTotal ?? null) ||
      (parsed.weekly ?? null) !== (contract?.weeklyDays ?? null) ||
      (parsed.rate ?? null) !== (contract?.dailyRate ?? null) ||
      (parsed.monthly ?? null) !== (contract?.monthlyInvoice ?? null) ||
      parsed.vat !== (contract?.vatRate ?? 20) ||
      currency !== (contract?.currency || "TRY") ||
      itemsChanged
    );
  }, [contract, client.budgetDays, period, parsed, currency]);

  const allocatedProjects = useMemo(() => projects.filter((p) => (p.budgetDays ?? 0) > 0), [projects]);
  const allocatedTotal = useMemo(
    () => allocatedProjects.reduce((s, p) => s + (p.budgetDays ?? 0), 0),
    [allocatedProjects],
  );
  const effectiveTotalDays = parsed.total ?? 0;
  const remainingDays = effectiveTotalDays - allocatedTotal;

  async function handleSave() {
    setSaving(true);
    try {
      const hasAny =
        parsed.total != null ||
        parsed.weekly != null ||
        parsed.rate != null ||
        parsed.monthly != null ||
        parsed.extraItems.length > 0;
      const next: ClientContract | null = hasAny
        ? {
            period,
            totalDays: parsed.total,
            weeklyDays: parsed.weekly,
            dailyRate: parsed.rate,
            monthlyInvoice: parsed.monthly,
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

  const hasFinancialSummary = parsed.monthlySubtotal > 0 || parsed.contractNet != null || parsed.estimatedWeeks != null;
  const hasExisting = !!contract || (client.budgetDays ?? 0) > 0;
  const currentMonthLabel = budgetPeriodLabel("monthly");

  return (
    <div className="space-y-3 rounded-lg border bg-muted/20 p-3.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="text-xs font-medium text-foreground">Detaylı sözleşme bütçesi & fatura</div>
          <div className="text-[11px] text-muted-foreground">
            Haftalık gün, aylık fatura veya günlük ücretten ikisini gir — diğeri otomatik hesaplanır.
          </div>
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

      {/* Bütçe dönemi seçici: Aylık vs Toplam sözleşme */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] font-medium text-muted-foreground">Bütçe dönemi:</span>
        <div className="inline-flex rounded-md border bg-background p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => handlePeriodChange("monthly")}
            className={cn(
              "rounded-sm px-2.5 py-1 font-medium transition-colors",
              period === "monthly"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Aylık ({currentMonthLabel})
          </button>
          <button
            type="button"
            onClick={() => handlePeriodChange("total")}
            className={cn(
              "rounded-sm px-2.5 py-1 font-medium transition-colors",
              period === "total" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            Toplam sözleşme (tüm zamanlar)
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-muted-foreground">Haftalık çalışma günü</span>
          <Input
            inputMode="decimal"
            className="h-8 text-right text-xs tabular"
            placeholder="ör. 3 veya 5"
            value={weeklyDays}
            onChange={(e) => handleWeeklyDaysChange(e.target.value)}
          />
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-muted-foreground">
            {period === "monthly" ? "Aylık bütçe (adam-gün)" : "Toplam bütçe (adam-gün)"}
          </span>
          <Input
            inputMode="decimal"
            className="h-8 text-right text-xs tabular"
            placeholder={period === "monthly" ? "haftalık × 4,33" : "ör. 60"}
            value={totalDays}
            onChange={(e) => handleTotalDaysChange(e.target.value)}
          />
        </label>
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
            placeholder="aylık ÷ gün"
            value={dailyRate}
            onChange={(e) => handleDailyRateChange(e.target.value)}
          />
        </label>
        <label className="col-span-2 space-y-1 sm:col-span-2">
          <span className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
            <span>Aylık toplam fatura (KDV hariç)</span>
            {priceSource === "daily" && monthlyInvoice && (
              <span className="text-[10px] font-normal text-primary">oto</span>
            )}
          </span>
          <Input
            inputMode="decimal"
            className="h-8 text-right text-xs tabular"
            placeholder="günlük × aylık gün"
            value={monthlyInvoice}
            onChange={(e) => handleMonthlyInvoiceChange(e.target.value)}
          />
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-muted-foreground">KDV oranı (%)</span>
          <Input
            inputMode="decimal"
            className="h-8 text-right text-xs tabular"
            placeholder="20"
            value={vatRate}
            onChange={(e) => setVatRate(e.target.value)}
          />
        </label>
      </div>

      {/* Ek fatura kalemleri */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium text-muted-foreground">Ek fatura kalemleri (KDV hariç)</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={() =>
              setItems((prev) => [...prev, { id: (prev[prev.length - 1]?.id ?? 0) + 1, label: "", amount: "" }])
            }
          >
            <Plus className="size-3" /> Kalem ekle
          </Button>
        </div>
        {items.length > 0 && (
          <div className="space-y-1.5">
            {items.map((it) => (
              <div key={it.id} className="flex items-center gap-1.5">
                <Input
                  className="h-7 flex-1 text-xs"
                  placeholder="Kalem adı (ör. Danışmanlık, lisans)"
                  value={it.label}
                  onChange={(e) =>
                    setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, label: e.target.value } : x)))
                  }
                />
                <Input
                  inputMode="decimal"
                  className="h-7 w-28 text-right text-xs tabular"
                  placeholder="Tutar"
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
          </div>
        )}
      </div>

      {/* Canlı finansal özet */}
      {hasFinancialSummary && (
        <div className="space-y-1 rounded-md border bg-background/80 px-3 py-2 text-xs tabular">
          {parsed.monthlySubtotal > 0 && (
            <>
              <div className="flex justify-between text-muted-foreground">
                <span>
                  Aylık ara toplam (KDV hariç
                  {parsed.effectiveMonthlyDays != null ? ` · ${formatAg(parsed.effectiveMonthlyDays)} ag/ay` : ""})
                </span>
                <span>{formatMoney(parsed.monthlySubtotal, currency)}</span>
              </div>
              <div className="flex justify-between text-muted-foreground">
                <span>KDV (%{formatAg(parsed.vat)})</span>
                <span>{formatMoney(parsed.monthlyVat, currency)}</span>
              </div>
              <div className="flex justify-between border-t pt-1 font-medium text-foreground">
                <span>KDV dahil aylık fatura</span>
                <span>{formatMoney(parsed.monthlyGross, currency)}</span>
              </div>
            </>
          )}
          {parsed.contractNet != null && parsed.contractGross != null && (
            <div className="flex justify-between pt-0.5 text-[11px] text-muted-foreground">
              <span>Toplam sözleşme ({formatAg(parsed.total ?? 0)} ag)</span>
              <span>
                {formatMoney(parsed.contractNet, currency)} + KDV ={" "}
                <strong className="font-medium text-foreground">{formatMoney(parsed.contractGross, currency)}</strong>
              </span>
            </div>
          )}
          {parsed.estimatedWeeks != null && (
            <div className="flex justify-between text-[11px] text-muted-foreground">
              <span>Tahmini sözleşme süresi ({formatAg(parsed.weekly ?? 0)} gün/hafta)</span>
              <span>
                ~{formatAg(parsed.estimatedWeeks)} hafta (~{formatAg(parsed.estimatedWeeks / WEEKS_PER_MONTH)} ay)
              </span>
            </div>
          )}
        </div>
      )}

      {/* Gerçekleşen bütçe kullanımı */}
      {budget && (
        <div className="space-y-1">
          <BudgetMeter usage={budget} dayHours={dayHours} color={color} />
          <div className="text-[11px] text-muted-foreground">
            {budget.period === "monthly"
              ? `${budgetPeriodLabel("monthly")} içindeki gerçekleşen süre (her ayın 1'inde sıfırlanır).`
              : "Tüm zamanlardaki toplam gerçekleşen süre. Yalnızca bu ayı ölçmek için yukarıdan Aylık seçip kaydet."}
          </div>
        </div>
      )}

      {/* Proje dağıtım özeti */}
      {(effectiveTotalDays > 0 || allocatedTotal > 0) && (
        <div className="space-y-1.5 border-t pt-2.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-medium text-muted-foreground">
              Proje bütçe dağılımı ({period === "monthly" ? "aylık" : "toplam"})
            </span>
            <span
              className={cn(
                "tabular",
                effectiveTotalDays > 0 && remainingDays < 0 ? "font-medium text-destructive" : "text-muted-foreground",
              )}
            >
              {formatAg(allocatedTotal)}
              {effectiveTotalDays > 0 ? ` / ${formatAg(effectiveTotalDays)} ag ayrıldı` : " ag ayrıldı"}
              {effectiveTotalDays > 0 &&
                (remainingDays >= 0
                  ? ` · ${formatAg(remainingDays)} ag boşta`
                  : ` · ${formatAg(-remainingDays)} ag aşım!`)}
            </span>
          </div>
          {effectiveTotalDays > 0 && (
            <div className="flex h-2 w-full overflow-hidden rounded-full bg-muted">
              {allocatedProjects.map((p) => {
                const pct = Math.min(100, ((p.budgetDays ?? 0) / Math.max(effectiveTotalDays, allocatedTotal)) * 100);
                return (
                  <div
                    key={p.id}
                    style={{ width: `${pct}%`, background: tagColor(p) }}
                    title={`${p.name}: ${formatAg(p.budgetDays ?? 0)} ag`}
                  />
                );
              })}
            </div>
          )}
          {allocatedProjects.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {allocatedProjects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onOpenProject(p.id)}
                  className="inline-flex items-center gap-1.5 rounded-md border bg-background px-2 py-0.5 text-[11px] hover:bg-accent"
                  title="Proje bütçe payını düzenle"
                >
                  <i className="size-2 rounded-full" style={{ background: tagColor(p) }} />
                  <span className="max-w-32 truncate">{p.name}</span>
                  <span className="font-medium tabular">{formatAg(p.budgetDays ?? 0)} ag</span>
                </button>
              ))}
            </div>
          ) : (
            <p className="text-[11px] text-muted-foreground">
              Henüz hiçbir projeye pay ayrılmadı; yukarıdan bir projeye tıklayıp Kurallar ve ayarlar sekmesinden pay
              ayırabilirsin.
            </p>
          )}
        </div>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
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
          {saving ? "Kaydediliyor…" : "Bütçeyi kaydet"}
        </Button>
      </div>
    </div>
  );
}
