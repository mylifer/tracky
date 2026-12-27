import type { PlanBlock } from "../src/api";
import { at, PORTAL, SHEET, TULPARA } from "./backend";
import { type Page } from "@playwright/test";
import { type App, expect, test } from "./fixtures";

/**
 * Gün görünümünü eski Oturumlar görünümünde (verilen eşikle) açar: gün planı yalnızca planın
 * başladığı günden sonra (docs/gun-plani.md kural 10), test günü bunun öncesine alınır.
 */
async function oldView(app: App, page: Page, step: string) {
  await page.addInitScript(() => localStorage.setItem("kum.planSince", "2026-11-01"));
  await page.reload();
  await app.open("Gün");
  await page.getByRole("button", { name: /^Taslak eşiği/ }).click();
  await page.getByRole("button", { name: step }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

/** Sayfa açılmadan sahte arka uca veri yazar (`e2e.meetings`, `e2e.planExamples`) ve yeniler. */
async function seed(page: Page, key: string, value: unknown) {
  await page.addInitScript(([k, v]) => localStorage.setItem(k, v), [key, JSON.stringify(value)] as const);
  await page.reload();
}

test("Gözden geçir: seçili boşluk önerilen projeye tek tuşla boyanır", async ({ app, page }) => {
  await app.open("Gözden geçir");
  // Müfettiş listesinde boşluktaki uygulama görünür (11:00–11:30 Safari · Hacker News).
  await expect(page.getByRole("listitem").filter({ hasText: "Hacker News" })).toBeVisible();
  // 1: ilk seçenek, öncesinde çalışılan proje (Portal); plan gününde hem PlanBlock hem assign kaydedilir.
  await page.keyboard.press("1");
  await expect.poll(async () => (await app.calls("save_plan")).length).toBe(1);
  const [call] = await app.calls("save_plan");
  expect(call.args.assign).toEqual([expect.objectContaining({ projectId: PORTAL })]);
});

test("Ayarlar: eski sürümde kalan bilgisayar uyarılır", async ({ app, page }) => {
  await app.open("Ayarlar");
  await expect(page.getByRole("status").filter({ hasText: "MacBook Air eski sürümde" })).toBeVisible();
  await expect(page.getByText("Sürüm 0.9.70")).toBeVisible();
  await expect(page.getByText(/Düzenlemeler öteki bilgisayarlara birkaç saniyede gider/)).toBeVisible();
  await expect(page.getByText("Sürüm 0.9.74")).toBeVisible();
});

test("Zaman çizelgesi: çekirdeğe göre süren satır toplu gönderime girmez", async ({ app, page }) => {
  await app.open("Zaman çizelgesi");
  // 14:00: öğleden sonraki satırın işi 14:05'e kadar sürüyor (son işinden sonra 15 dk dolmadı).
  const waiting = (title: string) => page.getByTitle(title).filter({ hasText: "bekliyor", visible: true });
  await expect(waiting("Başlamamış ya da süren 1 satır hariç")).toContainText("1");
  expect((await app.calls("timesheet_days")).at(-1)?.args).toMatchObject({ timesheetId: SHEET });
  // 14:10: iş bitti, ikisi de gönderilebilir.
  await page.clock.setFixedTime(new Date("2026-10-07T14:10:00+03:00"));
  await app.emit("sync", null);
  await expect(waiting("Gönderilmemiş satırlar")).toContainText("2");
});

test("Yenilikler: kurulan sürümün notları bir kez gösterilir, kapatılır", async ({ app, page }) => {
  const card = page.getByRole("region", { name: "Kum 0.9.75 yenilikleri" });
  await expect(card).toContainText("Güncellemeler bilgisayar başında değilken kendiliğinden kurulur");
  await card.getByRole("button", { name: "Yenilikleri kapat" }).click();
  await expect(card).toHaveCount(0);
  expect(await app.calls("dismiss_whats_new")).toHaveLength(1);
});

test("Ayarlar: güncellemeleri kendiliğinden kurma kapatılabilir", async ({ app, page }) => {
  await app.open("Ayarlar");
  const toggle = page.getByRole("switch", { name: "Güncellemeleri kendiliğinden kur" });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  expect((await app.calls("set_auto_update"))[0].args).toEqual({ enabled: false });
});

test("Ayarlar: veri denetimi bulguları gösterir ve onarır", async ({ app, page }) => {
  await app.open("Ayarlar");
  await page.getByRole("button", { name: "Denetle", exact: true }).click();
  await expect(page.getByText("2 bulgu, 2 tanesi onarılabilir.")).toBeVisible();
  await expect(page.getByText(/firefox görüşmesi/)).toBeVisible();
  await page.getByRole("button", { name: "Onar (2)", exact: true }).click();
  await expect(page.getByText("Sorun bulunmadı.")).toBeVisible();
  expect(await app.calls("repair_data")).toHaveLength(1);
});

test("Gün: Pencereler sütunu her pencereyi saatinde gösterir, tıklanan yalnızca o pencereyi atar", async ({
  app,
  page,
}) => {
  await app.open("Gün");
  await page.getByRole("button", { name: /^portal — api\.ts\s*2sa\s*09:00–11:00$/ }).click();
  const menu = page.getByRole("dialog", { name: "Seçilen aralık" });
  await expect(menu).toContainText("09:00 – 11:00");
  await expect(menu).toContainText("Yalnızca Visual Studio Code · portal — api.ts");
});

test("Gün: taslak kısa araya girmeyi tek kutuda gösterir, parçalar açılabilir", async ({ app, page }) => {
  await oldView(app, page, "15 dakika");
  // 09:00–11:00 portal ve ardından 30 dk projesiz Safari: 15 dk eşikte tek taslak.
  const draft = page.locator("[data-draft]");
  await expect(draft).toHaveCount(1);
  await expect(draft).toContainText("2 parça");
  await expect(page.getByRole("button", { name: "Hacker News 30dk", exact: true })).toHaveCount(0);
  await draft.click();
  await expect(page.getByRole("dialog")).toContainText("09:00 – 11:30");
  await page.getByRole("button", { name: "Parçaları aç" }).click();
  await expect(draft).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Hacker News 30dk", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Topla" }).click();
  await expect(draft).toHaveCount(1);
});

