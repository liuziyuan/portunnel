import { useTranslation } from "react-i18next";
import { healthSegments } from "../lib/filtering";
import { labelColorVar } from "../lib/labels";
import type { TunnelInfo } from "../types";
import Icon from "./Icon";

interface Props {
  groupKey: string;
  label: string;
  isUngrouped: boolean;
  items: TunnelInfo[];
  collapsed: boolean;
  filtering: boolean;
  canDrag: boolean;
  dragging: boolean;
  dropTarget: boolean;
  onToggle: () => void;
  onDragStart: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  onBulk: (action: "connect" | "disconnect", ids: string[]) => void;
}

function isActive(info: TunnelInfo): boolean {
  return (
    info.state.type === "Connected" ||
    info.state.type === "Connecting" ||
    info.state.type === "Reconnecting" ||
    info.state.type === "PasswordRequired"
  );
}

/**
 * Group header shared by both views (R4.2/R4.6): drag handle, collapse arrow,
 * project dot + name, connected summary, failed/connecting counts, a 56×5
 * status-aggregated health bar, and a scoped bulk button.
 */
export default function ProjectGroupHeader({
  groupKey,
  label,
  isUngrouped,
  items,
  collapsed,
  filtering,
  canDrag,
  dragging,
  dropTarget,
  onToggle,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
  onBulk,
}: Props) {
  const { t } = useTranslation();
  const connected = items.filter((t) => t.state.type === "Connected").length;
  const failed = items.filter((t) => t.state.type === "Failed").length;
  const connecting = items.filter(
    (t) =>
      t.state.type === "Connecting" ||
      t.state.type === "Reconnecting" ||
      t.state.type === "PasswordRequired",
  ).length;
  const segments = healthSegments(items);
  const hasActive = items.some(isActive);
  const action: "connect" | "disconnect" = hasActive ? "disconnect" : "connect";
  const healthTitle = t("group.healthTooltip", {
    summary: segments
      .map((s) => `${t(`filter.${s.bucket}`)} ${s.count}`)
      .join(t("common.nameSeparator")),
  });

  return (
    <div
      className={`group-header${dragging ? " group-header--dragging" : ""}${
        dropTarget ? " group-header--drop" : ""
      }`}
      onClick={onToggle}
      onDragOver={onDragOver}
      onDrop={onDrop}
      data-group-key={groupKey}
    >
      <span
        className="group-header__drag"
        draggable={canDrag}
        onClick={(e) => e.stopPropagation()}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        title={canDrag ? t("list.dragHint") : t("list.dragDisabledHint")}
        aria-disabled={!canDrag}
        aria-label={t("list.dragHint")}
      >
        <Icon name="drag" size={14} />
      </span>

      <button
        type="button"
        className="group-header__collapse"
        onClick={(e) => {
          e.stopPropagation();
          onToggle();
        }}
        aria-expanded={!collapsed}
        aria-label={collapsed ? t("group.expand") : t("group.collapse")}
        title={collapsed ? t("group.expand") : t("group.collapse")}
      >
        <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={13} />
      </button>

      <span
        className="group-header__dot"
        style={
          isUngrouped
            ? { backgroundColor: "var(--faint)" }
            : { backgroundColor: labelColorVar(groupKey) }
        }
        aria-hidden="true"
      />
      <span className="group-header__name">{label}</span>

      <span className="group-header__summary">
        {t("group.summary", { connected, total: items.length })}
      </span>
      {failed > 0 && (
        <span className="group-header__count group-header__count--danger">
          {t("group.failedCount", { count: failed })}
        </span>
      )}
      {connecting > 0 && (
        <span className="group-header__count group-header__count--warn">
          {t("group.connectingCount", { count: connecting })}
        </span>
      )}

      <span className="group-header__health" title={healthTitle} aria-hidden="true">
        {segments.map((seg) => (
          <span
            key={seg.bucket}
            className={`group-header__health-seg group-header__health-seg--${seg.bucket}`}
            style={{ flexGrow: seg.count }}
          />
        ))}
      </span>

      <span className="group-header__spacer" />

      <button
        type="button"
        className="btn btn--ghost btn--sm"
        onClick={(e) => {
          e.stopPropagation();
          onBulk(action, items.map((t) => t.config.id));
        }}
      >
        {action === "disconnect"
          ? t("group.batchDisconnect")
          : t("group.batchConnect")}
      </button>

      {filtering && (
        <span className="group-header__filter-note" title={t("list.dragDisabledHint")}>
          {t("group.filtering")}
        </span>
      )}
    </div>
  );
}
