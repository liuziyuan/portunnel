import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

interface Props {
  /** Identity of the tunnel this menu belongs to; a change resets confirm. */
  tunnelId: string;
  tunnelName: string;
  onReconnect: () => void;
  /** Present only for Failed tunnels: the main button shows Connect there, so
   * the menu is the single-tunnel way back to Disconnected. */
  onDisconnect?: () => void;
  onEdit: () => void;
  /** Open the tunnel editor in duplicate mode (prefilled copy of this row). */
  onDuplicate: () => void;
  onDelete: () => void;
  onClearPassword: () => void;
  /** Called after a successful action so App can close the overlay. */
  onClose: () => void;
}

/**
 * Shared row/card ⋯ menu (R6.7/R6.9): reconnect / edit / duplicate / clear
 * saved password / delete with a two-step confirmation on each destructive
 * action. Duplicate, like edit, fires immediately — no confirmation.
 * Positioned by FloatingLayer; one overlay at a time in App.
 */
export default function RowMenu({
  tunnelId,
  tunnelName,
  onReconnect,
  onDisconnect,
  onEdit,
  onDuplicate,
  onDelete,
  onClearPassword,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState<null | "delete" | "clear">(null);

  // Second safety net beside App's key={tunnelId}: switching menus must never
  // carry a pending confirmation into another tunnel (M1).
  useEffect(() => {
    setConfirming(null);
  }, [tunnelId]);

  return (
    <div className="row-menu" role="menu" aria-label={tunnelName}>
      <button
        type="button"
        role="menuitem"
        className="row-menu__item"
        onClick={() => {
          onReconnect();
          onClose();
        }}
      >
        {t("card.reconnect")}
      </button>
      {onDisconnect && (
        <button
          type="button"
          role="menuitem"
          className="row-menu__item"
          onClick={() => {
            onDisconnect();
            onClose();
          }}
        >
          {t("card.disconnect")}
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        className="row-menu__item"
        onClick={() => {
          onEdit();
          onClose();
        }}
      >
        {t("card.edit")}
      </button>
      <button
        type="button"
        role="menuitem"
        className="row-menu__item"
        onClick={() => {
          onDuplicate();
          onClose();
        }}
      >
        {t("card.duplicate")}
      </button>
      <button
        type="button"
        role="menuitem"
        className={`row-menu__item${
          confirming === "clear" ? " row-menu__item--confirm" : ""
        }`}
        onClick={() => {
          if (confirming !== "clear") {
            setConfirming("clear");
            return;
          }
          onClearPassword();
          onClose();
        }}
        onBlur={() => setConfirming(null)}
      >
        {confirming === "clear"
          ? t("card.confirmClearPassword")
          : t("card.clearPassword")}
      </button>
      <button
        type="button"
        role="menuitem"
        className={`row-menu__item row-menu__item--danger${
          confirming === "delete" ? " row-menu__item--confirm" : ""
        }`}
        onClick={() => {
          if (confirming !== "delete") {
            setConfirming("delete");
            return;
          }
          onDelete();
          onClose();
        }}
        onBlur={() => setConfirming(null)}
      >
        {confirming === "delete" ? t("card.confirmDelete") : t("card.delete")}
      </button>
      {confirming !== null && (
        <button
          type="button"
          role="menuitem"
          className="row-menu__item row-menu__item--muted"
          onClick={() => setConfirming(null)}
        >
          {t("card.cancel")}
        </button>
      )}
    </div>
  );
}
