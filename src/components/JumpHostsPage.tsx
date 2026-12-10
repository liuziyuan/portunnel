import { useTranslation } from "react-i18next";
import type { JumpHost, TunnelInfo } from "../types";
import Icon from "./Icon";
import JumpHostTable from "./JumpHostTable";

interface Props {
  jumpHosts: JumpHost[];
  tunnels: TunnelInfo[];
  usageById: Map<string, number>;
  onAdd: () => void;
  onEdit: (host: JumpHost) => void;
  onDelete: (host: JumpHost) => void;
}

/** Full-page jump host business page: sticky head + library table. */
export default function JumpHostsPage({
  jumpHosts,
  tunnels,
  usageById,
  onAdd,
  onEdit,
  onDelete,
}: Props) {
  const { t } = useTranslation();
  return (
    <div className="business-page">
      <div className="business-head">
        <div className="business-head__text">
          <h1 className="business-head__title">{t("jumpHosts.title")}</h1>
          <p className="business-head__desc">{t("jumpHosts.description")}</p>
        </div>
        <button type="button" className="btn btn--primary" onClick={onAdd}>
          <Icon name="plus" size={15} />
          {t("jumpHosts.add")}
        </button>
      </div>
      <div className="business-body">
        {jumpHosts.length === 0 ? (
          <div className="empty-state">
            <Icon name="jump-host" size={48} />
            <p className="empty-state__title">{t("jumpHosts.emptyTitle")}</p>
            <button type="button" className="btn btn--primary" onClick={onAdd}>
              <Icon name="plus" size={14} />
              {t("jumpHosts.add")}
            </button>
            <p className="empty-state__hint">{t("jumpHosts.emptyHint")}</p>
          </div>
        ) : (
          <JumpHostTable
            jumpHosts={jumpHosts}
            tunnels={tunnels}
            usageById={usageById}
            onEdit={onEdit}
            onDelete={onDelete}
          />
        )}
      </div>
    </div>
  );
}
