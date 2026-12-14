import { useTranslation } from "react-i18next";
import { describePort, describeTarget, summarizeForwards } from "../lib/forwards";
import { testAdviceKey } from "../lib/authorizedKeys";
import { renderMsg } from "../i18n";
import type { JumpHost, JumpTestMode, JumpTestState, TunnelInfo } from "../types";
import Icon from "./Icon";

interface Props {
  jumpHosts: JumpHost[];
  tunnels: TunnelInfo[];
  usageById: Map<string, number>;
  /** Per-host last-test state (in-memory, B3); drives the test column. */
  jumpTestStates: Map<string, JumpTestState>;
  /** Soft mutex (B5.3) — disables the test entry while anything is running
   * or a password modal is up. Cancel stays reachable while running. */
  testEntryDisabled: boolean;
  /** Host whose ⋯ menu is currently open, for aria-expanded. */
  menuHostId: string | null;
  onEdit: (host: JumpHost) => void;
  onOpenRowMenu: (host: JumpHost, anchor: DOMRect) => void;
  onTest: (host: JumpHost, mode: JumpTestMode) => void;
  onCancelTest: (hostId: string) => void;
}

/**
 * Jump host library table. The usage column is always shown (0 included) and
 * exposes the affected tunnel list through its tooltip; edit stays inline and
 * the row ⋯ menu holds delete, disabled while any tunnel still references the
 * host. Usage is computed live, never persisted. The test column shows the
 * four-state badge (B3.1); while running the badge becomes the cancel entry
 * (H5) and stays enabled — cancel must always be reachable.
 */
export default function JumpHostTable({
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

  const testBadge = (host: JumpHost) => {
    const state = jumpTestStates.get(host.id);
    const status = state?.status ?? "idle";
    if (status === "running") {
      return (
        <span className="jump-host-table__test-badge jump-host-table__test-badge--running">
          {t("jumpHosts.test.running")}
        </span>
      );
    }
    if (status === "verified") {
      return (
        <span className="jump-host-table__test-badge jump-host-table__test-badge--ok">
          {t("jumpHosts.test.verified")}
        </span>
      );
    }
    if (status === "failed" && state) {
      const reason = state.message ? renderMsg(state.message) : "";
      const advice = t(testAdviceKey(state.kind ?? "failed"));
      const detail = [reason, advice].filter(Boolean).join(" · ");
      return (
        <span
          className="jump-host-table__test-badge jump-host-table__test-badge--danger"
          title={detail}
          aria-label={`${t("jumpHosts.test.failed")}: ${detail}`}
        >
          {t("jumpHosts.test.failed")}
        </span>
      );
    }
    return (
      <span className="jump-host-table__test-badge jump-host-table__test-badge--idle">
        {t("jumpHosts.test.untested")}
      </span>
    );
  };

  return (
    <table className="jump-host-table">
      <thead>
        <tr>
          <th className="jh-col-alias">{t("jumpHosts.colAlias")}</th>
          <th className="jh-col-address">{t("jumpHosts.colAddress")}</th>
          <th className="jh-col-identity">{t("jumpHosts.colIdentity")}</th>
          <th className="jh-col-usage">{t("jumpHosts.colUsage")}</th>
          <th className="jh-col-test">{t("jumpHosts.test.col")}</th>
          <th className="jh-col-actions">{t("jumpHosts.colActions")}</th>
        </tr>
      </thead>
      <tbody>
        {jumpHosts.map((host) => {
          const usage = usageById.get(host.id) ?? 0;
          const affected = affectedText(host);
          const running = jumpTestStates.get(host.id)?.status === "running";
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
              <td className="jh-col-test">{testBadge(host)}</td>
              <td className="jh-col-actions">
                {/* H5: the cancel entry must stay reachable — while running
                    this becomes Cancel and is never disabled by the soft
                    mutex (only a running test makes it cancel). */}
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={!running && testEntryDisabled}
                  title={
                    running
                      ? undefined
                      : testEntryDisabled
                        ? t("jumpHosts.test.disabledHint")
                        : (jumpTestStates.get(host.id)?.status ?? "idle") !== "idle"
                          ? t("jumpHosts.test.retestHint")
                          : undefined
                  }
                  onClick={() =>
                    running ? onCancelTest(host.id) : onTest(host, "verify")
                  }
                >
                  {running ? t("jumpHosts.test.cancel") : t("jumpHosts.test.run")}
                </button>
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
