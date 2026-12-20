import { useEffect, type RefObject } from "react";

const TABBABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

/**
 * Odaklanabilir öğe listesindeki bir sonraki indeks (`Tab` / `Shift+Tab` sarmalama hesabı).
 * `currentIndex < 0` (odak kutu dışındaysa) ileri yönde `0`, geri yönde son öğeyi döndürür.
 * Liste boşsa `-1` döner.
 */
export function wrappedFocusIndex(count: number, currentIndex: number, shiftKey: boolean): number {
  if (count <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= count) {
    return shiftKey ? count - 1 : 0;
  }
  if (shiftKey) {
    return currentIndex === 0 ? count - 1 : currentIndex - 1;
  }
  return currentIndex === count - 1 ? 0 : currentIndex + 1;
}

function getTabbable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    (el) => el.tabIndex >= 0 && !el.hasAttribute("disabled") && el.getClientRects().length > 0,
  );
}

export type FocusTrapOptions = {
  /**
   * Açılışta odaklanacak hedef:
   * - `RefObject`: verilen öğe (ör. arama kutusu)
   * - `"first-button"`: ilk etkin `<button>` (1–4 tek-tuş kısayollarının metin kutusuna düşmemesi için)
   * - `"first"` (varsayılan): ilk sekme öğesi
   */
  initialFocus?: RefObject<HTMLElement | null> | "first-button" | "first";
};

/**
 * Açık diyalog veya yüzen menü içinde `Tab` / `Shift+Tab` odağını hapseder ve kapanışta
 * önceki odaklanan öğeye geri döner.
 */
export function useFocusTrap(containerRef: RefObject<HTMLElement | null>, active: boolean, options?: FocusTrapOptions) {
  const initialFocus = options?.initialFocus ?? "first";

  useEffect(() => {
    if (!active) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const frame = requestAnimationFrame(() => {
      const root = containerRef.current;
      if (!root) return;
      if (root.contains(document.activeElement) && document.activeElement !== root) return;

      if (typeof initialFocus === "object" && initialFocus?.current) {
        initialFocus.current.focus();
        return;
      }
      const items = getTabbable(root);
      if (initialFocus === "first-button") {
        const btn = items.find((el) => el.tagName === "BUTTON");
        if (btn) {
          btn.focus();
          return;
        }
      }
      if (items.length > 0) {
        items[0].focus();
      } else {
        root.focus();
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const root = containerRef.current;
      if (!root) return;
      const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      // Diyalog içinden açılan portallanmış Radix açılır liste/popover odaktaysa odağı oradan koparma.
      if (activeEl && !root.contains(activeEl) && activeEl.closest("[data-radix-popper-content-wrapper]")) {
        return;
      }
      const items = getTabbable(root);
      if (items.length === 0) {
        e.preventDefault();
        root.focus();
        return;
      }
      const idx = activeEl ? items.indexOf(activeEl) : -1;
      // Yalnızca sınır geçişlerinde (ilk öğede Shift+Tab, son öğede Tab) ya da odak dışarıdaysa müdahale et.
      const wraps = idx < 0 || (!e.shiftKey && idx === items.length - 1) || (e.shiftKey && idx === 0);
      if (wraps) {
        e.preventDefault();
        const next = wrappedFocusIndex(items.length, idx, e.shiftKey);
        if (next >= 0) items[next].focus();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown, true);
      if (previous && previous.isConnected) {
        previous.focus();
      }
    };
  }, [active, containerRef, initialFocus]);
}
