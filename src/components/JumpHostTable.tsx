import { useTranslation } from "react-i18next";
import { describePort, describeTarget, summarizeForwards } from "../lib/forwards";
import type { JumpHost, TunnelInfo } from "../types";
import Icon from "./Icon";

interface Props {
  jumpHosts: JumpHost[];
  tunnels: TunnelInfo[];
  usageById: Map<string, number>;
  /** Host whose ⋯ menu is currently open, for aria-expanded. */
  menuHostId: string | null;
  onEdit: (host: JumpHost) => void;
  onOpenRowMenu: (host: JumpHost, anchor: DOMRect) => void;
}

/**
 * Jump host library table. The usage column is always shown (0 included) and
 * exposes the affected tunnel list through its tooltip; edit stays inline and
 * the row ⋯ menu holds delete, disabled while any tunnel still references the
 * host. Usage is computed live, never persisted.
 */
export default function JumpHostTable({
  jumpHosts,
  tunnels,
  usageById,
  menuHostId,
  onEdit,
  onOpenRowMenu,
}: Props) {
  const { t } = useTranslation();

  const affectedText = (host: JumpHost): string => {
    const linked = tunnels.filter(
      (info) =>
        !info.config.jump_host_manual && info.config.jump_host_id === host.id,
    );
    const lines = linked.slice(0, 10).map((info) => {
      const ports = summarizeForwards(info.config.forwards, 1, (f) => describePort(f, t));
      const targets = summarizeForwards(info.config.forwards, 1, (f) => describeTarget(f, t));
      const summary = `${ports.shown[0] ?? "—"} → ${targets.shown[0] ?? "—"}`;
      return t("jumpHosts.affectedItem", { name: info.config.name, summary });
    });
    if (linked.length > lines.length) {
      lines.push(`+${linked.length - lines.length}`);
    }
    return lines.join("\n");
  };

  return (
    <table className="jump-host-table">
      <thead>
        <tr>
          <th className="jh-col-alias">{t("jumpHosts.colAlias")}</th>
          <th className="jh-col-address">{t("jumpHosts.colAddress")}</th>
          <th className="jh-col-identity">{t("jumpHosts.colIdentity")}</th>
          <th className="jh-col-usage">{t("jumpHosts.colUsage")}</th>
          <th className="jh-col-actions">{t("jumpHosts.colActions")}</th>
        </tr>
      </thead>
      <tbody>
        {jumpHosts.map((host) => {
          const usage = usageById.get(host.id) ?? 0;
          const affected = affectedText(host);
          return (
            <tr key={host.id}>
              <td className="jh-col-alias">
                <div className="jump-host-table__alias">{host.alias}</div>
                {host.note && (
                  <div className="jump-host-table__note">{host.note}</div>
                )}
              </td>
              <td className="jh-col-address">
                <span className="jump-host-table__address">
                  {host.user}@{host.host}
                  {host.port !== 22 ? `:${host.port}` : ""}
                </span>
              </td>
              <td className="jh-col-identity">
                {host.identity_file ? (
                  <span className="jump-host-table__identity" title={host.identity_file}>
                    {host.identity_file}
                  </span>
                ) : (
                  <span className="cell-muted">{t("jumpHosts.autoIdentity")}</span>
                )}
              </td>
              <td className="jh-col-usage">
                <span
                  className={`jump-host-table__usage${usage > 0 ? " jump-host-table__usage--active" : ""}`}
                  title={affected || t("jumpHosts.usageTooltip")}
                  aria-label={affected || t("jumpHosts.usageTooltip")}
                >
                  {t("jumpHosts.usageCount", { count: usage })}
                </span>
              </td>
              <td className="jh-col-actions">
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => onEdit(host)}
                >
                  {t("action.edit")}
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  data-overlay-trigger="true"
                  aria-haspopup="menu"
                  aria-expanded={menuHostId === host.id}
                  aria-label={t("card.more")}
                  title={t("card.more")}
                  onClick={(e) =>
                    onOpenRowMenu(host, e.currentTarget.getBoundingClientRect())
                  }
                >
                  <Icon name="more" />
                </button>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
