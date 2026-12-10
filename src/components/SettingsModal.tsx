import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { Notify } from "../App";
import { applyLanguage, savedLanguageChoice, type LangChoice } from "../i18n";
import { renderMsg, toMessage } from "../i18n";
import { Overlay } from "./TunnelEditor";
import InstallGuide from "./InstallGuide";

interface Props {
  notify: Notify;
  onClose: () => void;
  /** Manual update check, wired to the App-level updater. */
  checkForUpdates: () => void;
  /** True while the manual check is in flight (disables the button). */
  updateChecking: boolean;
}

// One of three radio options. "auto" (default) re-resolves the system
// language on every startup; zh/en pin the choice.
const CHOICES: LangChoice[] = ["auto", "zh", "en"];

const hrStyle: React.CSSProperties = {
  border: "none",
  borderTop: "1px solid #374151",
  margin: "16px 0",
};

/**
 * Settings dialog: language switch applies instantly (no save button);
 * "check for updates" is wired to the in-app updater (提案-自动更新.md),
 * and the install-bypass guide shows the current platform's allow steps.
 */
export default function SettingsModal({
  notify,
  onClose,
  checkForUpdates,
  updateChecking,
}: Props) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState<LangChoice>(() => savedLanguageChoice());

  const pick = (c: LangChoice) => {
    setChoice(c);
    applyLanguage(c).catch((e) => notify("warn", renderMsg(toMessage(e))));
  };

  return (
    <Overlay onClose={onClose}>
      <div style={{ width: 420 }}>
        <h3 style={{ marginTop: 0, marginBottom: 16 }}>{t("settings.title")}</h3>

        <div style={{ fontSize: 13, color: "#9ca3af", marginBottom: 8 }}>
          {t("settings.language")}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 16 }}>
          {CHOICES.map((c) => (
            <label
              key={c}
              style={{
                display: "flex", alignItems: "center", gap: 8,
                fontSize: 14, color: "#d1d5db", cursor: "pointer",
              }}
            >
              <input
                type="radio"
                name="language"
                checked={choice === c}
                onChange={() => pick(c)}
              />
              {t(`settings.${c}`)}
            </label>
          ))}
        </div>

        <hr style={hrStyle} />

        <div style={{ fontSize: 13, color: "#9ca3af", marginBottom: 8 }}>
          {t("settings.checkUpdate")}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 16 }}>
          <button
            onClick={checkForUpdates}
            disabled={updateChecking}
            style={{
              padding: "7px 16px",
              backgroundColor: updateChecking ? "#1f2937" : "#2563eb",
              color: updateChecking ? "#6b7280" : "#ffffff",
              border: `1px solid ${updateChecking ? "#374151" : "#2563eb"}`,
              borderRadius: 6,
              fontSize: 13,
              cursor: updateChecking ? "not-allowed" : "pointer",
            }}
          >
            {updateChecking ? t("update.checking") : t("settings.checkUpdate")}
          </button>
        </div>

        <hr style={hrStyle} />

        <InstallGuide />

        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button
            onClick={onClose}
            style={{
              padding: "8px 20px", backgroundColor: "transparent", color: "#9ca3af",
              border: "1px solid #374151", borderRadius: 6, cursor: "pointer", fontSize: 14,
            }}
          >
            {t("common.cancel")}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
