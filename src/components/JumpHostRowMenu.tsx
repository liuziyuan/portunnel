import { useTranslation } from "react-i18next";
import type { JumpHost } from "../types";

interface Props {
  host: JumpHost;
  /** Number of tunnels referencing this jump host; blocks delete while > 0. */
  usage: number;
  onEdit: (host: JumpHost) => void;
  onDelete: (host: JumpHost) => void;
  onClose: () => void;
}

/**
 * Jump host row ⋯ menu, mirroring the tunnel RowMenu's visual language.
 * Delete opens DeleteJumpHostDialog (which lists affected tunnels), so this
 * menu only needs the "still referenced" disabled state, not a second step.
 */
export default function JumpHostRowMenu({
  host,
  usage,
  onEdit,
  onDelete,
  onClose,
}: Props) {
  const { t } = useTranslation();
  return (
    <div className="row-menu" role="menu" aria-label={host.alias}>
      <button
        type="button"
        role="menuitem"
        className="row-menu__item"
        onClick={() => {
          onEdit(host);
          onClose();
        }}
      >
        {t("action.edit")}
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
