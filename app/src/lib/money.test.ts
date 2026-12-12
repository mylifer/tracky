import { describe, expect, it } from "vitest";
import type { ClientContract } from "../api";
import {
  contractDays,
  contractGrossAmount,
  contractHourlyRate,
  contractMonthlyGross,
  formatCurrency,
  formatUsd,
} from "./money";

describe("formatUsd", () => {
  it("Türkçe ondalıkla iki basamak yazar", () => {
    expect(formatUsd(0.022)).toBe("$0,02");
    expect(formatUsd(1234.5)).toBe("$1.234,50");
  });
  it("sentin altını ve sıfırı ayırır", () => {
    expect(formatUsd(0.004)).toBe("< $0,01");
    expect(formatUsd(0)).toBe("$0,00");
  });
});

describe("sözleşme ve para yardımcıları", () => {
  const monthly: ClientContract = {
    period: "monthly",
    totalDays: 10,
    weeklyDays: null,
    dailyRate: 1000,
    monthlyInvoice: null,
    vatRate: 20,
    currency: "TRY",
    extraItems: [{ label: "Sunucu", amount: 500 }],
  };

  it("aylık ve toplam sözleşmelerde brüt tutar ile saatlik ücreti doğru ayırır", () => {
    expect(contractDays(monthly)).toBe(10);
    expect(contractGrossAmount(monthly)).toBeCloseTo(12_600, 2);
    expect(contractMonthlyGross(monthly)).toBeCloseTo(12_600, 2);
    expect(contractHourlyRate(monthly, 8)).toBe(125);

    const totalOnly: ClientContract = { ...monthly, period: "total", dailyRate: null, monthlyInvoice: 50_000 };
    expect(contractGrossAmount(totalOnly)).toBeCloseTo(60_600, 2);
    expect(contractMonthlyGross(totalOnly)).toBe(0);
    expect(contractHourlyRate(totalOnly, 8)).toBeNull();
  });

  it("formatCurrency bilinmeyen para biriminde çökmez", () => {
    expect(formatCurrency(1500, "TRY")).toContain("1.500");
    expect(formatCurrency(1500, "INVALID_CUR")).toContain("INVALID_CUR");
  });
});
