import { useTranslation } from "react-i18next";
import { describePort, describeTarget, summarizeForwards } from "../lib/forwards";
import { aliasFor } from "../lib/jumpHosts";
import { renderMsg } from "../i18n";
import { resolveHops, type JumpHost, type TunnelInfo } from "../types";
import Icon from "./Icon";
import LabelChip from "./LabelChip";
import StateDot from "./StateDot";

interface Props {
  info: TunnelInfo;
  onConnect: (id: string) => void;
  onDisconnect: (id: string) => void;
  onOpenRowMenu: (id: string, anchor: DOMRect) => void;
  menuOpen: boolean;
  jumpHostById: ReadonlyMap<string, JumpHost>;
}

function isActive(info: TunnelInfo): boolean {
  return (
    info.state.type === "Connected" ||
    info.state.type === "Connecting" ||
    info.state.type === "Reconnecting" ||
    info.state.type === "PasswordRequired"
  );
}

export default function TunnelCard({
  info,
  onConnect,
  onDisconnect,
  onOpenRowMenu,
  menuOpen,
  jumpHostById,
}: Props) {
  const { t } = useTranslation();
  const { config, state } = info;
  const hops = resolveHops(config);
  const labels = config.labels ?? [];
  const shownLabels = labels.slice(0, 3);
  const hiddenLabels = labels.length - shownLabels.length;
  const ports = summarizeForwards(config.forwards, 2, (f) => describePort(f, t));
  const targets = summarizeForwards(config.forwards, 2, (f) => describeTarget(f, t));
  const active = isActive(info);
  const failed = state.type === "Failed";
  const via = aliasFor(config, jumpHostById);
  const hopText = hops
    .map((h) => `${h.user}@${h.host}${h.port !== 22 ? `:${h.port}` : ""}`)
    .join(" → ");
  // Migration-generated aliases are "user@host", identical to the hop text;
  // showing both would print the same address twice.
  const showAlias = via !== null && via !== hopText;

  return (
    <article
      className={`tunnel-card${failed ? " tunnel-card--failed" : ""}`}
      data-state={state.type}
    >
      <div className="tunnel-card__head">
        <StateDot state={state} />
        <span className="tunnel-card__name" title={config.name}>
          {config.name}
        </span>
        {config.environment && (
          <span className="env-chip">{config.environment.toUpperCase()}</span>
        )}
        <button
          type="button"
          className="icon-btn icon-btn--sm tunnel-card__menu"
          data-overlay-trigger="true"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={t("card.more")}
          title={t("card.more")}
          onClick={(e) =>
            onOpenRowMenu(config.id, e.currentTarget.getBoundingClientRect())
          }
        >
          <Icon name="more" />
        </button>
      </div>

      <div className="tunnel-card__route">
        <div className="tunnel-card__route-row">
          <span className="tunnel-card__route-label">{t("table.listenPort")}</span>
          <span className="tunnel-card__route-value cell-line--accent">
            {ports.all.length === 0 ? "—" : ports.shown.join(" · ")}
            {ports.hidden > 0 && (
              <span className="cell-more" title={ports.all.join("\n")}>
                {" "}
                +{ports.hidden}
              </span>
            )}
          </span>
        </div>
        <div className="tunnel-card__route-row">
          <span className="tunnel-card__route-label">{t("table.target")}</span>
          <span className="tunnel-card__route-value">
            {targets.all.length === 0 ? "—" : targets.shown.join(" · ")}
            {targets.hidden > 0 && (
              <span className="cell-more" title={targets.all.join("\n")}>
                {" "}
                +{targets.hidden}
              </span>
            )}
          </span>
        </div>
        <div className="tunnel-card__route-row">
          <span className="tunnel-card__route-label">{t("table.jump")}</span>
          <span className="tunnel-card__route-value">
            {showAlias && <span className="tunnel-card__via">{via} · </span>}
            {hops.length === 0 ? "—" : hopText}
          </span>
        </div>
      </div>

      {labels.length > 0 && (
        <div className="tunnel-card__labels">
          {shownLabels.map((l) => (
            <LabelChip key={l} label={l} />
          ))}
          {hiddenLabels > 0 && (
            <span
              className="cell-more"
              title={labels.join(t("common.nameSeparator"))}
            >
              +{hiddenLabels}
            </span>
          )}
        </div>
      )}

      <div className="tunnel-card__foot">
        <div className="tunnel-card__status">
          <span className="tunnel-card__state-text">
            {t(`state.${state.type}`)}
          </span>
          {failed && (
            <span className="cell-name__error">{renderMsg(state.message)}</span>
          )}
        </div>
        <button
          type="button"
          className={`btn btn--sm ${active ? "btn--ghost" : "btn--primary"}`}
          onClick={() => (active ? onDisconnect(config.id) : onConnect(config.id))}
        >
          {active ? t("action.disconnect") : t("action.connect")}
        </button>
      </div>
    </article>
  );
}