test("Gün: sürüklenen aralık tek tıkla (ya da 1–4 tuşuyla) projeye atanır; ipucu ilk sürüklemede kalkar", async ({
  app,
  page,
}) => {
  await oldView(app, page, "15 dakika");
  const hint = page.getByText(/Bu sütunda yukarıdan aşağı sürükle/);
  await expect(hint).toBeVisible();
  // Taslak 09:00–11:30; ardından 12:30'a kadar boş.
  const box = (await page.locator("[data-draft]").boundingBox())!;
  const hourPx = (box.height + 2) / 2.5;
  const x = box.x + box.width / 2;
  const bottom = box.y + box.height;
  await page.mouse.move(x, bottom + hourPx * 0.1);
  await page.mouse.down();
  await page.mouse.move(x, bottom + hourPx * 0.85, { steps: 6 });
  await expect(page.getByText("Bırak: projeye ata")).toBeVisible();
  await page.mouse.up();
  const menu = page.getByRole("dialog", { name: "Seçilen aralık" });
  const quick = menu.getByRole("group", { name: "Projeye ata" });
  await expect(quick.getByRole("button")).toHaveText(["Portal1", "Tulpara2"]);
  await expect(hint).toHaveCount(0);
  await page.keyboard.press("2");
  await expect(menu).toHaveCount(0);
  const [call] = await app.calls("set_range_project");
  expect(call.args.projectId).toBe(TULPARA);
});

test("Gün planı: öneriler Öner ile gelir, onaylanınca saklanır; büyütülen blok komşusunda durur", async ({
  app,
  page,
}) => {
  await app.open("Gün");
  const drafts = page.locator("[data-plan=draft]");
  // Öneri kendiliğinden gelmez (kural 3a).
  await expect(page.getByRole("button", { name: "Öner" })).toBeVisible();
  await expect(drafts).toHaveCount(0);
  await page.getByRole("button", { name: "Öner" }).click();
  // 09:00–11:00 Portal; 30 dk atanmamış Safari ayrı öneri (Portal'ı uzatmaz); 12:30–13:50 Tulpara.
  await expect(drafts).toHaveCount(3);
  await expect(drafts.nth(0)).toContainText("Portal");
  await expect(drafts.nth(1)).toContainText("Hacker News");
  await expect(drafts.nth(2)).toContainText("Tulpara");

  await page.getByRole("button", { name: /^Tümünü onayla/ }).click();
  const blocks = page.locator("[data-plan=block]");
  await expect(blocks).toHaveCount(3);
  await expect(drafts).toHaveCount(0);
  const [saved] = await app.calls("save_plan");
  expect((saved.args.blocks as PlanBlock[]).map((b) => b.projectId)).toEqual([PORTAL, null, TULPARA]);
  // Plan ham kayda yazmaz (kural 9).
  expect(saved.args.assign).toEqual([]);

  // Portal'ın alt kenarı 15 dk aşağı: bitişik Safari bloğunun kenarında durur (kural 5).
  await blocks.nth(0).scrollIntoViewIfNeeded();
  const box = (await blocks.nth(0).boundingBox())!;
  const hourPx = (box.height + 2) / 2;
  const x = box.x + box.width / 2;
  const y = box.y + box.height - 4;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + hourPx / 4, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await app.calls("save_plan")).length).toBe(2);
  const [, resized] = await app.calls("save_plan");
  const after = resized.args.blocks as PlanBlock[];
  expect(after).toHaveLength(3);
  const t1100 = new Date("2026-10-07T11:00:00+03:00").toISOString();
  expect(new Date(after[0].end).toISOString()).toBe(t1100);
  expect(new Date(after[1].start).toISOString()).toBe(t1100);
  expect(after.map((b) => b.id)).toEqual((saved.args.blocks as PlanBlock[]).map((b) => b.id));
});

