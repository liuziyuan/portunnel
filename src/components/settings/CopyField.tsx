import { useRef } from "react";
import { useTranslation } from "react-i18next";
import type { Notify } from "../../App";

interface Props {
  value: string;
  notify: Notify;
}

/** Read-only path field with a copy button (R8.7/R8.10). */
export default function CopyField({ value, notify }: Props) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      notify("success", t("settings.copied"));
    } catch {
      // Fallback: select the text so the user can copy manually.
      inputRef.current?.select();
      notify("warn", t("settings.copyFailed"));
    }
  };

  return (
    <div className="copy-field">
      <input
        ref={inputRef}
        className="input copy-field__input"
        value={value}
        readOnly
        onFocus={(e) => e.currentTarget.select()}
      />
      <button type="button" className="btn btn--ghost btn--sm" onClick={copy}>
        {t("settings.copyPath")}
      </button>
    </div>
  );
}
