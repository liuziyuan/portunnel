import { Fragment, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getAutostartState, setAutostartEnabled } from "../../api";
import type { Notify } from "../../App";
import { renderMsg, toMessage } from "../../i18n";
import type { AutostartState } from "../../types";
import {
  formatShortcut,
  shortcutsFor,
  type ShortcutDisplayAction,
} from "../../shortcuts";

// Every user-facing shortcut, in the order the docs list them. Labels live
// under settings.shortcuts.*; the key combos are formatted per platform.
const ROWS: Array<{ action: ShortcutDisplayAction; labelKey: string }> = [
  { action: "lightweight", labelKey: "settings.shortcuts.lightweight" },
  { action: "quit", labelKey: "settings.shortcuts.quit" },
  { action: "newTunnel", labelKey: "settings.shortcuts.newTunnel" },
  { action: "search", labelKey: "settings.shortcuts.search" },
  { action: "settings", labelKey: "settings.shortcuts.settings" },
  { action: "minimize", labelKey: "settings.shortcuts.minimize" },
  { action: "closeDialog", labelKey: "settings.shortcuts.closeDialog" },
];

interface Props {
  notify: Notify;
}

/**
 * Keyboard shortcuts, window-close behavior (lightweight mode) and the
 * launch-at-login switch. The OS registration is the source of truth, queried
 * on mount; development builds report it as unavailable.
 */
export default function ShortcutsSection({ notify }: Props) {
  const { t } = useTranslation();
  const [autostart, setAutostart] = useState<AutostartState | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    getAutostartState()
      .then((state) => {
        if (alive) setAutostart(state);
      })
      .catch((e) => {
        if (!alive) return;
        notify("warn", renderMsg(toMessage(e)));
      });
    return () => {
      alive = false;
    };
  }, [notify]);

  const changeAutostart = (enabled: boolean) => {
    if (!autostart?.available || busy || autostart.enabled === enabled) return;
    setBusy(true);
    setAutostartEnabled(enabled)
      .then((state) => setAutostart(state))
      .catch((e) => notify("error", renderMsg(toMessage(e))))
      .finally(() => setBusy(false));
  };

  const disabled = !autostart?.available || busy;

  return (
    <section>
      <h2 className="settings-section__title">{t("settings.shortcutsTitle")}</h2>
      <div className="settings-shortcut-list">
        {ROWS.map(({ action, labelKey }) => (
          <Fragment key={action}>
            <span className="settings-shortcut-label">{t(labelKey)}</span>
            <span className="settings-shortcut-keys">
              {shortcutsFor(action).map((combo, i) => (
                <kbd key={i} className="settings-kbd">
                  {formatShortcut(combo)}
                </kbd>
              ))}
            </span>
          </Fragment>
        ))}
      </div>
      <p className="settings-section__hint">
        {t("settings.closeBehaviorNote", {
          quit: formatShortcut(shortcutsFor("quit")[0]),
        })}
      </p>

      <h2 className="settings-section__title settings-section__title--spaced">
        {t("settings.autostartTitle")}
      </h2>
      <div className="settings-radio-list" role="radiogroup" aria-label={t("settings.autostartTitle")}>
        {[true, false].map((value) => (
          <label key={String(value)} className="settings-radio">
            <input
              type="radio"
              name="autostart"
              checked={autostart?.enabled === value}
              disabled={disabled}
              onChange={() => changeAutostart(value)}
            />
            <span>{t(value ? "settings.autostartOn" : "settings.autostartOff")}</span>
          </label>
        ))}
      </div>
      <p className="settings-section__hint">
        {autostart && !autostart.available
          ? t("settings.autostartUnavailable")
          : t("settings.autostartHint")}
      </p>
    </section>
  );
}
