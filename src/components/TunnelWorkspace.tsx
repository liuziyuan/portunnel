import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  UNGROUPED_KEY,
  buildGroups,
  matchesTunnel,
  type TunnelFilter,
} from "../lib/filtering";
import type { ViewChoice } from "../lib/prefs";
import type { JumpHost, TunnelInfo } from "../types";
import EmptyState from "./EmptyState";
import ResultBar from "./ResultBar";
import TunnelCards from "./TunnelCards";
import TunnelTable from "./TunnelTable";

interface Props {
  tunnels: TunnelInfo[];
  groupOrder: string[];
  onGroupOrderChange: (order: string[]) => void;
  collapsedGroups: string[];
  onCollapsedChange: (groups: string[]) => void;
  filter: TunnelFilter;
  view: ViewChoice;
  menuTunnelId: string | null;
  onConnect: (id: string) => void;
  onDisconnect: (id: string) => void;
  onOpenRowMenu: (id: string, anchor: DOMRect) => void;
  onBulk: (action: "connect" | "disconnect", ids: string[]) => void;
  onAdd: () => void;
  /** Live jump host lookup for the weak "via alias" marker. */
  jumpHostById: ReadonlyMap<string, JumpHost>;
}

/**
 * Filtering, grouping, collapsing, drag-reorder and bulk orchestration shared
 * by both views. Overlay state lives in App; this component only reports
 * anchor rects upward.
 */
export default function TunnelWorkspace({
  tunnels,
  groupOrder,
  onGroupOrderChange,
  collapsedGroups,
  onCollapsedChange,
  filter,
  view,
  menuTunnelId,
  onConnect,
  onDisconnect,
  onOpenRowMenu,
  onBulk,
  onAdd,
  jumpHostById,
}: Props) {
  const { t } = useTranslation();
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);

  const filtering =
    filter.query.trim() !== "" ||
    filter.state !== "all" ||
    filter.labels.length > 0;

  const filtered = useMemo(
    () => tunnels.filter((info) => matchesTunnel(info, filter)),
    // filter is rebuilt by App only when one of its fields changes.
    [tunnels, filter],
  );
  const groups = useMemo(
    () =>
      // The list keeps the state-first order; cards stay in name order so
      // connecting a tunnel never makes the grid jump around.
      buildGroups(filtered, groupOrder, view === "list" ? "state" : "name"),
    [filtered, groupOrder, view],
  );
  const collapsed = useMemo(() => new Set(collapsedGroups), [collapsedGroups]);
  const canDrag = !filtering;

  useEffect(() => {
    if (filtering) {
      setDragKey(null);
      setDropKey(null);
    }
  }, [filtering]);

  const toggleGroup = (key: string) => {
    if (filtering) return; // forced expansion: don't touch persisted state
    const next = new Set(collapsedGroups);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    onCollapsedChange(Array.from(next));
  };

  const handleDrop = (targetKey: string) => {
    if (!canDrag || !dragKey || dragKey === targetKey) return;
    const keys = groups.map((g) => g.key);
    const from = keys.indexOf(dragKey);
    if (from === -1) return;
    keys.splice(from, 1);
    const to = keys.indexOf(targetKey);
    keys.splice(to === -1 ? keys.length : to, 0, dragKey);
    onGroupOrderChange(keys.filter((k) => k !== UNGROUPED_KEY));
  };

  const onDragStartGroup = (e: React.DragEvent, key: string) => {
    if (!canDrag) return;
    setDragKey(key);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", key);
  };

  const onDragOverGroup = (e: React.DragEvent, key: string) => {
    if (!canDrag || !dragKey || dragKey === key) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    setDropKey(key);
  };

  const onDropGroup = (e: React.DragEvent, key: string) => {
    e.preventDefault();
    e.stopPropagation();
    handleDrop(key);
    setDropKey(null);
  };

  const onDragEndGroup = () => {
    setDragKey(null);
    setDropKey(null);
  };

  const bulk = (action: "connect" | "disconnect", items: TunnelInfo[]) =>
    onBulk(
      action,
      items.map((info) => info.config.id),
    );

  if (tunnels.length === 0) {
    return <EmptyState onAdd={onAdd} />;
  }

  if (filtered.length === 0) {
    return <div className="no-match">{t("list.noMatch")}</div>;
  }

  const shared = {
    groups,
    filtering,
    canDrag,
    collapsed,
    dragKey,
    dropKey,
    menuTunnelId,
    onToggleGroup: toggleGroup,
    onDragStartGroup,
    onDragEndGroup,
    onDragOverGroup,
    onDropGroup,
    onBulk: (action: "connect" | "disconnect", ids: string[]) =>
      onBulk(action, ids),
    jumpHostById,
  };

  return (
    <div className="workspace">
      {filtering && (
        <ResultBar
          count={filtered.length}
          onConnectAll={() => bulk("connect", filtered)}
          onDisconnectAll={() => bulk("disconnect", filtered)}
        />
      )}
      {view === "list" ? (
        <TunnelTable
          {...shared}
          actions={{
            onConnect,
            onDisconnect,
            onOpenRowMenu,
          }}
        />
      ) : (
        <TunnelCards
          {...shared}
          onConnect={onConnect}
          onDisconnect={onDisconnect}
          onOpenRowMenu={onOpenRowMenu}
        />
      )}
    </div>
  );
}
