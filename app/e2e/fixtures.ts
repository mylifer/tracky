import { expect, test as base, type Page } from "@playwright/test";
import type { Call } from "./backend";
import { NOW } from "./backend";

/** Sahte arka uçla açılmış uygulama: çağrılar okunur, olaylar gönderilir. */
export class App {
  constructor(readonly page: Page) {}

  /** Arka uca giden bu adlı çağrılar. */
  async calls(cmd: string): Promise<Call[]> {
    return this.page.evaluate((c) => window.__kum.calls.filter((x) => x.cmd === c), cmd);
  }

  /** Arka uçtan gelmiş gibi bir olay (ör. eşitleme bitti). */
  async emit(event: string, payload: unknown) {
    await this.page.evaluate(
      ([event, payload]) => window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event, payload }),
      [event, payload] as const,
    );
  }

  /** Kenar çubuğundaki sayfa düğmesi (rozetliyse adı "Gözden geçir 30dk" diye sürer). */
  nav(name: string) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return this.page.getByRole("navigation").getByRole("button", { name: new RegExp(`^${escaped}( |,|$)`) });
  }

  /** Kenar çubuğundan (ya da Analiz hub'ının sekmelerinden) sayfaya git. */
  async open(name: string) {
    const analysisTabs = new Set(["Eğilimler", "Müşteriler", "Projeler", "Bütçeler"]);
    if (name === "Müşteri raporu" || analysisTabs.has(name)) {
      await this.nav("Analiz").click();
      await expect(this.nav("Analiz")).toHaveAttribute("aria-current", "page");
      const topTab = name === "Müşteri raporu" ? "Müşteriler" : name;
      const escaped = topTab.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const tab = this.page.getByRole("tab", { name: new RegExp(`^${escaped}( |$)`) });
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      if (name === "Müşteri raporu") {
        const sub = this.page.getByRole("tab", { name: "Aylık rapor" });
        await sub.click();
        await expect(sub).toHaveAttribute("aria-selected", "true");
      }
      return;
    }
    await this.nav(name).click();
    await expect(this.nav(name)).toHaveAttribute("aria-current", "page");
  }
}

declare global {
  interface Window {
    __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> };
  }
}

/**
 * Her test: saat sabit (`NOW`), sayfa hatası yok, çizim hatası ("Bu bölüm açılamadı") yok ve
 * sahte arka uçta tanımlı olmayan komut çağrılmadı.
 */
export const test = base.extend<{ app: App }>({
  app: async ({ page }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.clock.setFixedTime(new Date(NOW));
    // Gün planı 1 Kasım 2026'dan itibaren; testlerin "şimdi"si Ekim'de.
    await page.addInitScript(() => localStorage.setItem("kum.planSince", "2026-10-01"));
    await page.goto("/e2e/harness.html");
    await expect(page.getByRole("navigation")).toBeVisible();
    await use(new App(page));
    const unmocked = await page.evaluate(() => [...new Set(window.__kum.unmocked)]);
    expect(unmocked, "sahte arka uçta tanımlı olmayan komutlar").toEqual([]);
    expect(errors, "sayfa hataları").toEqual([]);
    await expect(page.getByText("Bu bölüm açılamadı")).toHaveCount(0);
  },
});

export { expect };
