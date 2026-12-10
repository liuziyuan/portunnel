import { useEffect, useLayoutEffect, useRef, useState } from "react";

interface Props {
  anchor: DOMRect;
  onClose: () => void;
  children: React.ReactNode;
}

/**
 * App-level floating container (R6.7/R6.9). Positions its child below the
 * trigger, clamped to the viewport; closes on outside pointerdown (ignoring
 * elements marked data-overlay-trigger), Esc, scroll and resize. The parent
 * renders at most one FloatingLayer at a time, which is what makes the label
 * popover and the row menu mutually exclusive.
 */
export default function FloatingLayer({ anchor, onClose, children }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ top: anchor.bottom + 6, left: anchor.left });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    const left = Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8));
    let top = anchor.bottom + 6;
    if (top + height > window.innerHeight - 8) {
      top = Math.max(8, anchor.top - height - 6);
    }
    setPos({ top, left });
  }, [anchor]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (ref.current?.contains(target)) return;
      // Let the trigger's own click handler toggle/replace the overlay.
      if (target.closest("[data-overlay-trigger]")) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    const onScroll = (e: Event) => {
      const target = e.target;
      if (target instanceof Node && ref.current?.contains(target)) return;
      onClose();
    };
    const onResize = () => onClose();

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className="floating-layer"
      style={{ top: pos.top, left: pos.left }}
    >
      {children}
    </div>
  );
}
