import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Notify } from "../../App";
import CopyField from "./CopyField";

interface Props {
  notify: Notify;
  dataDir: string;
  onResetDefaults: () => void;
}

/** Advanced section: data dir copy, reset defaults, public-key note (R8.7). */
export default function AdvancedSection({
  notify,
  dataDir,
  onResetDefaults,
}: Props) {
  const { t } = useTranslation();
  const [armed, setArmed] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const reset = (): void => {
    if (!armed) {
      setArmed(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setArmed(false), 4000);
      return;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    setArmed(false);
    onResetDefaults();
    notify("success", t("settings.resetDone"));
  };

  return (
    <section>
      <h2 className="settings-section__title">{t("settings.dataDir")}</h2>
      <CopyField value={dataDir} notify={notify} />

      <h2 className="settings-section__title settings-section__title--spaced">
        {t("settings.reset")}
      </h2>
      <p className="settings-section__hint">{t("settings.resetHint")}</p>
      <button
        type="button"
        className={`btn btn--sm ${armed ? "btn--danger" : "btn--ghost"}`}
        onClick={reset}
      >
        {armed ? t("settings.resetConfirm") : t("settings.reset")}
      </button>

      <h2 className="settings-section__title settings-section__title--spaced">
        {t("settings.pubkeyTitle")}
      </h2>
      <p className="settings-section__hint">{t("settings.pubkeyHint")}</p>
    </section>
  );
}
