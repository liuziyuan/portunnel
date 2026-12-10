import { Fragment } from "react";
import { useTranslation } from "react-i18next";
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

/** Keyboard shortcuts and the window-close behavior (lightweight mode). */
export default function ShortcutsSection() {
  const { t } = useTranslation();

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
    </section>
  );
}
