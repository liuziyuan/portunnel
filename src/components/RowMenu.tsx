import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

interface Props {
  /** Identity of the tunnel this menu belongs to; a change resets confirm. */
  tunnelId: string;
  tunnelName: string;
  onReconnect: () => void;
  onEdit: () => void;
  onDelete: () => void;
  /** Called after a successful action so App can close the overlay. */
  onClose: () => void;
}

/**
 * Shared row/card ⋯ menu (R6.7/R6.9): reconnect / edit / delete with a
 * two-step delete. Positioned by FloatingLayer; one overlay at a time in App.
 */
export default function RowMenu({
  tunnelId,
  tunnelName,
  onReconnect,
  onEdit,
  onDelete,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);

  // Second safety net beside App's key={tunnelId}: switching menus must never
  // carry a pending "confirm delete" into another tunnel (M1).
  useEffect(() => {
    setConfirming(false);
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
        className={`row-menu__item row-menu__item--danger${
          confirming ? " row-menu__item--confirm" : ""
        }`}
        onClick={() => {
          if (!confirming) {
            setConfirming(true);
            return;
          }
          onDelete();
          onClose();
        }}
        onBlur={() => setConfirming(false)}
      >
        {confirming ? t("card.confirmDelete") : t("card.delete")}
      </button>
      {confirming && (
        <button
          type="button"
          role="menuitem"
          className="row-menu__item row-menu__item--muted"
          onClick={() => setConfirming(false)}
        >
          {t("card.cancel")}
        </button>
      )}
    </div>
  );
}
