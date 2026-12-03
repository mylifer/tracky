import { expect, test } from "./fixtures";

for (const name of ["Projeler", "Müşteriler"]) {
  test(`${name}: geçen ay ve özel aralık seçilir`, async ({ app, page }) => {
    await app.open(name);
    const reports = async () => (await app.calls("get_report")).length;

    let before = await reports();
    await page.getByRole("tab", { name: "Geçen ay" }).click();
    await expect(page.getByRole("tab", { name: "Geçen ay" })).toHaveAttribute("aria-selected", "true");
    // Geçen ay (Eylül) ve önceki ay (Ağustos).
    await expect.poll(reports).toBeGreaterThan(before);
    const calls = await app.calls("get_report");
    expect(calls.slice(-2).map((c) => (c.args as { start: string }).start)).toEqual(["2026-09-01", "2026-08-01"]);
    // Çizelgedeki saat de seçilen dönemden (bu ay değil).
    await expect
      .poll(async () => (await app.calls("timesheet_days")).map((c) => c.args as { start: string; days: number }))
      .toContainEqual(expect.objectContaining({ start: "2026-09-01", days: 30 }));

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
    await expect.poll(reports).toBeGreaterThan(before);
    const last = (await app.calls("get_report")).slice(-2).map((c) => c.args as { start: string; days: number });
    expect(last.map((a) => [a.start, a.days])).toEqual([
      ["2026-10-01", 6],
      ["2026-09-25", 6],
    ]);
    await page.screenshot({ path: `test-results/periods-${name}.png` });
  });
}
