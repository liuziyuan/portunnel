import { useTranslation } from "react-i18next";
import type { LabelMatchMode } from "../lib/filtering";
import LabelChip from "./LabelChip";
import Icon from "./Icon";

export interface SelectedLabel {
  key: string;
  label: string;
}

interface Props {
  labels: SelectedLabel[];
  matchMode: LabelMatchMode;
  onRemove: (key: string) => void;
  onToggleMode: () => void;
  onClear: () => void;
}

/** Second toolbar row with removable chips and the match-mode switch (R6.5). */
export default function SelectedLabelsBar({
  labels,
  matchMode,
  onRemove,
  onToggleMode,
  onClear,
}: Props) {
  const { t } = useTranslation();
  return (
    <div className="selected-labels">
      <span className="selected-labels__title">{t("labels.selectedBar")}</span>
      <div className="selected-labels__chips">
        {labels.map((l) => (
          <LabelChip
            key={l.key}
            label={l.label}
            selected
            onRemove={() => onRemove(l.key)}
            removeLabel={t("labels.remove", { label: l.label })}
          />
        ))}
      </div>
      {labels.length >= 2 && (
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={onToggleMode}
          title={
            matchMode === "and" ? t("labels.matchAllHint") : t("labels.matchAnyHint")
          }
        >
          {matchMode === "and" ? t("labels.matchAll") : t("labels.matchAny")}
        </button>
      )}
      <button
        type="button"
        className="icon-btn icon-btn--sm"
        onClick={onClear}
        aria-label={t("labels.clear")}
        title={t("labels.clear")}
      >
        <Icon name="close" size={13} />
      </button>
    </div>
  );
}
