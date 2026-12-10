import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import Icon from "./Icon";

interface Props {
  onExport: () => void;
  onImport: () => void;
}

/** Header "more" menu: export / import (R2.1, S4 entry 15). */
export default function MoreMenu({ onExport, onImport }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && ref.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const pick = (fn: () => void) => {
    setOpen(false);
    fn();
  };

  return (
    <div className="more-menu" ref={ref}>
      <button
        type="button"
        className={`icon-btn${open ? " icon-btn--active" : ""}`}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("header.more")}
        title={t("header.more")}
      >
        <Icon name="more" size={15} />
        <span className="icon-btn__label">{t("header.more")}</span>
      </button>
      {open && (
        <div className="more-menu__pop" role="menu">
          <button
            type="button"
            role="menuitem"
            className="more-menu__item"
            onClick={() => pick(onExport)}
          >
            {t("header.export")}
          </button>
          <button
            type="button"
            role="menuitem"
            className="more-menu__item"
            onClick={() => pick(onImport)}
          >
            {t("header.import")}
          </button>
        </div>
      )}
    </div>
  );
}
