import { useTranslation } from "react-i18next";
import { renderMsg } from "../i18n";
import type { TunnelState } from "../types";

interface Props {
  state: TunnelState;
}

/**
 * State indicator: shape + color + accessible text (R10.5), never color alone.
 * Connecting/Reconnecting/PasswordRequired breathe unless reduced motion is on.
 */
export default function StateDot({ state }: Props) {
  const { t } = useTranslation();
  const pulse =
    state.type === "Connecting" ||
    state.type === "Reconnecting" ||
    state.type === "PasswordRequired";
  const label =
    state.type === "Failed"
      ? t("state.failedTooltip", { reason: renderMsg(state.message) })
      : t(`state.${state.type}`);

  return (
    <span className="state-dot-wrap" title={label}>
      <span
        className={`state-dot${pulse ? " state-dot--pulse" : ""}`}
        data-state={state.type}
        role="img"
        aria-label={label}
      />
      <span className="sr-only">{label}</span>
    </span>
  );
}
