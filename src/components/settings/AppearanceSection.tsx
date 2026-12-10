import { useTranslation } from "react-i18next";
import type { ThemeChoice } from "../../lib/prefs";
import {
  DARK_PREVIEW,
  LIGHT_PREVIEW,
  SYSTEM_PREVIEW,
  type ThemePreviewColors,
} from "../../lib/themePreview";
import Icon from "../Icon";

interface Props {
  theme: ThemeChoice;
  onChange: (theme: ThemeChoice) => void;
}

function Preview({ colors }: { colors: ThemePreviewColors }) {
  return (
    <div className="theme-preview" style={{ backgroundColor: colors.bg }}>
      <div
        className="theme-preview__panel"
        style={{ backgroundColor: colors.surface, borderColor: colors.line }}
      >
        <span style={{ backgroundColor: colors.accent }} />
        <span style={{ backgroundColor: colors.fg }} />
        <span style={{ backgroundColor: colors.line }} />
      </div>
    </div>
  );
}

function SystemPreview() {
  const light = SYSTEM_PREVIEW.light;
  const dark = SYSTEM_PREVIEW.dark;
  return (
    <div className="theme-preview theme-preview--system">
      <div
        className="theme-preview__half"
        style={{ backgroundColor: dark.bg }}
      >
        <div
          className="theme-preview__panel"
          style={{ backgroundColor: dark.surface, borderColor: dark.line }}
        >
          <span style={{ backgroundColor: dark.accent }} />
          <span style={{ backgroundColor: dark.fg }} />
        </div>
      </div>
      <div
        className="theme-preview__half theme-preview__half--light"
        style={{ backgroundColor: light.bg }}
      >
        <div
          className="theme-preview__panel"
          style={{ backgroundColor: light.surface, borderColor: light.line }}
        >
          <span style={{ backgroundColor: light.accent }} />
          <span style={{ backgroundColor: light.fg }} />
        </div>
      </div>
    </div>
  );
}

const CHOICES: Array<{
  choice: ThemeChoice;
  label: string;
  desc: string;
}> = [
  { choice: "system", label: "settings.themeSystem", desc: "settings.themeSystemDesc" },
  { choice: "light", label: "settings.themeLight", desc: "settings.themeLightDesc" },
  { choice: "dark", label: "settings.themeDark", desc: "settings.themeDarkDesc" },
];

/** Appearance section: three instant-apply theme cards (R8.3). */
export default function AppearanceSection({ theme, onChange }: Props) {
  const { t } = useTranslation();
  return (
    <section>
      <h2 className="settings-section__title">{t("settings.themeTitle")}</h2>
      <div className="theme-cards">
        {CHOICES.map(({ choice, label, desc }) => {
          const selected = theme === choice;
          return (
            <button
              key={choice}
              type="button"
              className={`theme-card${selected ? " theme-card--selected" : ""}`}
              aria-pressed={selected}
              onClick={() => onChange(choice)}
            >
              {choice === "system" ? (
                <SystemPreview />
              ) : (
                <Preview colors={choice === "light" ? LIGHT_PREVIEW : DARK_PREVIEW} />
              )}
              <span className="theme-card__label">{t(label)}</span>
              <span className="theme-card__desc">{t(desc)}</span>
              {selected && (
                <span className="theme-card__check" aria-hidden="true">
                  <Icon name="check" size={12} />
                </span>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}
