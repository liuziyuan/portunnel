import { useTranslation } from "react-i18next";
import { groupVisible, type ProjectGroup } from "../lib/filtering";
import type { JumpHost } from "../types";
import ProjectGroupHeader from "./ProjectGroupHeader";
import TunnelCard from "./TunnelCard";

interface Props {
  groups: ProjectGroup[];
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
  onConnect: (id: string) => void;
  onDisconnect: (id: string) => void;
  onOpenRowMenu: (id: string, anchor: DOMRect) => void;
}

export default function TunnelCards({
  groups,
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
  onConnect,
  onDisconnect,
  onOpenRowMenu,
}: Props) {
  const { t } = useTranslation();
  return (
    <div className="tunnel-groups">
      {groups.map((group) => {
        const visibility = groupVisible(
          group.items.length,
          filtering,
          collapsed,
          group.key,
        );
        if (!visibility.visible) return null;
        return (
          <section
            key={group.key}
            className="tunnel-group"
            onDragOver={(e) => onDragOverGroup(e, group.key)}
            onDrop={(e) => onDropGroup(e, group.key)}
          >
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
            {!visibility.collapsed && (
              <div className="card-grid">
                {group.items.map((info) => (
                  <TunnelCard
                    key={info.config.id}
                    info={info}
                    menuOpen={menuTunnelId === info.config.id}
                    jumpHostById={jumpHostById}
                    onConnect={onConnect}
                    onDisconnect={onDisconnect}
                    onOpenRowMenu={onOpenRowMenu}
                  />
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
