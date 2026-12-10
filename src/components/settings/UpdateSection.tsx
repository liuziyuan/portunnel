import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getAppVersion, type UpdateInfo } from "../../api";
import type { Notify } from "../../App";
import i18n from "../../i18n";
import InstallGuide from "../InstallGuide";

interface Props {
  notify: Notify;
  checkForUpdates: () => Promise<UpdateInfo | null>;
  updateChecking: boolean;
}

type Result = { kind: "upToDate" } | { kind: "new"; version: string } | null;

/** Update section: current version, manual check, install-guide fold (R8.6). */
export default function UpdateSection({
  notify,
  checkForUpdates,
  updateChecking,
}: Props) {
  const { t } = useTranslation();
  const [version, setVersion] = useState("—");
  const [result, setResult] = useState<Result>(null);

  useEffect(() => {
    let alive = true;
    getAppVersion()
      .then((v) => {
        if (alive) setVersion(v);
      })
      .catch(() => {
        if (!alive) return;
        notify("warn", i18n.t("banner.versionFailed"));
      });
    return () => {
      alive = false;
    };
  }, [notify]);

  const check = async (): Promise<void> => {
    if (updateChecking) return;
    setResult(null);
    try {
      const update = await checkForUpdates();
      if (update) setResult({ kind: "new", version: update.version });
      else setResult({ kind: "upToDate" });
    } catch {
      // checkForUpdates already surfaced a warn banner; leave no inline result.
    }
  };

  return (
    <section>
      <h2 className="settings-section__title">{t("settings.currentVersion")}</h2>
      <div className="settings-version-row">
        <span className="settings-version">v{version}</span>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={check}
          disabled={updateChecking}
        >
          {updateChecking ? t("update.checking") : t("settings.checkUpdate")}
        </button>
      </div>
      {result?.kind === "upToDate" && (
        <p className="settings-section__hint">{t("update.upToDate")}</p>
      )}
      {result?.kind === "new" && (
        <p className="settings-section__hint settings-section__hint--accent">
          {t("update.newVersion", { version: result.version })}
        </p>
      )}

      <details className="settings-details">
        <summary>{t("settings.installGuide")}</summary>
        <div className="settings-details__body">
          <InstallGuide />
        </div>
      </details>
    </section>
  );
}
