import { describe, expect, it } from "vitest";
import { partitionApps, SHORT_APP_SECONDS } from "./Breakdown";

describe("partitionApps", () => {
  it("5 dakikanın altındaki uygulamaları katlanacak bölüme ayırır", () => {
    const apps = [
      { id: "a", seconds: 1800 },
      { id: "b", seconds: SHORT_APP_SECONDS },
      { id: "c", seconds: SHORT_APP_SECONDS - 1 },
      { id: "d", seconds: 60 },
    ];
    const res = partitionApps(apps);
    expect(res.main.map((a) => a.id)).toEqual(["a", "b"]);
    expect(res.short.map((a) => a.id)).toEqual(["c", "d"]);
    expect(res.shortTotal).toBe(SHORT_APP_SECONDS - 1 + 60);
  });

  it("tüm uygulamalar 5 dakikanın altındaysa boş liste bırakmaz, hepsini doğrudan gösterir", () => {
    const apps = [
      { id: "a", seconds: 120 },
      { id: "b", seconds: 45 },
    ];
    const res = partitionApps(apps);
    expect(res.main.map((a) => a.id)).toEqual(["a", "b"]);
    expect(res.short).toEqual([]);
    expect(res.shortTotal).toBe(0);
  });

  it("5 dakikanın altında uygulama yoksa katlanacak bölüm oluşmaz", () => {
    const apps = [{ id: "a", seconds: 900 }];
    const res = partitionApps(apps);
    expect(res.main.map((a) => a.id)).toEqual(["a"]);
    expect(res.short).toEqual([]);
    expect(res.shortTotal).toBe(0);
  });
});
