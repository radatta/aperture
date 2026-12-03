// An element's own box, kept current while `active` (ResizeObserver, AppShell's precedent), so a chart draws
// at the width it is given. Null before the first measurement and where there's no layout (jsdom).
// Moved out of Flux's Sparkline; Sparkline imports it from here once the Fuel wiring lands.
import { useLayoutEffect, useRef, useState } from 'react';

export type Size = { readonly w: number; readonly h: number };

export function useMeasuredSize<T extends Element>(active: boolean) {
  const ref = useRef<T>(null);
  const [size, setSize] = useState<Size | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!active || !el || typeof ResizeObserver === 'undefined') return;
    const take = (w: number, h: number) => {
      const next = w > 0 && h > 0 ? { w: Math.round(w), h: Math.round(h) } : null;
      setSize((s) => (s?.w === next?.w && s?.h === next?.h ? s : next));
    };
    const box = el.getBoundingClientRect();
    take(box.width, box.height);
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect ?? el.getBoundingClientRect();
      take(r.width, r.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [active]);
  return { ref, size };
}