test("Gün planı: takvim etkinliği toplantının projesiyle kesik öneri olur, onaylanınca saklanır", async ({
  app,
  page,
}) => {
  await seed(page, "e2e.meetings", [
    {
      uid: "standup",
      start: "2026-10-07T11:45:00+03:00",
      end: "2026-10-07T12:15:00+03:00",
      subject: "Sprint planlama",
      location: "",
      online: true,
      agenda: "",
      projectId: TULPARA,
      ignored: false,
      attendance: null,
    },
  ]);
  await app.open("Gün");
  // "Öner"e basmadan da görünür (kural 1).
  const draft = page.locator("[data-plan=draft]");
  await expect(draft).toHaveCount(1);
  await expect(draft).toContainText("Sprint planlama");
  await draft.click();
  await page.getByRole("dialog").getByRole("button", { name: "Onayla" }).click();
  await expect.poll(async () => (await app.calls("save_plan")).length).toBe(1);
  const [saved] = await app.calls("save_plan");
  expect(saved.args.blocks).toMatchObject([{ projectId: TULPARA, note: "Sprint planlama" }]);
  await expect(page.locator("[data-plan=block]")).toContainText("Sprint planlama");
  await expect(draft).toHaveCount(0);
});

test("Gün: toplantıya katıldım/katılmadım cevabı hemen görünür ve onaylanır", async ({ app, page }) => {
  await seed(page, "e2e.meetings", [
    {
      uid: "demo",
      start: "2026-10-07T11:45:00+03:00",
      end: "2026-10-07T12:15:00+03:00",
      subject: "Müşteri demosu",
      location: "",
      online: true,
      agenda: "",
      projectId: TULPARA,
      ignored: false,
      attendance: {
        key: "demo@1",
        status: "attended",
        auto: true,
        start: "2026-10-07T11:45:00+03:00",
        end: "2026-10-07T12:15:00+03:00",
        call: null,
        reason: null,
      },
    },
  ]);
  await app.open("Gün");
  await page.getByRole("button", { name: /^Müşteri demosu\s+11:45/ }).click();
  const menu = page.getByRole("dialog", { name: "Toplantı" });
  const skipped = menu.getByRole("button", { name: "Katılmadım" });
  await expect(skipped).toHaveAttribute("aria-pressed", "false");
  await skipped.click();
  // Seçim hemen işaretlenir, onay mesajı çıkar.
  await expect(skipped).toHaveAttribute("aria-pressed", "true");
  await expect(menu).toContainText("Katılmadın olarak işaretlendi");
  await expect(page.getByText("Katılmadın: toplantı zaman çizelgesine girmez")).toBeVisible();
  const [call] = await app.calls("answer_meeting");
  expect(call.args).toMatchObject({ key: "demo@1", attended: false });
});

test("Gün planı: Öner geçmişte onaylanan bloklardan adı ve projeyi öğrenir", async ({ app, page }) => {
  await seed(page, "e2e.planExamples", [
    { appName: "Safari", title: "Hacker News", projectId: TULPARA, note: "Pazar araştırması", seconds: 3600 },
  ]);
  await app.open("Gün");
  await page.getByRole("button", { name: "Öner" }).click();
  const drafts = page.locator("[data-plan=draft]");
  await expect(drafts).toHaveCount(3);
  // Safari süresi artık atanmamış değil: geçmişte gittiği proje ve adla önerilir.
  await expect(drafts.nth(1)).toContainText("Pazar araştırması");
});

