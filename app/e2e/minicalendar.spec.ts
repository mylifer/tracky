import { expect, test } from "./fixtures";

test("Gün: yan takvimden bir güne tıklayınca o gün açılır", async ({ app, page }) => {
  await app.open("Gün");
  const cal = page.getByRole("grid", { name: /2026/ });
  await expect(cal).toBeVisible();
  await cal.getByRole("button", { name: /^5 Ekim 2026/ }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("5 Ekim");
  await page.screenshot({ path: "test-results/minicalendar-day.png" });
});

test("Zaman çizelgesi: yan takvimden hafta seçilir, gelecek seçilemez", async ({ app, page }) => {
  // Yan panel (ve takvim) iki sütunlu düzende görünür; WebKit'in kaydırma çubuğu 1280 pikselde
  // sayfayı bu eşiğin altına düşürür.
  await page.setViewportSize({ width: 1440, height: 900 });
  await app.open("Zaman çizelgesi");
  const cal = page.getByRole("grid", { name: /2026/ });
  await expect(cal).toBeVisible();
  await expect(cal.getByRole("button", { name: /^8 Ekim 2026/ })).toBeDisabled();
  await cal.getByRole("button", { name: /^1 Ekim 2026/ }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("28 Eyl");
  await expect(cal.getByRole("gridcell", { selected: true })).toHaveCount(7);
});
