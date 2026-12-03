import { expect, test } from "./fixtures";

test("Değişim grafiği haftalık, aylık ve yıllık", async ({ app, page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await app.open("Projeler");
  const card = page.getByRole("region", { name: "Değişim · tüm projeler" });
  await expect(card).toBeVisible();

  await card.getByRole("tab", { name: "Aylık" }).click();
  // Son 12 ay ay ay okunur: Kasım 2025 – Ekim 2026.
  await expect
    .poll(async () => (await app.calls("timesheet_rows")).map((c) => (c.args as { start: string }).start))
    .toEqual(expect.arrayContaining(["2025-11-01", "2026-10-01"]));
  await expect(card.getByText("Bu ay")).toBeVisible();
  await expect(card.getByRole("img")).toBeVisible();
  await page.screenshot({ path: "test-results/trend-month.png" });

  await card.getByRole("tab", { name: "Yıllık" }).click();
  await expect(card.getByText("Bu yıl")).toBeVisible();
  await expect(card.getByText("2024")).toBeVisible();

  // Seçim hatırlanır: müşterilerde de yıllık açılır.
  await app.open("Müşteriler");
  const clients = page.getByRole("region", { name: "Değişim · müşteriler" });
  await expect(clients.getByRole("tab", { name: "Yıllık" })).toHaveAttribute("aria-selected", "true");
  await page.screenshot({ path: "test-results/trend-clients.png" });
});
