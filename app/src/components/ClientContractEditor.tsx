import { useEffect, useMemo, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { BudgetUsage, Client, ClientContract, ContractExtraItem, Tag } from "../api";
import { tagColor } from "../lib/tags";
import { cn } from "../lib/utils";
import { BudgetMeter } from "./Budget";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const CURRENCIES = [
  { code: "TRY", symbol: "₺", label: "TRY (₺)" },
  { code: "USD", symbol: "$", label: "USD ($)" },
  { code: "EUR", symbol: "€", label: "EUR (€)" },
] as const;

const WEEKS_PER_MONTH = 4.33;

type DraftItem = { id: number; label: string; amount: string };

function numStr(v: number | null | undefined): string {
  return v != null && Number.isFinite(v) ? String(v).replace(".", ",") : "";
}

function parseNum(s: string): number | null {
  const t = s.trim();
  if (!t) return null;
  const n = Number(t.replace(/\./g, "").replace(",", "."));
  // Eğer kullanıcı nokta ile ondalık yazdıysa (ör. "2.5") ikinci deneme:
  const direct = Number(t.replace(",", "."));
  if (Number.isFinite(direct) && direct >= 0) return direct;
  if (Number.isFinite(n) && n >= 0) return n;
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
  return (Math.round(v * 10) / 10).toLocaleString("tr-TR", { maximumFractionDigits: 1 });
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
  const [totalDays, setTotalDays] = useState(numStr(initialTotal));
  const [weeklyDays, setWeeklyDays] = useState(numStr(contract?.weeklyDays));
  const [dailyRate, setDailyRate] = useState(numStr(contract?.dailyRate));
  const [monthlyInvoice, setMonthlyInvoice] = useState(numStr(contract?.monthlyInvoice));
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
    const t = contract?.totalDays ?? client.budgetDays ?? null;
    setTotalDays(numStr(t));
    setWeeklyDays(numStr(contract?.weeklyDays));
    setDailyRate(numStr(contract?.dailyRate));
    setMonthlyInvoice(numStr(contract?.monthlyInvoice));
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
    const autoMonthly = rate && weekly ? rate * weekly * WEEKS_PER_MONTH : null;
    const baseMonthly = monthly ?? autoMonthly ?? 0;
    const monthlySubtotal = baseMonthly + extraSum;
    const monthlyVat = monthlySubtotal * (vat / 100);
    const monthlyGross = monthlySubtotal + monthlyVat;
    const contractNet = total && rate ? total * rate : null;
    const contractGross = contractNet != null ? contractNet * (1 + vat / 100) : null;
    const estimatedWeeks = total && weekly && weekly > 0 ? total / weekly : null;
    return {
      total,
      weekly,
      rate,
      monthly,
      vat,
      extraItems,
      extraSum,
      autoMonthly,
      baseMonthly,
      monthlySubtotal,
      monthlyVat,
      monthlyGross,
      contractNet,
      contractGross,
      estimatedWeeks,
    };
  }, [totalDays, weeklyDays, dailyRate, monthlyInvoice, vatRate, items]);

  const dirty = useMemo(() => {
    const prevTotal = contract?.totalDays ?? client.budgetDays ?? null;
    const prevItems = contract?.extraItems ?? [];
    const itemsChanged =
      prevItems.length !== parsed.extraItems.length ||
      prevItems.some((p, i) => p.label !== parsed.extraItems[i]?.label || p.amount !== parsed.extraItems[i]?.amount);
    return (
      (parsed.total ?? null) !== (prevTotal ?? null) ||
      (parsed.weekly ?? null) !== (contract?.weeklyDays ?? null) ||
      (parsed.rate ?? null) !== (contract?.dailyRate ?? null) ||
      (parsed.monthly ?? null) !== (contract?.monthlyInvoice ?? null) ||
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

  return (
    <div className="space-y-3 rounded-lg border bg-muted/20 p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-xs font-medium text-foreground">Detaylı sözleşme bütçesi & fatura</div>
          <div className="text-[11px] text-muted-foreground">
            Müşteri bazlı bütçe, haftalık çalışma günü, aylık fatura ve KDV kalemleri. Proje detayında bu bütçeden pay
            ayırabilirsin.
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

      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-muted-foreground">Toplam bütçe (adam-gün)</span>
          <Input
            inputMode="decimal"
            className="h-8 text-right text-xs tabular"
            placeholder="ör. 60"
            value={totalDays}
            onChange={(e) => setTotalDays(e.target.value)}
          />
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-muted-foreground">Haftalık çalışma günü</span>
          <Input
            inputMode="decimal"
            className="h-8 text-right text-xs tabular"
            placeholder="ör. 5"
            value={weeklyDays}
            onChange={(e) => setWeeklyDays(e.target.value)}
          />
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] font-medium text-muted-foreground">Günlük birim ücret (KDV hariç)</span>
          <Input
            inputMode="decimal"
            className="h-8 text-right text-xs tabular"
            placeholder="ör. 12000"
            value={dailyRate}
            onChange={(e) => setDailyRate(e.target.value)}
          />
        </label>
        <label className="col-span-2 space-y-1 sm:col-span-2">
          <span className="block text-[11px] font-medium text-muted-foreground">
            Aylık toplam fatura (KDV hariç)
            {parsed.autoMonthly != null && !monthlyInvoice.trim() && (
              <span className="ml-1 font-normal text-muted-foreground/80">
                · oto: {formatMoney(parsed.autoMonthly, currency)}
              </span>
            )}
          </span>
          <Input
            inputMode="decimal"
            className="h-8 text-right text-xs tabular"
            placeholder={
              parsed.autoMonthly != null
                ? `Otomatik: ${Math.round(parsed.autoMonthly).toLocaleString("tr-TR")}`
                : "Boşsa günlük × haftalık × 4,33"
            }
            value={monthlyInvoice}
            onChange={(e) => setMonthlyInvoice(e.target.value)}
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
                <span>Aylık ara toplam (KDV hariç)</span>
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
      {budget && <BudgetMeter usage={budget} dayHours={dayHours} color={color} />}

      {/* Proje dağıtım özeti */}
      {(effectiveTotalDays > 0 || allocatedTotal > 0) && (
        <div className="space-y-1.5 border-t pt-2.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-medium text-muted-foreground">Proje bütçe dağılımı</span>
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
