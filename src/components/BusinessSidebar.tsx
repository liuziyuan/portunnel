import { useTranslation } from "react-i18next";
import Icon from "./Icon";

export type BusinessPage = "tunnels" | "jumpHosts";

interface Props {
  page: BusinessPage;
  collapsed: boolean;
  onNavigate: (page: BusinessPage) => void;
  onToggle: () => void;
}

/**
 * Left business navigation (tunnels / jump hosts). Hidden entirely on the
 * settings page. Only business modules live here — never credential
 * placeholders. Icon-only when collapsed, with title + aria-label retained.
 */
export default function BusinessSidebar({
  page,
  collapsed,
  onNavigate,
  onToggle,
}: Props) {
  const { t } = useTranslation();
  const items: Array<{ key: BusinessPage; label: string; icon: "list" | "jump-host" }> = [
    { key: "tunnels", label: t("nav.tunnels"), icon: "list" },
    { key: "jumpHosts", label: t("nav.jumpHosts"), icon: "jump-host" },
  ];

  return (
    <aside
      className={`business-sidebar${collapsed ? " business-sidebar--collapsed" : ""}`}
      aria-label={t("nav.ariaLabel")}
    >
      <nav className="business-sidebar__items">
        {items.map((item) => (
          <button
            key={item.key}
            type="button"
            className="business-sidebar__item"
            aria-current={page === item.key ? "page" : undefined}
            aria-label={item.label}
            title={item.label}
            onClick={() => onNavigate(item.key)}
          >
            <Icon name={item.icon} size={17} />
            {!collapsed && <span className="business-sidebar__label">{item.label}</span>}
          </button>
        ))}
      </nav>
      <div className="business-sidebar__foot">
        <button
          type="button"
          className="icon-btn"
          onClick={onToggle}
          title={collapsed ? t("nav.expand") : t("nav.collapse")}
          aria-label={collapsed ? t("nav.expand") : t("nav.collapse")}
        >
          <Icon name={collapsed ? "chevron-right" : "chevron-left"} size={16} />
        </button>
      </div>
    </aside>
  );
}
