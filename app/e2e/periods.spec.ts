import { expect, test } from "./fixtures";

for (const name of ["Projeler", "Müşteriler"]) {
  test(`${name}: geçen ay ve özel aralık seçilir`, async ({ app, page }) => {
    await app.open(name);
    const reports = async () => (await app.calls("get_report")).length;

    let before = await reports();
    await page.getByRole("tab", { name: "Geçen ay" }).click();
    await expect(page.getByRole("tab", { name: "Geçen ay" })).toHaveAttribute("aria-selected", "true");
    // Geçen ay (Eylül) ve önceki ay (Ağustos).
    await expect.poll(reports).toBeGreaterThanOrEqual(before + 2);
    const calls = await app.calls("get_report");
    expect(calls.slice(-2).map((c) => (c.args as { start: string }).start)).toEqual(["2026-09-01", "2026-08-01"]);
    // Ana sayı (çizelge saati) seçilen dönemden ve önceki dönemden okunur: Ağustos ve Eylül
    // tek toplu timesheet_rows isteği içinde (veya ayrı ayrı) kapsanır.
    const covers = (calls: { start: string; days: number }[], day: string) =>
      calls.some(({ start, days }) => {
        const s = new Date(`${start}T00:00:00Z`).getTime();
        const e = s + days * 86_400_000;
        const t = new Date(`${day}T00:00:00Z`).getTime();
        return t >= s && t < e;
      });
    await expect
      .poll(async () => {
        const tsCalls = (await app.calls("timesheet_rows")).map((c) => c.args as { start: string; days: number });
        return (
          covers(tsCalls, "2026-08-01") &&
          covers(tsCalls, "2026-08-31") &&
          covers(tsCalls, "2026-09-01") &&
          covers(tsCalls, "2026-09-30")
        );
      })
      .toBe(true);

    before = await reports();
    await page.getByRole("button", { name: "Özel" }).click();
    const cal = page.getByRole("dialog");
    await expect(cal.getByRole("button", { name: /^8 Ekim 2026/ })).toBeDisabled();
    await cal.getByRole("button", { name: /^6 Ekim 2026/ }).click();
    await expect(cal.getByRole("status")).toContainText("bitiş gününü seç");
    await cal.getByRole("button", { name: /^1 Ekim 2026/ }).click();
    await expect(cal).toHaveCount(0);
    await expect(page.getByRole("button", { name: "1 Eki – 6 Eki" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("tablist", { name: "Dönem" }).getByRole("tab", { selected: true })).toHaveCount(0);
    await expect.poll(reports).toBeGreaterThanOrEqual(before + 2);
    const last = (await app.calls("get_report")).slice(-2).map((c) => c.args as { start: string; days: number });
    expect(last.map((a) => [a.start, a.days])).toEqual([
      ["2026-10-01", 6],
      ["2026-09-25", 6],
    ]);
    await page.screenshot({ path: `test-results/periods-${name}.png` });
  });
}

test("Ana sayı zaman çizelgesine yazılan saat, takip edilen süre küçük", async ({ app, page }) => {
  await app.open("Müşteriler");
  await page.getByRole("tab", { name: "Bu ay" }).click();
  const main = page.getByText("Çizelgede · bu ay").locator("..");
  await expect(main).toContainText("3 sa");
  await expect(page.getByText("Takip edilen · bu ay")).toBeVisible();
  await page.screenshot({ path: "test-results/main-clients.png" });

  await app.open("Projeler");
  await expect(page.getByText(/^Takip edilen \d/).first()).toBeVisible();
  await page.screenshot({ path: "test-results/main-projects.png" });

  await app.open("Gün");
  await expect(page.getByText("Çizelgede", { exact: true })).toBeVisible();
  await expect(page.getByText(/^Takip edilen /).first()).toBeVisible();
  await page.screenshot({ path: "test-results/main-day.png" });
});
