/**
 * Inline SVG icon set (R12.3 — no icon library). Every icon inherits
 * currentColor and defaults to 16px.
 */

export type IconName =
  | "more"
  | "settings"
  | "plus"
  | "search"
  | "chevron-down"
  | "chevron-right"
  | "chevron-left"
  | "jump-host"
  | "tag"
  | "cards"
  | "list"
  | "close"
  | "copy"
  | "check"
  | "drag"
  | "back"
  | "help";

interface Props {
  name: IconName;
  size?: number;
  className?: string;
}

/** Icons authored on the 24×24 prototype grid. */
const VIEWBOX_24: ReadonlySet<IconName> = new Set(["settings"]);

const PATHS: Record<IconName, React.ReactNode> = {
  more: (
    <>
      <circle cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1.11 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.09a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z" />
    </>
  ),
  plus: <path d="M8 3v10M3 8h10" />,
  search: (
    <>
      <circle cx="7" cy="7" r="4.2" />
      <path d="M10.2 10.2 14 14" />
    </>
  ),
  "chevron-down": <path d="m4 6 4 4 4-4" />,
  "chevron-right": <path d="m6 4 4 4-4 4" />,
  "chevron-left": <path d="m10 4-4 4 4 4" />,
  "jump-host": (
    <>
      <rect x="2" y="2" width="12" height="5" rx="1" />
      <rect x="2" y="9" width="12" height="5" rx="1" />
      <circle cx="4.5" cy="4.5" r="0.8" fill="currentColor" stroke="none" />
      <circle cx="4.5" cy="11.5" r="0.8" fill="currentColor" stroke="none" />
      <path d="M7.5 4.5h4M7.5 11.5h4" />
    </>
  ),
  tag: (
    <>
      <path d="M2 2h5.2L14 8.8 8.8 14 2 7.2Z" />
      <circle cx="5" cy="5" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  cards: (
    <>
      <rect x="2" y="2" width="5" height="5" rx="1" />
      <rect x="9" y="2" width="5" height="5" rx="1" />
      <rect x="2" y="9" width="5" height="5" rx="1" />
      <rect x="9" y="9" width="5" height="5" rx="1" />
    </>
  ),
  list: (
    <>
      <path d="M5 4h9M5 8h9M5 12h9" />
      <circle cx="2.4" cy="4" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="2.4" cy="8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="2.4" cy="12" r="0.9" fill="currentColor" stroke="none" />
    </>
  ),
  close: <path d="m4 4 8 8M12 4l-8 8" />,
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.4" />
      <path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
    </>
  ),
  check: <path d="m3 8.5 3 3L13 4.5" />,
  drag: (
    <>
      <circle cx="6" cy="4" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="10" cy="4" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="6" cy="8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="10" cy="8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="6" cy="12" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="10" cy="12" r="0.9" fill="currentColor" stroke="none" />
    </>
  ),
  back: <path d="M13 8H3m4-4L3 8l4 4" />,
  help: (
    <>
      <circle cx="8" cy="8" r="6.2" />
      <path d="M6.1 6.1a1.95 1.95 0 1 1 2.7 1.82c-.5.22-.8.58-.8 1.08v.25" />
      <circle cx="8" cy="11.7" r="0.85" fill="currentColor" stroke="none" />
    </>
  ),
};

export function Icon({ name, size = 16, className }: Props) {
  const big = VIEWBOX_24.has(name);
  return (
    <svg
      width={size}
      height={size}
      viewBox={big ? "0 0 24 24" : "0 0 16 16"}
      fill="none"
      stroke="currentColor"
      strokeWidth={big ? 1.8 : 1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      {PATHS[name]}
    </svg>
  );
}

export default Icon;
