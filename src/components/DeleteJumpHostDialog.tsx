import { useState } from "react";
import { useTranslation } from "react-i18next";
import { deleteJumpHost } from "../api";
import type { Notify } from "../App";
import i18n, { renderMsg, toMessage } from "../i18n";
import { describePort, describeTarget, summarizeForwards } from "../lib/forwards";
import type { JumpHost, TunnelInfo } from "../types";
import Overlay from "./Overlay";

interface Props {
  host: JumpHost;
  usage: number;
  tunnels: TunnelInfo[];
  notify: Notify;
  onClose: () => void;
  onDeleted: () => void;
}

/**
 * Delete protection dialog (B3.2/B3.3/B10.5). Referenced hosts show the
 * affected tunnels and only a close action; unreferenced hosts get a plain
 * two-step confirmation. A race that makes the backend reject the delete
 * switches this dialog to the blocked view instead of failing silently.
 */
export default function DeleteJumpHostDialog({
  host,
  usage,
  tunnels,
  notify,
  onClose,
  onDeleted,
}: Props) {
  const { t } = useTranslation();
  const [blockedCount, setBlockedCount] = useState(usage);
  const [deleting, setDeleting] = useState(false);

  const affected = tunnels.filter(
    (info) => !info.config.jump_host_manual && info.config.jump_host_id === host.id,
  );

  const handleDelete = async (): Promise<void> => {
    if (deleting) return;
    setDeleting(true);
    try {
      await deleteJumpHost(host.id);
      onDeleted();
      onClose();
    } catch (e) {
      const message = toMessage(e);
      if (message.code === "jumpHostInUse") {
        const count = Number(message.params?.count ?? 0);
        setBlockedCount(count);
      } else {
        notify(
          "error",
          i18n.t("jumpHosts.deleteFailed", { detail: renderMsg(message) }),
        );
      }
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Overlay onClose={onClose}>
      <div className="jump-host-delete">
        {blockedCount > 0 ? (
          <>
            <h2 className="jump-host-editor__title">{t("jumpHosts.deleteBlocked")}</h2>
            <p className="jump-host-delete__hint">
              {t("jumpHosts.deleteBlockedHint", { count: blockedCount })}
            </p>
            <div className="jump-host-delete__affected">
              <div className="jump-host-delete__affected-title">
                {t("jumpHosts.affectedTitle")}
              </div>
              {affected.slice(0, 10).map((info) => {
                const ports = summarizeForwards(info.config.forwards, 1, (f) =>
                  describePort(f, t),
                );
                const targets = summarizeForwards(info.config.forwards, 1, (f) =>
                  describeTarget(f, t),
                );
                return (
                  <div key={info.config.id} className="jump-host-delete__item">
                    {t("jumpHosts.affectedItem", {
                      name: info.config.name,
                      summary: `${ports.shown[0] ?? "—"} → ${targets.shown[0] ?? "—"}`,
                    })}
                  </div>
                );
              })}
              {affected.length > 10 && (
                <div className="jump-host-delete__item">+{affected.length - 10}</div>
              )}
            </div>
            <div className="jump-host-editor__actions">
              <button type="button" className="btn btn--primary" onClick={onClose}>
                {t("common.confirm")}
              </button>
            </div>
          </>
        ) : (
          <>
            <h2 className="jump-host-editor__title">{t("jumpHosts.deleteTitle")}</h2>
            <p className="jump-host-delete__hint">
              {t("jumpHosts.deleteConfirm", { alias: host.alias })}
            </p>
            <div className="jump-host-editor__actions">
              <button type="button" className="btn btn--ghost" onClick={onClose}>
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="btn btn--primary btn--danger"
                disabled={deleting}
                onClick={handleDelete}
              >
                {deleting ? t("common.saving") : t("common.delete")}
              </button>
            </div>
          </>
        )}
      </div>
    </Overlay>
  );
}
