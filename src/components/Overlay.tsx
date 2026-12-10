/** Shared modal backdrop + panel, used by the editor and the password prompt. */
export default function Overlay({
  children,
}: {
  children: React.ReactNode;
  /** Kept for API compatibility; backdrop clicks intentionally do not close. */
  onClose?: () => void;
}) {
  return (
    <div className="overlay-backdrop">
      <div className="overlay-panel">{children}</div>
    </div>
  );
}
