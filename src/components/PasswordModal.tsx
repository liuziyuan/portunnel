import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { submitPassword, listPublicKeys } from "../api";
import { computeKeyFingerprint } from "../lib/sshKey";
import type { PasswordRequiredPayload, PublicKeyInfo } from "../api";
import type { Notify } from "../App";
import { renderMsg, toMessage } from "../i18n";
import Overlay from "./Overlay";
import SelectField from "./SelectField";
interface Props {
  request: PasswordRequiredPayload;
  /** Jump-host library alias, resolved by the caller when the prompt comes
   * from a jump-host test (B5.1: the title must name the host being tested). */
  alias?: string;
  notify: Notify;
  onClose: () => void;
  /** User explicitly gave up on this login (✕ / Cancel) — the tunnel connection
   * attempt should be aborted, not just the modal hidden (otherwise the
   * backend keeps waiting on this prompt up to its 5-minute timeout and the
   * tunnel stays stuck yellow "Connecting" with no way to tell it's dead).
   * Routing by origin happens in the caller (D5): jump-test → cancel test. */
  onCancel: () => void;
}

export default function PasswordModal({ request, alias, notify, onClose, onCancel }: Props) {
  const { t } = useTranslation();
  const { id, prompt, layer, host, needUsername, hopIndex, hopTotal, source } = request;
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [save, setSave] = useState(false);
  const [upload, setUpload] = useState(true);
  const [keys, setKeys] = useState<PublicKeyInfo[]>([]);
  const [selectedKey, setSelectedKey] = useState("");
  const [fingerprint, setFingerprint] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    listPublicKeys()
      .then((ks) => {
        setKeys(ks);
        // Default-select the first key that has a paired private key (only such
        // a key can actually make you passwordless), else the first listed.
        const usable = ks.find((k) => k.has_private) ?? ks[0];
        if (usable) {
          setSelectedKey(usable.path);
        } else {
          setUpload(false);
        }
      })
      .catch(() => setUpload(false));
  }, []);

  const canUpload = keys.length > 0;

  // Fingerprint of the key about to be uploaded, so a wrong pick is visible
  // before it lands in the remote authorized_keys.
  useEffect(() => {
    const selected = keys.find((k) => k.path === selectedKey);
    setFingerprint("");
    if (!selected) return;
    let cancelled = false;
    computeKeyFingerprint(selected.content)
      .then((fp) => {
        if (!cancelled) setFingerprint(fp);
      })
      .catch(() => {
        // Fingerprint is an extra check; never block the dialog.
      });
    return () => {
      cancelled = true;
    };
  }, [keys, selectedKey]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) return;
    if (needUsername && !username.trim()) return;
    setSubmitting(true);
    setError("");
    try {
      const pubkeyPath = upload && canUpload ? selectedKey : null;
      await submitPassword(
        id, password, save, pubkeyPath,
        needUsername ? username.trim() : undefined,
      );
      onClose();
    } catch (err) {
      const msg = renderMsg(toMessage(err));
      setError(msg);
      notify("error", t("pw.submitFailed", { detail: msg }));
      setSubmitting(false);
    }
  };

  const inputStyle: React.CSSProperties = {
    width: "100%", padding: "10px 12px", fontSize: 14,
    backgroundColor: "var(--surface-3)", color: "var(--fg)",
    border: "1px solid var(--line)", borderRadius: 6,
    boxSizing: "border-box",
  };

  const multiHop = layer === "jump" && hopTotal !== undefined && hopTotal > 1;
  // B5.1: a jump-test prompt is recognisable as a host verification, naming
  // the library alias (host address as the fallback).
  const title = source === "jumpTest"
    ? t("pw.jumpTestTitle", { alias: alias ?? host })
    : layer === "target"
      ? t("pw.targetTitle")
      : multiHop
        ? t("pw.hopTitle", { hopIndex, hopTotal, host })
        : t("pw.needPwTitle");
  const hostLabel = layer === "target" ? t("pw.targetHostLabel") : t("pw.jumpHostLabel");

  return (
    <Overlay onClose={onClose}>
      <div style={{ width: 400 }}>
        <h3 style={{ marginTop: 0, marginBottom: 4 }}>{title}</h3>
        <p style={{ color: "var(--muted)", fontSize: 13, marginBottom: 4 }}>{renderMsg(prompt)}</p>
        <p style={{ color: "var(--faint)", fontSize: 12, marginBottom: 16 }}>
          {hostLabel}<code style={{ color: "var(--accent)" }}>{host}</code>
        </p>

        <form onSubmit={handleSubmit}>
          {needUsername && (
            <input
              type="text"
              autoFocus
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder={t("pw.usernamePlaceholder")}
              style={{ ...inputStyle, marginBottom: 10 }}
            />
          )}
          <input
            type="password"
            autoFocus={!needUsername}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={t("pw.passwordPlaceholder")}
            style={inputStyle}
          />
          <p style={{ color: "var(--faint)", fontSize: 12, marginTop: 6, marginBottom: 0 }}>
            {t("pw.dynamicCodeHint")}
          </p>

          <label style={{
            display: "flex", alignItems: "center", gap: 8,
            marginTop: 12, cursor: "pointer", fontSize: 13, color: "var(--fg-2)",
          }}>
            <input
              type="checkbox"
              checked={save}
              onChange={(e) => setSave(e.target.checked)}
            />
            {t("pw.savePassword")}
          </label>

          <label style={{
            display: "flex", alignItems: "center", gap: 8,
            marginTop: 8, fontSize: 13,
            color: canUpload ? "var(--fg-2)" : "var(--faint)",
            cursor: canUpload ? "pointer" : "not-allowed",
          }}>
            <input
              type="checkbox"
              checked={upload}
              disabled={!canUpload}
              onChange={(e) => setUpload(e.target.checked)}
            />
            {t("pw.uploadPubkey")}
          </label>

          {canUpload && upload && (
            <div style={{ marginTop: 8 }}>
              <SelectField
                value={selectedKey}
                options={keys.map((k) => ({
                  value: k.path,
                  label: `${k.name}${k.has_private ? "" : t("pw.noPrivateKeySuffix")}`,
                }))}
                onChange={setSelectedKey}
              />
              {fingerprint && (
                <div style={{
                  marginTop: 6, fontSize: 11, color: "var(--muted)",
                  fontFamily: "monospace", wordBreak: "break-all",
                }}>
                  {t("pw.fingerprint", { value: fingerprint })}
                </div>
              )}
              {(() => {
                const sel = keys.find((k) => k.path === selectedKey);
                if (!sel) return null;
                return (
                  <div style={{
                    marginTop: 6, fontSize: 11, color: "var(--faint)",
                    fontFamily: "monospace", wordBreak: "break-all",
                    lineHeight: 1.5,
                  }}>
                    {sel.content}
                  </div>
                );
              })()}
            </div>
          )}
          {!canUpload && (
            <div style={{ color: "var(--faint)", fontSize: 11, marginTop: 4 }}>
              {t("pw.noPubkeyFound")}
            </div>
          )}

          {error && (
            <div style={{ color: "var(--danger)", fontSize: 12, marginTop: 8 }}>{error}</div>
          )}

          <div style={{ display: "flex", gap: 8, marginTop: 16, justifyContent: "flex-end" }}>
            <button
              type="button"
              onClick={onCancel}
              style={{
                padding: "8px 16px", backgroundColor: "transparent", color: "var(--muted)",
                border: "1px solid var(--line)", borderRadius: 6, cursor: "pointer", fontSize: 14,
              }}
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              disabled={submitting || !password || (needUsername && !username.trim())}
              style={{
                padding: "8px 20px", backgroundColor: "var(--accent)", color: "var(--on-accent)",
                border: "none", borderRadius: 6, cursor: "pointer", fontSize: 14,
                opacity: submitting || !password || (needUsername && !username.trim()) ? 0.6 : 1,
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