test("Gün planı: bloğa ad verilir; ad kaydedilir ve takvimde bloğun başlığı olur", async ({ app, page }) => {
  await app.open("Gün");
  await page.getByRole("button", { name: "Öner" }).click();
  await page.locator("[data-plan=draft]").first().click();
  const name = page.getByRole("textbox", { name: "Blok adı" });
  // Öneriler: zaman çizelgesindeki önceki açıklamalar tıklanabilir çip olarak sunulur.
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "API entegrasyonu" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Sprint planlama" })).toBeVisible();
  await name.fill("API entegrasyonu");
  await name.press("Enter");
  await expect.poll(async () => (await app.calls("save_plan")).length).toBe(1);
  const [saved] = await app.calls("save_plan");
  const blocks = saved.args.blocks as PlanBlock[];
  expect(blocks).toHaveLength(1);
  expect(blocks[0]).toMatchObject({ note: "API entegrasyonu", projectId: PORTAL });
  await expect(page.locator("[data-plan=block]")).toContainText("API entegrasyonu");
});

test("Gün planı: blok yalnızca menüden Böl ile, tıklanan yerden bölünür", async ({ app, page }) => {
  await app.open("Gün");
  await page.getByRole("button", { name: "Öner" }).click();
  await page.getByRole("button", { name: /^Tümünü onayla/ }).click();
  const blocks = page.locator("[data-plan=block]");
  await expect(blocks).toHaveCount(3);
  // Çift tıklama bölmez (kural 8).
  await blocks.nth(0).dblclick();
  await page.keyboard.press("Escape");
  await expect(blocks).toHaveCount(3);
  await blocks.nth(0).click();
  await page.getByRole("dialog").getByRole("button", { name: "Böl" }).click();
  // Portal 09:00–11:00: ortasına tıklanınca 10:00'da bölünür.
  const box = (await page.locator("[data-plan-split]").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + (box.height + 2) / 2);
  await expect(blocks).toHaveCount(4);
  const calls = await app.calls("save_plan");
  const last = calls[calls.length - 1].args.blocks as PlanBlock[];
  const t1000 = new Date("2026-10-07T10:00:00+03:00").toISOString();
  expect(new Date(last[0].end).toISOString()).toBe(t1000);
  expect(new Date(last[1].start).toISOString()).toBe(t1000);
});

test("Gün planı: Pencereler'de projeye atanan pencere Plan'da o projeyle öneri olur", async ({ app, page }) => {
  await app.open("Gün");
  const drafts = page.locator("[data-plan=draft]");
  await expect(drafts).toHaveCount(0);
  // Safari 11:00–11:30 (atanmamış): Tulpara'a ata.
  await page.getByRole("button", { name: /^Hacker News\s*30dk\s*11:00–11:30$/ }).click();
  const menu = page.getByRole("dialog", { name: "Seçilen aralık" });
  await menu
    .getByRole("button", { name: /Tulpara/ })
    .first()
    .click();
  await expect.poll(async () => (await app.calls("set_range_project")).length).toBe(1);
  await expect(drafts).toHaveCount(1);
  await expect(drafts).toContainText("Tulpara");
  await expect(drafts).toHaveAttribute("title", /11:00–11:30/);
});

test("Gün planı 1 Kasım'dan önceki günlere uygulanmaz: eski görünüm, süreler değişmez", async ({ app, page }) => {
  await page.addInitScript(() => localStorage.setItem("kum.planSince", "2026-11-01"));
  await page.reload();
  await app.open("Gün");
  await expect(page.getByText("Oturumlar", { exact: true })).toBeVisible();
  await expect(page.locator("[data-plan]")).toHaveCount(0);
  expect(await app.calls("get_plan")).toHaveLength(0);
});

