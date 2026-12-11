import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import {
  groupVisible,
  type ProjectGroup,
} from "../lib/filtering";
import { describePort, describeTarget, summarizeForwards } from "../lib/forwards";
import { aliasFor } from "../lib/jumpHosts";
import { renderMsg } from "../i18n";
import { resolveHops, type JumpHost, type TunnelInfo } from "../types";
import Icon from "./Icon";
import LabelChip from "./LabelChip";
import ProjectGroupHeader from "./ProjectGroupHeader";
import StateDot from "./StateDot";

export interface TableActions {
  onConnect: (id: string) => void;
  onDisconnect: (id: string) => void;
  onOpenRowMenu: (id: string, anchor: DOMRect) => void;
}

interface Props {
  groups: ProjectGroup[];
  actions: TableActions;
  filtering: boolean;
  canDrag: boolean;
  collapsed: ReadonlySet<string>;
  dragKey: string | null;
  dropKey: string | null;
  menuTunnelId: string | null;
  jumpHostById: ReadonlyMap<string, JumpHost>;
  onToggleGroup: (key: string) => void;
  onDragStartGroup: (e: React.DragEvent, key: string) => void;
  onDragEndGroup: () => void;
  onDragOverGroup: (e: React.DragEvent, key: string) => void;
  onDropGroup: (e: React.DragEvent, key: string) => void;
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

export default function TunnelTable({
  groups,
  actions,
  filtering,
  canDrag,
  collapsed,
  dragKey,
  dropKey,
  menuTunnelId,
  jumpHostById,
  onToggleGroup,
  onDragStartGroup,
  onDragEndGroup,
  onDragOverGroup,
  onDropGroup,
  onBulk,
}: Props) {
  const { t } = useTranslation();

  const renderRow = (info: TunnelInfo, groupKey: string) => {
    const { config, state } = info;
    const hops = resolveHops(config);
    const labels = config.labels ?? [];
    const shownLabels = labels.slice(0, 2);
    const hiddenLabels = labels.length - shownLabels.length;
    const ports = summarizeForwards(config.forwards, 2, (f) => describePort(f, t));
    const targets = summarizeForwards(config.forwards, 2, (f) => describeTarget(f, t));
    const active = isActive(info);
    const via = aliasFor(config, jumpHostById);
    const hopText = hops
      .map((h) => `${h.user}@${h.host}${h.port !== 22 ? `:${h.port}` : ""}`)
      .join(" → ");

    return (
      <tr
        key={config.id}
        className="tunnel-row"
        onDragOver={(e) => onDragOverGroup(e, groupKey)}
        onDrop={(e) => onDropGroup(e, groupKey)}
      >
        <td className="col-state">
          <StateDot state={state} />
        </td>
        <td className="col-name">
          <div className="cell-name__title">{config.name}</div>
          {(config.environment || via || state.type === "Failed") && (
            <div className="cell-name__meta">
              {config.environment && (
                <span className="env-chip">{config.environment.toUpperCase()}</span>
              )}
              {via && (
                <span className="cell-name__via">
                  {t("list.viaJumpHost", { alias: via })}
                </span>
              )}
              {state.type === "Failed" && (
                <span className="cell-name__error">
                  {renderMsg(state.message)}
                </span>
              )}
            </div>
          )}
        </td>
        <td className="col-labels">
          {labels.length === 0 ? (
            <span className="cell-muted">—</span>
          ) : (
            <div className="cell-labels">
              {shownLabels.map((l) => (
                <LabelChip key={l} label={l} />
              ))}
              {hiddenLabels > 0 && (
                <span
                  className="cell-more"
                  title={labels.join(t("common.nameSeparator"))}
                >
                  +{hiddenLabels}
                </span>
              )}
            </div>
          )}
        </td>
        <td className="col-port">
          {ports.all.length === 0 ? (
            <span className="cell-muted">—</span>
          ) : (
            <div className="cell-lines">
              {ports.shown.map((line, i) => (
                <div key={i} className="cell-line cell-line--accent">
                  {line}
                </div>
              ))}
              {ports.hidden > 0 && (
                <span className="cell-more" title={ports.all.join("\n")}>
                  +{ports.hidden}
                </span>
              )}
            </div>
          )}
        </td>
        <td className="col-target">
          {targets.all.length === 0 ? (
            <span className="cell-muted">—</span>
          ) : (
            <div className="cell-lines">
              {targets.shown.map((line, i) => (
                <div key={i} className="cell-line" title={line}>
                  {line}
                </div>
              ))}
              {targets.hidden > 0 && (
                <span className="cell-more" title={targets.all.join("\n")}>
                  +{targets.hidden}
                </span>
              )}
            </div>
          )}
        </td>
        <td className="col-jump">
          {hops.length === 0 ? (
            <span className="cell-muted">—</span>
          ) : (
            <div className="cell-jump" title={hopText}>
              {hops.map((h, i) => (
                <span key={i}>
                  {i > 0 ? " → " : ""}
                  {h.user}@{h.host}
                  {h.port !== 22 ? `:${h.port}` : ""}
                </span>
              ))}
            </div>
          )}
        </td>
        <td className="col-actions">
          <button
            type="button"
            className={`btn btn--sm ${active ? "btn--ghost" : "btn--primary"}`}
            onClick={() =>
              active
                ? actions.onDisconnect(config.id)
                : actions.onConnect(config.id)
            }
          >
            {active ? t("action.disconnect") : t("action.connect")}
          </button>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            data-overlay-trigger="true"
            aria-haspopup="menu"
            aria-expanded={menuTunnelId === config.id}
            aria-label={t("card.more")}
            title={t("card.more")}
            onClick={(e) =>
              actions.onOpenRowMenu(
                config.id,
                e.currentTarget.getBoundingClientRect(),
              )
            }
          >
            <Icon name="more" />
          </button>
        </td>
      </tr>
    );
  };

  return (
    <table className="tunnel-table">
      <thead>
        <tr>
          {/* Compact layout hides this label visually (the column only holds a
              state dot); it stays in the accessibility tree as the column
              header. Keeping the text in DOM avoids dropping the header for
              screen readers. */}
          <th className="col-state">
            <span className="col-state__label">{t("table.state")}</span>
          </th>
          <th className="col-name">{t("table.name")}</th>
          <th className="col-labels">{t("table.labels")}</th>
          <th className="col-port">{t("table.listenPort")}</th>
          <th className="col-target">{t("table.target")}</th>
          <th className="col-jump">{t("table.jump")}</th>
          <th className="col-actions">{t("table.actions")}</th>
        </tr>
      </thead>
      <tbody>
        {groups.map((group) => {
          const visibility = groupVisible(
            group.items.length,
            filtering,
            collapsed,
            group.key,
          );
          if (!visibility.visible) return null;
          return (
            <Fragment key={group.key}>
              <tr className="group-row">
                <td colSpan={7}>
                  <ProjectGroupHeader
                    groupKey={group.key}
                    label={group.isUngrouped ? t("list.ungrouped") : group.key}
                    items={group.items}
                    collapsed={visibility.collapsed}
                    filtering={filtering}
                    canDrag={canDrag}
                    dragging={dragKey === group.key}
                    dropTarget={dropKey === group.key && dragKey !== group.key}
                    onToggle={() => onToggleGroup(group.key)}
                    onDragStart={(e) => onDragStartGroup(e, group.key)}
                    onDragEnd={onDragEndGroup}
                    onDragOver={(e) => onDragOverGroup(e, group.key)}
                    onDrop={(e) => onDropGroup(e, group.key)}
                    onBulk={onBulk}
                  />
                </td>
              </tr>
              {!visibility.collapsed &&
                group.items.map((info) => renderRow(info, group.key))}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}
