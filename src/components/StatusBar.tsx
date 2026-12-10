import { useTranslation } from "react-i18next";
import { shortcutModifier } from "../platform";

interface Props {
  projectCount: number;
  tunnelCount: number;
  connectedCount: number;
}

/** 30px footer with the counts summary and shortcut hints (R2.4). */
export default function StatusBar({
  projectCount,
  tunnelCount,
  connectedCount,
}: Props) {
  const { t } = useTranslation();
  const mod = shortcutModifier();
  return (
    <footer className="status-bar">
      <span className="status-bar__summary">
        {t("status.summary", {
          projects: projectCount,
          tunnels: tunnelCount,
          connected: connectedCount,
        })}
      </span>
      <span className="status-bar__shortcuts">
        <span>{t("status.searchShortcut", { mod })}</span>
        <span>{t("status.settingsShortcut", { mod })}</span>
      </span>
    </footer>
  );
}
