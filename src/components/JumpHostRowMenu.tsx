import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { jumpHasSavedPassword } from "../api";
import type { JumpHost } from "../types";

interface Props {
  host: JumpHost;
  /** Number of tunnels referencing this jump host; blocks delete while > 0. */
  usage: number;
  /** Soft mutex (B5.3): "manage keys" is disabled while any test runs or a
   * password modal is up. */
  testEntryDisabled: boolean;
  onCopySsh: () => void;
  onManageKeys: () => void;
  onClearPassword: () => void;
  onDelete: (host: JumpHost) => void;
  onClose: () => void;
}

/**
 * Jump host row ⋯ menu: copy-ssh / manage-keys / clear-saved-password /
 * delete (order per B7/B9.1/B8.1 — delete stays last). Clear-password uses an
 * in-menu two-step confirmation (one-line confirm + buttons) and is disabled
 * when the keychain has no saved password for this host (B8.2, checked when
 * the menu opens). Edit stays inline in the table.
 */
export default function JumpHostRowMenu({
  host,
  usage,
  testEntryDisabled,
  onCopySsh,
  onManageKeys,
  onClearPassword,
  onDelete,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [hasSavedPassword, setHasSavedPassword] = useState<boolean | null>(null);

  // B8.2: the disabled state of "clear saved password" needs a keychain
  // lookup when the menu opens; null = still checking (item stays disabled).
  useEffect(() => {
    let cancelled = false;
    jumpHasSavedPassword(host.id)
      .then((has) => {
        if (!cancelled) setHasSavedPassword(has);
      })
      .catch(() => {
        if (!cancelled) setHasSavedPassword(false);
      });
    return () => {
      cancelled = true;
    };
  }, [host.id]);

  if (confirmingClear) {
    return (
      <div className="row-menu row-menu--confirm" role="menu" aria-label={host.alias}>
        <p className="row-menu__confirm-text">
          {t("jumpHosts.menu.clearConfirm", { alias: host.alias })}
        </p>
        <div className="row-menu__confirm-actions">
          <button
            type="button"
            role="menuitem"
            className="row-menu__item"
            onClick={onClose}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            role="menuitem"
            className="row-menu__item row-menu__item--danger"
            onClick={() => {
              onClearPassword();
              onClose();
            }}
          >
            {t("jumpHosts.menu.clearPassword")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="row-menu" role="menu" aria-label={host.alias}>
      <button
        type="button"
        role="menuitem"
        className="row-menu__item"
        onClick={() => {
          onCopySsh();
          onClose();
        }}
      >
        {t("jumpHosts.menu.copySsh")}
      </button>
      <button
        type="button"
        role="menuitem"
        className="row-menu__item"
        disabled={testEntryDisabled}
        title={testEntryDisabled ? t("jumpHosts.test.disabledHint") : undefined}
        onClick={() => {
          onManageKeys();
          onClose();
        }}
      >
        {t("jumpHosts.menu.manageKeys")}
      </button>
      <button
        type="button"
        role="menuitem"
        className="row-menu__item"
        disabled={hasSavedPassword !== true}
        title={
          hasSavedPassword === false
            ? t("jumpHosts.menu.clearPasswordDisabled")
            : undefined
        }
        onClick={() => setConfirmingClear(true)}
      >
        {t("jumpHosts.menu.clearPassword")}
      </button>
      <button
        type="button"
        role="menuitem"
        className="row-menu__item row-menu__item--danger"
        disabled={usage > 0}
        title={
          usage > 0
            ? t("jumpHosts.deleteBlockedHint", { count: usage })
            : undefined
        }
        onClick={() => {
          onDelete(host);
          onClose();
        }}
      >
        {t("action.delete")}
      </button>
    </div>
  );
}
