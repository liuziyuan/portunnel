import { useTranslation } from "react-i18next";
import type { DownloadProgress } from "../api";
import type { UpdatePhase } from "../updater";

interface Props {
  version: string;
  phase: UpdatePhase;
  progress: DownloadProgress;
  onInstall: () => void;
  onPostpone: () => void;
  onOpenInstallGuide: () => void;
}

// Blue — an available update is an offer, not a failure; deliberately outside
// the banner system's error/warn/success color semantics. Visual family with
// the feedback banners: same paddings, full-width pinned row.
const BLUE_BG = "var(--accent-soft)";
const BLUE_BORDER = "var(--accent)";
const BLUE_FG = "var(--accent)";

const linkBtn: React.CSSProperties = {
  background: "none",
  border: "none",
  color: BLUE_FG,
  textDecoration: "underline",
  cursor: "pointer",
  fontSize: 12,
  padding: 0,
};

const ghostBtn: React.CSSProperties = {
  padding: "5px 12px",
  backgroundColor: "transparent",
  color: BLUE_FG,
  border: `1px solid ${BLUE_BORDER}`,
  borderRadius: 6,
  cursor: "pointer",
  fontSize: 12,
};

const primaryBtn: React.CSSProperties = {
  padding: "5px 14px",
  backgroundColor: "var(--accent)",
  color: "var(--on-accent)",
  border: "none",
  borderRadius: 6,
  cursor: "pointer",
  fontSize: 12,
  fontWeight: 600,
};

/**
 * The pinned update bar (提案-自动更新.md §3.2): shows a found version with
 * 立即升级/稍后, then live download progress, then the installing note.
 * Pure presentational — failures surface through the hook's notify banners.
 */
export default function UpdateBar({
  version,
  phase,
  progress,
  onInstall,
  onPostpone,
  onOpenInstallGuide,
}: Props) {
  const { t } = useTranslation();
  return (
    <div
      style={{
        flexShrink: 0,
        backgroundColor: BLUE_BG,
        borderBottom: `1px solid ${BLUE_BORDER}`,
        padding: "10px 24px",
        fontSize: 13,
        color: BLUE_FG,
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        gap: 12,
      }}
    >
      {phase === "available" && (
        <>
          <span>
            ⬆ {t("update.newVersion", { version })} · {t("update.restartNote")}
          </span>
          <span style={{ display: "flex", alignItems: "center", gap: 14, flexShrink: 0 }}>
            <button onClick={onOpenInstallGuide} style={linkBtn}>
              {t("update.blockedQuestion")}
            </button>
            <button onClick={onPostpone} style={ghostBtn}>
              {t("update.later")}
            </button>
            <button onClick={onInstall} style={primaryBtn}>
              {t("update.installNow")}
            </button>
          </span>
        </>
      )}
      {phase === "downloading" && (
        <div style={{ flex: 1, minWidth: 200 }}>
          <span>
            {progress.percent != null
              ? t("update.downloading", { percent: progress.percent })
              : t("update.downloadingUnknown", { mb: progress.downloadedMb })}
          </span>
          {progress.percent != null && (
            <div
              style={{
                marginTop: 6,
                height: 2,
                backgroundColor: "var(--progress-track)",
                borderRadius: 1,
              }}
            >
              <div
                style={{
                  width: `${progress.percent}%`,
                  height: "100%",
                  backgroundColor: BLUE_BORDER,
                  transition: "width 0.2s ease",
                }}
              />
            </div>
          )}
        </div>
      )}
      {phase === "installing" && <span>{t("update.installing")}</span>}
    </div>
  );
}
