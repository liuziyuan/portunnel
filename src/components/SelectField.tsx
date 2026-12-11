import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import Icon from "./Icon";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

interface Props {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  required?: boolean;
  id?: string;
  ariaLabel?: string;
  className?: string;
}

const GAP = 4;
const EDGE = 8;
const MAX_MENU_HEIGHT = 280;
const TYPEAHEAD_RESET_MS = 600;

function firstEnabled(options: SelectOption[]): number {
  return options.findIndex((o) => !o.disabled);
}

function lastEnabled(options: SelectOption[]): number {
  for (let i = options.length - 1; i >= 0; i--) {
    if (!options[i].disabled) return i;
  }
  return -1;
}

/** Next enabled option from `from`, wrapping. Returns `from` if none exist. */
function stepEnabled(options: SelectOption[], from: number, delta: 1 | -1): number {
  const n = options.length;
  if (n === 0) return -1;
  let i = from < 0 ? (delta === 1 ? -1 : 0) : from;
  for (let k = 0; k < n; k++) {
    i = (i + delta + n) % n;
    if (!options[i].disabled) return i;
  }
  return from;
}

/**
 * Custom select. Native <select> popups are drawn by macOS with their own
 * checkmark gutter, which leaves the menu shifted left of the control (and in
 * the system's light glass style). Rendering the list ourselves keeps it
 * exactly as wide as the trigger and inside the app's theme.
 */
export default function SelectField({
  value,
  options,
  onChange,
  disabled = false,
  invalid = false,
  required = false,
  id,
  ariaLabel,
  className,
}: Props) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [pos, setPos] = useState({
    top: 0,
    left: 0,
    width: 0,
    maxHeight: MAX_MENU_HEIGHT,
  });
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const typeaheadRef = useRef({ text: "", timer: 0 });
  const listboxId = `${useId()}-listbox`;

  const selectedIndex = options.findIndex((o) => o.value === value);
  const selectedLabel = selectedIndex >= 0 ? options[selectedIndex].label : "";

  const optionId = (i: number) => `${listboxId}-option-${i}`;

  const close = (): void => {
    setOpen(false);
    setActive(-1);
  };

  const openAt = (index: number): void => {
    if (disabled) return;
    setActive(index >= 0 ? index : firstEnabled(options));
    setOpen(true);
  };

  const commit = (index: number): void => {
    const option = options[index];
    if (!option || option.disabled) return;
    close();
    if (option.value !== value) onChange(option.value);
  };

  // Keep the menu glued to the trigger and inside the viewport. Measured after
  // render so the flip-above decision uses the real content height.
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    if (!trigger) return;
    const r = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(Math.max(r.width, 120), vw - EDGE * 2);
    const left = Math.min(Math.max(r.left, EDGE), vw - width - EDGE);
    const want = Math.min(menuRef.current?.scrollHeight ?? MAX_MENU_HEIGHT, MAX_MENU_HEIGHT);
    const below = vh - r.bottom - GAP - EDGE;
    const above = r.top - GAP - EDGE;
    const useAbove = below < Math.min(want, 140) && above > below;
    const maxHeight = Math.max(96, Math.min(MAX_MENU_HEIGHT, useAbove ? above : below));
    const height = Math.min(want, maxHeight);
    const top = useAbove ? Math.max(EDGE, r.top - GAP - height) : r.bottom + GAP;
    setPos({ top, left, width, maxHeight });
  }, [open]);

  // Keep the highlighted row visible while arrowing through the list.
  useLayoutEffect(() => {
    if (!open) return;
    menuRef.current
      ?.querySelector<HTMLElement>('[data-active="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Node | null;
      if (!target) return;
      if (wrapRef.current?.contains(target)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      // Capture phase: close only the list, not the surrounding dialog.
      e.preventDefault();
      e.stopPropagation();
      close();
      triggerRef.current?.focus();
    };
    const onScroll = (e: Event): void => {
      const target = e.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      close();
    };
    const onResize = (): void => close();

    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  useEffect(() => {
    const typeahead = typeaheadRef.current;
    return () => window.clearTimeout(typeahead.timer);
  }, []);

  const typeahead = (char: string): void => {
    const buf = typeaheadRef.current;
    window.clearTimeout(buf.timer);
    buf.text += char.toLowerCase();
    buf.timer = window.setTimeout(() => {
      buf.text = "";
    }, TYPEAHEAD_RESET_MS);

    const n = options.length;
    if (n === 0) return;
    const start = open && active >= 0 ? active : selectedIndex;
    for (let k = 1; k <= n; k++) {
      const i = ((start + k) % n + n) % n;
      const option = options[i];
      if (!option.disabled && option.label.toLowerCase().startsWith(buf.text)) {
        if (open) setActive(i);
        else openAt(i);
        return;
      }
    }
  };

  const onTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled) return;
    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp":
        e.preventDefault();
        if (open) setActive((prev) => stepEnabled(options, prev, e.key === "ArrowDown" ? 1 : -1));
        else openAt(selectedIndex);
        break;
      case "Home":
        if (!open) return;
        e.preventDefault();
        setActive(firstEnabled(options));
        break;
      case "End":
        if (!open) return;
        e.preventDefault();
        setActive(lastEnabled(options));
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        if (open) commit(active);
        else openAt(selectedIndex);
        break;
      case "Tab":
        if (open) close();
        break;
      default:
        if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          typeahead(e.key);
        }
    }
  };

  return (
    <div className="select-field__wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        className={`select select-field${className ? ` ${className}` : ""}`}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        aria-required={required || undefined}
        aria-invalid={invalid || undefined}
        aria-label={ariaLabel}
        title={selectedLabel || undefined}
        disabled={disabled}
        onClick={() => (open ? close() : openAt(selectedIndex))}
        onKeyDown={onTriggerKeyDown}
      >
        <span className="select-field__value">{selectedLabel}</span>
      </button>

      {open && (
        <div
          ref={menuRef}
          className="select-menu"
          style={{ top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }}
        >
          <ul role="listbox" id={listboxId} className="select-menu__list">
            {options.map((option, i) => (
              <li
                key={option.value || `__blank-${i}`}
                id={optionId(i)}
                role="option"
                aria-selected={i === selectedIndex}
                aria-disabled={option.disabled || undefined}
                data-active={i === active ? "true" : undefined}
                className={`select-menu__item${option.disabled ? " select-menu__item--disabled" : ""}`}
                title={option.label}
                onPointerDown={(e) => e.preventDefault()}
                onMouseEnter={() => {
                  if (!option.disabled) setActive(i);
                }}
                onClick={() => commit(i)}
              >
                <span className="select-menu__label">{option.label}</span>
                {i === selectedIndex && <Icon name="check" size={14} className="select-menu__check" />}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
