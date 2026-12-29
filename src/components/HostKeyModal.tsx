import { useState } from "react";
import { useTranslation } from "react-i18next";
import { submitHostKey } from "../api";
import type { HostKeyRequiredPayload } from "../api";
import type { Notify } from "../App";
import { renderMsg, toMessage } from "../i18n";
import Overlay from "./Overlay";

interface Props {
  request: HostKeyRequiredPayload;
  /** Jump-host library alias, resolved by the caller for jump-test prompts. */
  alias?: string;
  notify: Notify;
  onClose: () => void;
  /** User closed the dialog without choosing (✕ / Esc / Cancel): abort the
   * connection attempt; routed by the caller like the password modal. */
  onCancel: () => void;
}

const mono: React.CSSProperties = {
  fontFamily: "monospace",
  wordBreak: "break-all",
  fontSize: 12,
  margin: "2px 0 0",
};

/** Confirmation shown when a server's host key conflicts with a recorded one.
 * The backend has already rejected the handshake; only an explicit "trust"
 * replaces the recorded key and retries once. */
export default function HostKeyModal({
  request,
  alias,
  notify,
  onClose,
  onCancel,
}: Props) {
  const { t } = useTranslation();
  const { id, prompt, host, port, algorithm, actualFingerprint, expectedFingerprints, source } =
    request;
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const answer = async (trust: boolean): Promise<void> => {
    setSubmitting(true);
    setError("");
    try {
      await submitHostKey(id, trust);
      onClose();
    } catch (err) {
      const msg = renderMsg(toMessage(err));
      setError(msg);
      notify("error", t("hostKey.submitFailed", { detail: msg }));
      setSubmitting(false);
    }
  };

  const title =
    source === "jumpTest"
      ? t("hostKey.titleJumpTest", { alias: alias ?? host })
      : t("hostKey.title");

  return (
    <Overlay onClose={onClose}>
      <div style={{ width: 440 }}>
        <h3 style={{ marginTop: 0, marginBottom: 4 }}>{title}</h3>
        <p style={{ color: "var(--muted)", fontSize: 13, marginBottom: 12 }}>
          {renderMsg(prompt)}
        </p>

        <p style={{ color: "var(--faint)", fontSize: 12, marginBottom: 4 }}>
          {t("hostKey.hostLabel")}
          <code style={{ color: "var(--accent)" }}>
            {host}:{port}
          </code>
          {"  "}
          {t("hostKey.algorithmLabel")}
          <code style={{ color: "var(--accent)" }}>{algorithm}</code>
        </p>

        <p style={{ color: "var(--fg-2)", fontSize: 12, margin: "10px 0 2px" }}>
          {t("hostKey.actualLabel")}
        </p>
        <p style={{ ...mono, color: "var(--danger)" }}>{actualFingerprint}</p>

        <p style={{ color: "var(--fg-2)", fontSize: 12, margin: "10px 0 2px" }}>
          {t("hostKey.recordedLabel")}
        </p>
        {expectedFingerprints.map((fp) => (
          <p key={fp} style={{ ...mono, color: "var(--muted)" }}>
            {fp}
          </p>
        ))}

        <p style={{ color: "var(--warn)", fontSize: 12, marginTop: 14 }}>
          {t("hostKey.warning")}
        </p>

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
            flexWrap: "wrap",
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
            type="button"
            disabled={submitting}
            onClick={() => void answer(false)}
            style={{
              padding: "8px 16px",
              backgroundColor: "transparent",
              color: "var(--danger)",
              border: "1px solid var(--danger)",
              borderRadius: 6,
              cursor: "pointer",
              fontSize: 14,
              opacity: submitting ? 0.6 : 1,
            }}
          >
            {t("hostKey.reject")}
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void answer(true)}
            style={{
              padding: "8px 20px",
              backgroundColor: "var(--accent)",
              color: "var(--on-accent)",
              border: "none",
              borderRadius: 6,
              cursor: "pointer",
              fontSize: 14,
              opacity: submitting ? 0.6 : 1,
            }}
          >
            {submitting ? t("hostKey.submitting") : t("hostKey.trust")}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
