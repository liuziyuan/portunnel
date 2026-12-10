import { useTranslation } from "react-i18next";
import type { LangChoice } from "../../i18n";

interface Props {
  langChoice: LangChoice;
  onChange: (choice: LangChoice) => void;
}

const CHOICES: Array<{ value: LangChoice; label: string }> = [
  { value: "auto", label: "settings.auto" },
  { value: "zh", label: "settings.zh" },
  { value: "en", label: "settings.en" },
];

/** Language section: follow system / zh / en, applied instantly (R8.5). */
export default function LanguageSection({ langChoice, onChange }: Props) {
  const { t } = useTranslation();
  return (
    <section>
      <h2 className="settings-section__title">{t("settings.language")}</h2>
      <div className="settings-radio-list">
        {CHOICES.map(({ value, label }) => (
          <label key={value} className="settings-radio">
            <input
              type="radio"
              name="language"
              checked={langChoice === value}
              onChange={() => onChange(value)}
            />
            <span>{t(label)}</span>
          </label>
        ))}
      </div>
      <p className="settings-section__hint">{t("settings.languageHint")}</p>
    </section>
  );
}