test("Gün: blok kenarı uzun uygulama kullanımının sınırına yapışır, ⌥ basılıyken yapışmaz", async ({ app, page }) => {
  // Kenar sürükleme eski görünümde tek tek bloklarda: taslak kapatılır.
  await oldView(app, page, "Ayrıntılı: her blok ayrı");
  // Menü kapanırken sürükleme onun üstünde başlamasın.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Safari 11:00–11:30; Visual Studio Code 12:30'da yeniden başlıyor.
  const block = page.getByRole("button", { name: "Hacker News 30dk", exact: true });
  const box = (await block.boundingBox())!;
  const hourPx = (box.height + 2) * 2;
  const x = box.x + box.width / 2;
  await page.mouse.move(x, box.y + box.height - 2);
  await page.mouse.down();
  // 12:26'ya çekilen bitiş dilime (12:25) değil, kümenin başına (12:30) oturur.
  const y = box.y + box.height - 2 + (56 / 60) * hourPx;
  await page.mouse.move(x, y, { steps: 6 });
  await expect(page.getByText("11:00 – 12:30")).toBeVisible();
  await expect(page.locator("[data-snap=app]")).toHaveText("Visual Studio Code · başı");
  await page.keyboard.down("Alt");
  await page.mouse.move(x, y + 1);
  await expect(page.getByText("11:00 – 12:25")).toBeVisible();
  await expect(page.locator("[data-snap]")).toHaveCount(0);
  await page.keyboard.up("Alt");
  await page.mouse.move(x, y);
  await expect(page.getByText("11:00 – 12:30")).toBeVisible();
  await page.mouse.up();
  const [call] = await app.calls("resize_block");
  expect(new Date(call.args.newEnd as string).toISOString()).toBe(new Date("2026-10-07T12:30:00+03:00").toISOString());
});

test("Zaman çizelgesi: ayı kapatırken takip edilen süreden dosyaya döküm gösterilir", async ({ app, page }) => {
  await app.open("Zaman çizelgesi");
  await page.getByRole("tablist", { name: "Görünüm" }).getByRole("tab", { name: "Ay" }).click();
  await page.getByRole("button", { name: "Ayı kapat" }).click();
  const panel = page.getByRole("region", { name: "Ayı kapat: denetim" });
  await expect(panel.getByText("Takip edilen süreden Excel'e")).toBeVisible();
  await expect(panel.getByText("Satırların gerçek süresi")).toBeVisible();
  // Konular tek satırlık özettir; tıklayınca günler açılır.
  const unassigned = panel.getByRole("button", { name: /Projeye atanmamış süre/ });
  await expect(unassigned).toHaveAttribute("aria-expanded", "false");
  await unassigned.click();
  await expect(panel.getByRole("button", { name: "gözden geçir" })).toBeVisible();
  if (process.env.SHOT) await panel.screenshot({ path: process.env.SHOT });
});

