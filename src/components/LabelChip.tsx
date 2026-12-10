import { labelColorVar } from "../lib/labels";

interface Props {
  label: string;
  /** Accent-tinted selected style (filter popover / selected bar). */
  selected?: boolean;
  /** When provided, renders a ✕ button. */
  onRemove?: () => void;
  /** aria-label for the ✕ button (includes the label name). */
  removeLabel?: string;
  /** Optional tooltip. */
  title?: string;
}

/** A label pill: colored dot + neutral text (R6.1). */
export function LabelChip({ label, selected, onRemove, removeLabel, title }: Props) {
  return (
    <span
      className={`label-chip${selected ? " label-chip--selected" : ""}`}
      title={title}
    >
      <span
        className="label-chip__dot"
        style={{ backgroundColor: labelColorVar(label) }}
        aria-hidden="true"
      />
      <span className="label-chip__text">{label}</span>
      {onRemove && (
        <button
          type="button"
          className="label-chip__remove"
          onClick={onRemove}
          aria-label={removeLabel}
          title={removeLabel}
        >
          ✕
        </button>
      )}
    </span>
  );
}

export default LabelChip;
