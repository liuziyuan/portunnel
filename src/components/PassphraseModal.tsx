import { useState } from "react";
import { useTranslation } from "react-i18next";
import { submitPassphrase } from "../api";
import type { PassphraseRequiredPayload } from "../api";
import type { Notify } from "../App";
import { renderMsg, toMessage } from "../i18n";
import Overlay from "./Overlay";

interface Props {
  request: PassphraseRequiredPayload;
  /** Jump-host library alias, resolved by the caller when the prompt comes
   * from a jump-host test. */
  alias?: string;
  notify: Notify;
  onClose: () => void;
  /** User explicitly gave up (✕ / Cancel): abort the connection attempt or
   * the jump test, same contract as the password modal. The caller drops the
   * backend wait slot immediately via cancel_passphrase. */
  onCancel: () => void;
}

/** Passphrase prompt for an encrypted local private key. */
export default function PassphraseModal({
  request,
  alias,
  notify,
  onClose,
  onCancel,
}: Props) {
  const { t } = useTranslation();
  const { id, prompt, path, source } = request;
  const [passphrase, setPassphrase] = useState("");
  const [save, setSave] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passphrase) return;
    setSubmitting(true);
    setError("");
    try {
      await submitPassphrase(id, passphrase, save);
      onClose();
    } catch (err) {
      const msg = renderMsg(toMessage(err));
      setError(msg);
      notify("error", t("pw.passphraseSubmitFailed", { detail: msg }));
      setSubmitting(false);
    }
  };

  const inputStyle: React.CSSProperties = {
    width: "100%",
    padding: "10px 12px",
    fontSize: 14,
    backgroundColor: "var(--surface-3)",
    color: "var(--fg)",
    border: "1px solid var(--line)",
    borderRadius: 6,
    boxSizing: "border-box",
  };

  const title =
    source === "jumpTest"
      ? t("pw.passphraseJumpTestTitle", { alias: alias ?? path })
      : t("pw.passphraseTitle");

  return (
    <Overlay onClose={onClose}>
      <div style={{ width: 400 }}>
        <h3 style={{ marginTop: 0, marginBottom: 4 }}>{title}</h3>
        <p style={{ color: "var(--muted)", fontSize: 13, marginBottom: 4 }}>
          {renderMsg(prompt)}
        </p>
        <p
          style={{
            color: "var(--faint)",
            fontSize: 12,
            marginBottom: 16,
            fontFamily: "monospace",
            wordBreak: "break-all",
          }}
        >
          <code style={{ color: "var(--accent)" }}>{path}</code>
        </p>

        <form onSubmit={handleSubmit}>
          <input
            type="password"
            autoFocus
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder={t("pw.passphrasePlaceholder")}
            style={inputStyle}
          />

          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              marginTop: 12,
              cursor: "pointer",
              fontSize: 13,
              color: "var(--fg-2)",
            }}
          >
            <input
              type="checkbox"
              checked={save}
              onChange={(e) => setSave(e.target.checked)}
            />
            {t("pw.savePassphrase")}
          </label>

          {error && (
            <div style={{ color: "var(--danger)", fontSize: 12, marginTop: 8 }}>
              {error}
            </div>
          )}

          <div
            style={{
              display: "flex",
              gap: 8,
              marginTop: 16,
              justifyContent: "flex-end",
            }}
          >
            <button
              type="button"
              onClick={onCancel}
              style={{
                padding: "8px 16px",
                backgroundColor: "transparent",
                color: "var(--muted)",
                border: "1px solid var(--line)",
                borderRadius: 6,
                cursor: "pointer",
                fontSize: 14,
              }}
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              disabled={submitting || !passphrase}
              style={{
                padding: "8px 20px",
                backgroundColor: "var(--accent)",
                color: "var(--on-accent)",
                border: "none",
                borderRadius: 6,
                cursor: "pointer",
                fontSize: 14,
                opacity: submitting || !passphrase ? 0.6 : 1,
              }}
            >
              {submitting ? t("pw.submitting") : t("common.confirm")}
            </button>
          </div>
        </form>
      </div>
    </Overlay>
  );
}
