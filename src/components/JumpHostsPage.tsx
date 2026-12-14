import { useTranslation } from "react-i18next";
import type { JumpHost, JumpTestState, TunnelInfo } from "../types";
import type { JumpTestMode } from "../types";
import Icon from "./Icon";
import JumpHostTable from "./JumpHostTable";

interface Props {
  jumpHosts: JumpHost[];
  tunnels: TunnelInfo[];
  usageById: Map<string, number>;
  /** Per-host last-test state (in-memory, B3); drives the test column. */
  jumpTestStates: Map<string, JumpTestState>;
  /** Soft mutex (B5.3): any running test or open password modal disables
   * every test entry. */
  testEntryDisabled: boolean;
  menuHostId: string | null;
  onEdit: (host: JumpHost) => void;
  onOpenRowMenu: (host: JumpHost, anchor: DOMRect) => void;
  onTest: (host: JumpHost, mode: JumpTestMode) => void;
  onCancelTest: (hostId: string) => void;
  onAdd: () => void;
}

/** Full-page jump host business page: sticky head + library table. */
export default function JumpHostsPage({
  jumpHosts,
  tunnels,
  usageById,
  jumpTestStates,
  testEntryDisabled,
  menuHostId,
  onEdit,
  onOpenRowMenu,
  onTest,
  onCancelTest,
  onAdd,
}: Props) {
  const { t } = useTranslation();
  return (
    <div className="business-page">
      <div className="business-head">
        <div className="business-head__text">
          <h1 className="business-head__title">{t("jumpHosts.title")}</h1>
          <p className="business-head__desc">{t("jumpHosts.description")}</p>
        </div>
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
            jumpTestStates={jumpTestStates}
            testEntryDisabled={testEntryDisabled}
            menuHostId={menuHostId}
            onEdit={onEdit}
            onOpenRowMenu={onOpenRowMenu}
            onTest={onTest}
            onCancelTest={onCancelTest}
          />
        )}
      </div>
    </div>
  );
}
