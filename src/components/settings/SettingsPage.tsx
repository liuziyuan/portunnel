import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getDataDir, getLogDir, type UpdateInfo } from "../../api";
import type { Notify } from "../../App";
import i18n from "../../i18n";
import type { LangChoice } from "../../i18n";
import type { ThemeChoice, ViewChoice } from "../../lib/prefs";
import Icon from "../Icon";
import AdvancedSection from "./AdvancedSection";
import AppearanceSection from "./AppearanceSection";
import LanguageSection from "./LanguageSection";
import ListSection from "./ListSection";
import ShortcutsSection from "./ShortcutsSection";
import UpdateSection from "./UpdateSection";

export type SettingsSection =
  | "appearance"
  | "list"
  | "language"
  | "shortcuts"
  | "update"
  | "advanced";

interface Props {
  notify: Notify;
  onBack: () => void;
  initialSection?: SettingsSection;
  theme: ThemeChoice;
  onThemeChange: (theme: ThemeChoice) => void;
  view: ViewChoice;
  onViewChange: (view: ViewChoice) => void;
  langChoice: LangChoice;
  onLanguageChange: (choice: LangChoice) => void;
  onResetDefaults: () => void;
  checkForUpdates: () => Promise<UpdateInfo | null>;
  updateChecking: boolean;
}

const NAV: Array<{ key: SettingsSection; label: string }> = [
  { key: "appearance", label: "settings.navAppearance" },
  { key: "list", label: "settings.navList" },
  { key: "language", label: "settings.navLanguage" },
  { key: "shortcuts", label: "settings.navShortcuts" },
  { key: "update", label: "settings.navUpdate" },
  { key: "advanced", label: "settings.navAdvanced" },
];

/** Full-page settings shell with sticky head and 176px nav (R8.1/R8.2). */
export default function SettingsPage({
  notify,
  onBack,
  initialSection = "appearance",
  theme,
  onThemeChange,
  view,
  onViewChange,
  langChoice,
  onLanguageChange,
  onResetDefaults,
  checkForUpdates,
  updateChecking,
}: Props) {
  const { t } = useTranslation();
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [dataDir, setDataDir] = useState("—");
  const [logDir, setLogDir] = useState("—");

  useEffect(() => {
    let alive = true;
    getDataDir()
      .then((dir) => {
        if (alive) setDataDir(dir);
      })
      .catch(() => {
        if (!alive) return;
        notify("warn", i18n.t("banner.dataDirFailed"));
      });
    getLogDir()
      .then((dir) => {
        if (alive) setLogDir(dir);
      })
      .catch(() => {
        if (!alive) return;
        notify("warn", i18n.t("banner.logDirFailed"));
      });
    return () => {
      alive = false;
    };
  }, [notify]);

  return (
    <div className="settings-page">
      <div className="settings-head">
        <button
          type="button"
          className="icon-btn"
          onClick={onBack}
          aria-label={t("settings.back")}
          title={t("settings.back")}
        >
          <Icon name="back" size={16} />
        </button>
        <h1 className="settings-head__title">{t("settings.title")}</h1>
      </div>

      <div className="settings-body">
        <nav className="settings-nav" aria-label={t("settings.title")}>
          {NAV.map((item) => (
            <button
              key={item.key}
              type="button"
              className="settings-nav__item"
              aria-current={section === item.key ? "page" : undefined}
              onClick={() => setSection(item.key)}
            >
              {t(item.label)}
            </button>
          ))}
        </nav>

        <div className="settings-content">
          {section === "appearance" && (
            <AppearanceSection theme={theme} onChange={onThemeChange} />
          )}
          {section === "list" && <ListSection view={view} onChange={onViewChange} />}
          {section === "language" && (
            <LanguageSection
              langChoice={langChoice}
              onChange={onLanguageChange}
            />
          )}
          {section === "shortcuts" && <ShortcutsSection notify={notify} />}
          {section === "update" && (
            <UpdateSection
              notify={notify}
              checkForUpdates={checkForUpdates}
              updateChecking={updateChecking}
            />
          )}
          {section === "advanced" && (
            <AdvancedSection
              notify={notify}
              dataDir={dataDir}
              logDir={logDir}
              onResetDefaults={onResetDefaults}
            />
          )}
        </div>
      </div>
    </div>
  );
}
