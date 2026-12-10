import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { bucketCounts, type StateBucket } from "../lib/filtering";
import type { ViewChoice } from "../lib/prefs";
import type { TunnelInfo } from "../types";
import Icon from "./Icon";

interface Props {
  tunnels: readonly TunnelInfo[];
  query: string;
  onQueryChange: (value: string) => void;
  stateFilter: StateBucket;
  onStateFilterChange: (value: StateBucket) => void;
  selectedLabelCount: number;
  /** Whether the label popover is currently open (aria-expanded). */
  labelsOpen: boolean;
  /** Reports the button rect; App owns the popover state. */
  onToggleLabels: (anchor: DOMRect) => void;
  filtering: boolean;
  anyExpanded: boolean;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  view: ViewChoice;
  onViewChange: (view: ViewChoice) => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
  labelBtnRef: React.RefObject<HTMLButtonElement | null>;
}

const CHIPS: StateBucket[] = [
  "all",
  "connected",
  "connecting",
  "failed",
  "disconnected",
];

export default function Toolbar({
  tunnels,
  query,
  onQueryChange,
  stateFilter,
  onStateFilterChange,
  selectedLabelCount,
  labelsOpen,
  onToggleLabels,
  filtering,
  anyExpanded,
  onExpandAll,
  onCollapseAll,
  view,
  onViewChange,
  searchRef,
  labelBtnRef,
}: Props) {
  const { t } = useTranslation();
  const counts = useMemo(() => bucketCounts(tunnels), [tunnels]);

  return (
    <div className="toolbar">
      <div className="toolbar__search">
        <Icon name="search" size={15} className="toolbar__search-icon" />
        <input
          ref={searchRef}
          className="input toolbar__search-input"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder={t("list.searchPlaceholder")}
          aria-label={t("list.searchPlaceholder")}
        />
      </div>

      <div className="toolbar__chips" role="group" aria-label={t("filter.all")}>
        {CHIPS.map((bucket) => (
          <button
            key={bucket}
            type="button"
            className="chip"
            data-bucket={bucket}
            aria-pressed={stateFilter === bucket}
            onClick={() => onStateFilterChange(bucket)}
          >
            {t(`filter.${bucket}`)}
            <span className="chip__count">{counts[bucket]}</span>
          </button>
        ))}
      </div>

      <div className="toolbar__actions">
        <button
          ref={labelBtnRef}
          type="button"
          className={`icon-btn${selectedLabelCount > 0 ? " icon-btn--active" : ""}`}
          onClick={() => {
            if (labelBtnRef.current) {
              onToggleLabels(labelBtnRef.current.getBoundingClientRect());
            }
          }}
          data-overlay-trigger="true"
          aria-haspopup="dialog"
          aria-expanded={labelsOpen}
          aria-label={t("toolbar.labelFilter")}
          title={t("toolbar.labelFilter")}
        >
          <Icon name="tag" />
          <span className="icon-btn__label">{t("toolbar.labelFilter")}</span>
          {selectedLabelCount > 0 && (
            <span className="icon-btn__badge">{selectedLabelCount}</span>
          )}
        </button>

        <button
          type="button"
          className="icon-btn icon-btn--text"
          onClick={anyExpanded ? onCollapseAll : onExpandAll}
          disabled={filtering}
          title={
            filtering
              ? t("list.dragDisabledHint")
              : anyExpanded
                ? t("list.collapseAllTitle")
                : t("list.expandAllTitle")
          }
        >
          <Icon name={anyExpanded ? "chevron-down" : "chevron-right"} size={14} />
          {anyExpanded ? t("list.collapseAll") : t("list.expandAll")}
        </button>

        <div className="view-toggle" role="group" aria-label={t("toolbar.viewCards")}>
          <button
            type="button"
            className="view-toggle__btn"
            aria-pressed={view === "cards"}
            title={t("toolbar.viewCards")}
            aria-label={t("toolbar.viewCards")}
            onClick={() => onViewChange("cards")}
          >
            <Icon name="cards" />
          </button>
          <button
            type="button"
            className="view-toggle__btn"
            aria-pressed={view === "list"}
            title={t("toolbar.viewList")}
            aria-label={t("toolbar.viewList")}
            onClick={() => onViewChange("list")}
          >
            <Icon name="list" />
          </button>
        </div>
      </div>
    </div>
  );
}
