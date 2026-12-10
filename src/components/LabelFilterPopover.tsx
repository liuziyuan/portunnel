import { useTranslation } from "react-i18next";
import type { LabelMatchMode, LabelUsage } from "../lib/filtering";
import { labelColorVar } from "../lib/labels";

interface Props {
  usages: LabelUsage[];
  selected: readonly string[];
  matchMode: LabelMatchMode;
  onToggle: (key: string) => void;
  onClear: () => void;
  onMatchMode: (mode: LabelMatchMode) => void;
}

/**
 * Label filter popover body (R6.3). Positioned by FloatingLayer; selection is
 * keyed lowercase and case-insensitive across tunnels.
 */
export default function LabelFilterPopover({
  usages,
  selected,
  matchMode,
  onToggle,
  onClear,
  onMatchMode,
}: Props) {
  const { t } = useTranslation();
  const chosen = new Set(selected);
  const sorted = [...usages].sort((a, b) => a.label.localeCompare(b.label, "zh"));

  return (
    <div className="label-filter" role="dialog" aria-label={t("labels.filterTitle")}>
      <div className="label-filter__head">
        <span className="label-filter__title">{t("labels.filterTitle")}</span>
        <button
          type="button"
          className="btn btn--link"
          onClick={onClear}
          disabled={selected.length === 0}
        >
          {t("labels.clear")}
        </button>
      </div>

      <div className="label-filter__list">
        {sorted.length === 0 ? (
          <div className="label-filter__empty">{t("labels.empty")}</div>
        ) : (
          sorted.map((usage) => {
            const key = usage.label.toLowerCase();
            return (
              <label key={key} className="label-filter__row">
                <input
                  type="checkbox"
                  checked={chosen.has(key)}
                  onChange={() => onToggle(key)}
                />
                <span
                  className="label-filter__dot"
                  style={{ backgroundColor: labelColorVar(usage.label) }}
                  aria-hidden="true"
                />
                <span className="label-filter__name">{usage.label}</span>
                <span className="label-filter__count">
                  {t("labels.usage", { count: usage.count })}
                </span>
              </label>
            );
          })
        )}
      </div>

      <div className="label-filter__foot">
        <span>{t("labels.selectedCount", { count: selected.length })}</span>
        {selected.length >= 2 && (
          <div className="match-toggle" role="group" aria-label={t("labels.matchAll")}>
            <button
              type="button"
              className="match-toggle__btn"
              aria-pressed={matchMode === "and"}
              title={t("labels.matchAllHint")}
              onClick={() => onMatchMode("and")}
            >
              {t("labels.matchAll")}
            </button>
            <button
              type="button"
              className="match-toggle__btn"
              aria-pressed={matchMode === "any"}
              title={t("labels.matchAnyHint")}
              onClick={() => onMatchMode("any")}
            >
              {t("labels.matchAny")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
