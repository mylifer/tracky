import { useEffect, useRef, useState } from "react";

/** Revolut/Apple tarzı hızlı çıkış, yumuşak yerleşme eğrisi (`t` ∈ [0, 1]). */
export function easeOutQuart(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - (1 - clamped) ** 4;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Sayısal metrikleri (süre, yüzde, skor) eski değerden yeni değere `requestAnimationFrame` ile
 * akıcı biçimde kaydırır. Canlı takip güncellemelerinde sıfırdan başlamaz; yalnızca değişen farkı
 * yumuşakça tamamlar. "Hareketi azalt" açıksa doğrudan hedef değeri döner.
 */
export function useAnimatedNumber(target: number, duration = 420): number {
  const safeTarget = Number.isFinite(target) ? target : 0;
  const [value, setValue] = useState(() => (prefersReducedMotion() ? safeTarget : 0));
  const currentRef = useRef(value);
  currentRef.current = value;

  useEffect(() => {
    if (prefersReducedMotion() || typeof requestAnimationFrame !== "function") {
      setValue(safeTarget);
      return;
    }
    const from = currentRef.current;
    const diff = safeTarget - from;
    if (Math.abs(diff) < 0.001) {
      setValue(safeTarget);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const step = (now: number) => {
      const progress = Math.min(1, (now - start) / duration);
      const next = progress >= 1 ? safeTarget : from + diff * easeOutQuart(progress);
      setValue(next);
      if (progress < 1) {
        raf = requestAnimationFrame(step);
      }
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [safeTarget, duration]);

  return value;
}

/** İlk çizimden bir kare sonra `true` döner: SVG halka/çubuk açılış animasyonu için. */
export function useMountedFrame(): boolean {
  const [ready, setReady] = useState(() => prefersReducedMotion());
  useEffect(() => {
    if (ready || typeof requestAnimationFrame !== "function") {
      setReady(true);
      return;
    }
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, [ready]);
  return ready;
}
