import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC_ROOT = join(process.cwd(), "src");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out.sort();
}

const SOURCE_FILES = walk(SRC_ROOT);

/**
 * Tekrarlayan hata sınıflarını derleme/test anında otomatik yakalayan mimari koruma testleri:
 * - Plan/öneri geri alma tutarlılığı (`notifyUndone`)
 * - UTC / DST tarih kayması (`new Date("YYYY-MM-DD")`, `Math.floor(... / 86_400_000)`)
 * - Modül düzeyi bayat önbellekler (`CHANGED` dinleyicisi)
 */
describe("kod tabanı değişmezleri (invariants)", () => {
  it("doğrudan api.undo() çağıran her dosya notifyUndone() da çağırır", () => {
    const violations: string[] = [];
    for (const file of SOURCE_FILES) {
      const rel = relative(SRC_ROOT, file);
      const text = readFileSync(file, "utf8");
      if (/\bapi\.undo\(/.test(text) && !/\bnotifyUndone\(/.test(text)) {
        violations.push(rel);
      }
    }
    expect(violations).toEqual([]);
  });

  it("tarih-only ISO dizgesi new Date('YYYY-MM-DD') ile UTC'ye kaydırılmaz (parseIsoDate kullanılır)", () => {
    const violations: string[] = [];
    const re = /new Date\(\s*["']20\d{2}-\d{2}-\d{2}["']\s*\)/g;
    for (const file of SOURCE_FILES) {
      const rel = relative(SRC_ROOT, file);
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (re.test(line)) violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
        re.lastIndex = 0;
      });
    }
    expect(violations).toEqual([]);
  });

  it("gün farkı hesabında yaz saati geçişini bozan ham / 86_400_000 bölmesi kullanılmaz (daysBetween kullanılır)", () => {
    const violations: string[] = [];
    const re = /Math\.(?:floor|round)\([^)]*\/\s*86_400_000\)/;
    for (const file of SOURCE_FILES) {
      const rel = relative(SRC_ROOT, file);
      if (rel === "lib/dates.ts") continue;
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (re.test(line)) violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
      });
    }
    expect(violations).toEqual([]);
  });

  it("modül düzeyi önbellek tutan her dosya CHANGED olayıyla kendini geçersiz kılar", () => {
    const violations: string[] = [];
    // Yalnızca veri/rapor önbellekleri (ikon önbellekleri veri düzenlemesiyle değişmez).
    const cacheDecl = /^const\s+(?:\w*Cache|cache)\s*=\s*new Map/m;
    for (const file of SOURCE_FILES) {
      const rel = relative(SRC_ROOT, file);
      if (rel.endsWith("AppIcon.tsx") || rel.endsWith("DeviceIcon.tsx")) continue;
      const text = readFileSync(file, "utf8");
      if (cacheDecl.test(text) && !text.includes("window.addEventListener(CHANGED")) {
        violations.push(rel);
      }
    }
    expect(violations).toEqual([]);
  });

  it("sözleşme fatura ve para biçimleme formülleri yalnızca lib/money.ts içinde tanımlanır", () => {
    const violations: string[] = [];
    const re = /\b(?:function\s+(?:fmtMoney|monthlyGrossOf|hourlyRateOf)|const\s+WEEKS_PER_MONTH)\b/;
    for (const file of SOURCE_FILES) {
      const rel = relative(SRC_ROOT, file);
      if (rel === "lib/money.ts") continue;
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (re.test(line)) violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
      });
    }
    expect(violations).toEqual([]);
  });

  it("toplantı süresi hesabında tüm-gün sınırı (8 * 3600) yalnızca lib/attendance.ts içinde tanımlanır", () => {
    const violations: string[] = [];
    const re = /\b8\s*\*\s*3600(?:_000)?\b/;
    for (const file of SOURCE_FILES) {
      const rel = relative(SRC_ROOT, file);
      if (rel === "lib/attendance.ts") continue;
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (re.test(line)) violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
      });
    }
    expect(violations).toEqual([]);
  });
});
