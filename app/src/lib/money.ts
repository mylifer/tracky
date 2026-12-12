import type { ClientContract } from "../api";

/**
 * Para ve sözleşme hesapları: tüm sayfalar (Bütçeler, Ritim, ⌘K, Müşteri sözleşmesi)
 * aynı formülü kullanır; tutarsız aylık/toplam veya KDV hesabı üretilmez.
 */
export const WEEKS_PER_MONTH = 4.33;

const usd = new Intl.NumberFormat("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatUsd(value: number): string {
  if (value <= 0) return "$0,00";
  if (value < 0.01) return "< $0,01";
  return `$${usd.format(value)}`;
}

/** Para birimini Türkçe biçimde yazar (varsayılan tam sayı; isteğe bağlı ondalıklı). */
export function formatCurrency(amount: number, currency: string, maxFractionDigits = 0): string {
  const cur = currency || "TRY";
  try {
    return new Intl.NumberFormat("tr-TR", {
      style: "currency",
      currency: cur,
      maximumFractionDigits: maxFractionDigits,
    }).format(amount);
  } catch {
    return `${amount.toLocaleString("tr-TR", { maximumFractionDigits: maxFractionDigits })} ${cur}`;
  }
}

/** Sözleşmenin etkin adam-gün sayısı (`totalDays`, yoksa `weeklyDays × 4.33`). */
export function contractDays(c: ClientContract | undefined): number | null {
  if (!c) return null;
  if (c.totalDays != null && c.totalDays > 0) return c.totalDays;
  if (c.weeklyDays != null && c.weeklyDays > 0) return Math.round(c.weeklyDays * WEEKS_PER_MONTH * 10) / 10;
  return null;
}

/** Sözleşmenin KDV dahil brüt tutarı (aylık veya toplam dönemden bağımsız). */
export function contractGrossAmount(c: ClientContract | undefined): number {
  if (!c) return 0;
  const days = contractDays(c);
  const base = c.monthlyInvoice ?? (c.dailyRate && days ? c.dailyRate * days : 0);
  const extras = (c.extraItems ?? []).reduce((s, it) => s + (it.amount || 0), 0);
  return (base + extras) * (1 + (c.vatRate ?? 20) / 100);
}

/** Yalnızca aylık yenilenen sözleşmelerin KDV dahil brüt fatura tutarı (`period === "total"` için 0). */
export function contractMonthlyGross(c: ClientContract | undefined): number {
  if (!c || c.period === "total") return 0;
  return contractGrossAmount(c);
}

/** Sözleşmeden türetilen saatlik efor maliyeti (`dailyRate`, yoksa aylık faturadan; `period === "total"` için günlük ücret yoksa `null`). */
export function contractHourlyRate(c: ClientContract | undefined, dayHours: number): number | null {
  if (!c) return null;
  const dh = dayHours || 8;
  if (c.dailyRate && c.dailyRate > 0) return c.dailyRate / dh;
  if (c.period === "total") return null;
  const days = contractDays(c);
  if (c.monthlyInvoice && c.monthlyInvoice > 0 && days && days > 0) {
    return c.monthlyInvoice / days / dh;
  }
  return null;
}