test("Komut paleti ve aralık menüsü: Tab odağı diyalog içinde kalır ve Escape ile kapanır", async ({ app, page }) => {
  await page.keyboard.press("Meta+k");
  const palette = page.getByRole("dialog", { name: "Komut paleti" });
  await expect(palette).toBeVisible();
  const searchInput = palette.getByRole("textbox", { name: "Komut ara" });
  await expect(searchInput).toBeFocused();
  // İlk öğedeyken Shift+Tab odağı diyalog dışına kaçırmaz, son komuta sarar; Tab tekrar arama kutusuna döndürür.
  await page.keyboard.press("Shift+Tab");
  expect(await palette.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Tab");
  await expect(searchInput).toBeFocused();
  // Odak listedeki bir düğmedeyken bile Escape paleti kapatır.
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);

  // Yüzen aralık menüsü de Tab odağını kendi içinde tutar ve Escape ile kapanır.
  await app.open("Gün");
  await page.getByRole("button", { name: /^portal — api\.ts\s*2sa\s*09:00–11:00$/ }).click();
  const menu = page.getByRole("dialog", { name: "Seçilen aralık" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Shift+Tab");
  expect(await menu.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});

test("Gün planı: boş alana sürüklenen yeni blok tek tıkla son iş şablonundan ya da 1–4 kısayoluyla eklenir", async ({
  app,
  page,
}) => {
  await app.open("Gün");
  await page.getByRole("button", { name: "Öner" }).click();
  // İlk taslağa ("Portal" 09:00–11:00) "API entegrasyonu" adını vererek onayla.
  await page.locator("[data-plan=draft]").first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Blok adı" }).fill("API entegrasyonu");
  await dialog.getByRole("button", { name: "Onayla" }).click();
  const blocks = page.locator("[data-plan=block]");
  await expect(blocks).toHaveCount(1);
  await expect(dialog).toHaveCount(0);

  // Onaylı 09:00–11:00 bloğunun koordinatlarından 11:35–12:20 boş alanına sürükle.
  const drafts = page.locator("[data-plan=draft]");
  await drafts.nth(1).scrollIntoViewIfNeeded();
  const box = (await blocks.first().boundingBox())!;
  const hourPx = (box.height + 2) / 2;
  const x = box.x + box.width / 2;
  const yStart = box.y + box.height + hourPx * 0.6;
  const yEnd = yStart + hourPx * 0.75;
  await page.mouse.move(x, yStart);
  await page.mouse.down();
  await page.mouse.move(x, yEnd, { steps: 6 });
  await expect(page.getByText("Bırak: projeye ata")).toBeVisible();
  await page.mouse.up();

  const menu = page.getByRole("dialog", { name: "Aralığı ata" });
  await expect(menu).toBeVisible();
  const presets = menu.getByRole("group", { name: "Son işlerden ekle" });
  await expect(presets.getByRole("button", { name: /API entegrasyonu/ })).toBeVisible();
  // Tek tıkla hem açıklama hem proje atanır.
  await presets.getByRole("button", { name: /API entegrasyonu/ }).click();
  await expect(menu).toHaveCount(0);
  await expect(blocks).toHaveCount(2);
  await expect(blocks.nth(1)).toContainText("API entegrasyonu");

  // Başka bir boş aralıkta (07:45–08:30) menü açılır açılmaz "2" tuşu inputa yazmak yerine Tulpara'a atar.
  await page.getByText("07:00", { exact: true }).scrollIntoViewIfNeeded();
  const box2 = (await blocks.first().boundingBox())!;
  const yEarlyStart = box2.y - hourPx * 1.25;
  const yEarlyEnd = box2.y - hourPx * 0.5;
  await page.mouse.move(x, yEarlyStart);
  await page.mouse.down();
  await page.mouse.move(x, yEarlyEnd, { steps: 6 });
  await expect(page.getByText("Bırak: projeye ata")).toBeVisible();
  await page.mouse.up();
  await expect(menu).toBeVisible();
  await page.keyboard.press("2");
  await expect(menu).toHaveCount(0);
  await expect(blocks).toHaveCount(3);
  const calls = await app.calls("save_plan");
  const latest = calls[calls.length - 1].args.blocks as PlanBlock[];
  expect(latest.map((b) => [b.projectId, b.note])).toEqual([
    [TULPARA, ""],
    [PORTAL, "API entegrasyonu"],
    [PORTAL, "API entegrasyonu"],
  ]);
});

/** Adı projeyle eşleşen iki projesiz onaylı blok ve bir alt proje. */
async function seedUnassignedBlocks(page: Page) {
  await seed(page, "e2e.microProjects", [{ [PORTAL]: [{ id: "m1", name: "Fatura", keywords: ["ödeme"], color: 1 }] }]);
  await seed(page, "e2e.plan", [
    { id: "b1", start: at("09:00"), end: at("10:00"), projectId: null, note: "Fatura ekranı" },
    { id: "b2", start: at("10:00"), end: at("10:30"), projectId: null, note: "Ev kirası ödeme" },
    { id: "b3", start: at("12:00"), end: at("12:30"), projectId: null, note: "Öğle yemeği" },
  ]);
}

test("Projesiz bloklar kendiliğinden atanmaz; Bugün sayfasında önerilir ve onayla atanır", async ({ app, page }) => {
  await seedUnassignedBlocks(page);
  await app.open("Bugün");
  const card = page.getByRole("region", { name: "Projesiz bloklara öneri" });
  await expect(card.getByRole("listitem")).toHaveCount(2);
  await expect(card).not.toContainText("Öğle yemeği");
  expect(await app.calls("assign_plan_blocks_project")).toHaveLength(0);

  // "Önerme": blok listeden çıkar, projesi değişmez ve yeniden açılınca da önerilmez.
  await card.getByRole("button", { name: "Ev kirası ödeme: önerme" }).click();
  await expect(card.getByRole("listitem")).toHaveCount(1);
  await page.reload();
  await app.open("Bugün");
  await expect(card.getByRole("listitem")).toHaveCount(1);
  expect(await app.calls("assign_plan_blocks_project")).toHaveLength(0);

  await card.getByRole("button", { name: "Fatura ekranı: Portal projesine ata" }).click();
  await expect.poll(async () => (await app.calls("assign_plan_blocks_project")).length).toBe(1);
  const [call] = await app.calls("assign_plan_blocks_project");
  expect(call.args).toMatchObject({ blockIds: ["b1"], projectId: PORTAL });
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Geri al" })).toBeVisible();
});
