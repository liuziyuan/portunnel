import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { addJumpHost, updateJumpHost } from "../api";
import type { Notify } from "../App";
import i18n, { renderMsg, toMessage } from "../i18n";
import {
  normalizeJumpHostInput,
  validateJumpHost,
  type JumpHostField,
} from "../lib/jumpHosts";
import type { JumpHost, JumpHostSaveResult } from "../types";
import Overlay from "./Overlay";

interface Props {
  mode: "add" | "edit";
  host?: JumpHost;
  jumpHosts: JumpHost[];
  usageCount: number;
  notify: Notify;
  onClose: () => void;
  onSaved: (result: JumpHostSaveResult) => void;
}

// Backend validation Msg code → form field, so field errors stay inline.
const FIELD_BY_CODE: Record<string, JumpHostField> = {
  jumpHostAliasRequired: "alias",
  jumpHostAliasTooLong: "alias",
  jumpHostAliasDuplicate: "alias",
  jumpHostUserRequired: "user",
  jumpHostUserNoSpaces: "user",
  jumpHostUserForbiddenChars: "user",
  jumpHostHostRequired: "host",
  jumpHostHostNoSpaces: "host",
  jumpHostHostNoAtSign: "host",
  jumpHostHostNoBrackets: "host",
  jumpHostHostForbiddenChars: "host",
  jumpHostPortInvalid: "port",
  jumpHostIdentityForbiddenChars: "identityFile",
  jumpHostNoteTooLong: "note",
};

/**
 * Add/edit dialog for the jump host library. Runs in a 640px overlay matching
 * the tunnel editor language. Registers a capture-phase Esc handler so a
 * nested instance (opened from the tunnel editor) closes first and never
 * lets the global shortcut close the tunnel editor underneath (A12).
 */
export default function JumpHostEditor({
  mode,
  host,
  jumpHosts,
  usageCount,
  notify,
  onClose,
  onSaved,
}: Props) {
  const { t } = useTranslation();
  const [alias, setAlias] = useState(host?.alias ?? "");
  const [user, setUser] = useState(host?.user ?? "");
  const [hostValue, setHostValue] = useState(host?.host ?? "");
  const [portText, setPortText] = useState(host ? String(host.port) : "22");
  const [identityFile, setIdentityFile] = useState(host?.identity_file ?? "");
  const [note, setNote] = useState(host?.note ?? "");
  const [saving, setSaving] = useState(false);
  const [serverErrors, setServerErrors] = useState<Partial<Record<JumpHostField, string>>>({});

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Capture phase: close this overlay and swallow the event so App's
      // global Esc cannot close a lower tunnel editor and lose its draft.
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const port = /^\d+$/.test(portText) ? Number(portText) : Number.NaN;
  const formInput = {
    alias,
    user,
    host: hostValue,
    port,
    identity_file: identityFile.trim() || null,
    note: note.trim() || null,
  };
  const localInput = normalizeJumpHostInput(formInput);
  const localErrors = validateJumpHost(localInput, jumpHosts, host?.id);

  const errorsFor = (field: JumpHostField): string[] => {
    const out: string[] = [];
    for (const error of localErrors) {
      if (error.field === field) out.push(t(error.code, error.params));
    }
    if (serverErrors[field]) out.push(serverErrors[field]!);
    return out;
  };

  const clearServerError = (field: JumpHostField) =>
    setServerErrors((prev) => {
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });

  const identityChanged =
    mode === "edit" &&
    (host?.identity_file ?? "") !== (identityFile.trim() || null);

  const handleSave = async (): Promise<void> => {
    if (saving) return;
    if (localErrors.length > 0) return;
    setSaving(true);
    setServerErrors({});
    try {
      const result =
        mode === "edit" && host
          ? await updateJumpHost(host.id, localInput)
          : await addJumpHost(localInput);
      for (const warning of result.warnings) {
        notify("warn", renderMsg(warning));
      }
      onSaved(result);
    } catch (e) {
      const message = toMessage(e);
      const field = FIELD_BY_CODE[message.code];
      if (field) {
        setServerErrors({ [field]: renderMsg(message) });
      } else {
        notify(
          "error",
          i18n.t("jumpHosts.saveFailed", { detail: renderMsg(message) }),
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const title = mode === "edit" ? t("jumpHosts.editTitle") : t("jumpHosts.addTitle");

  return (
    <Overlay onClose={onClose}>
      <div className="jump-host-editor">
        <h2 className="jump-host-editor__title">{title}</h2>

        {mode === "edit" && usageCount > 0 && (
          <p className="jump-host-editor__impact">
            {t("jumpHosts.editAffected", { count: usageCount })}
            {identityChanged ? ` ${t("jumpHosts.identityImpactHint")}` : ""}
          </p>
        )}

        <label className="field-label" htmlFor="jh-alias">
          {t("jumpHosts.aliasLabel")}
        </label>
        <input
          id="jh-alias"
          className="input"
          value={alias}
          onChange={(e) => {
            setAlias(e.target.value);
            clearServerError("alias");
          }}
          placeholder={t("jumpHosts.aliasPlaceholder")}
        />
        <FieldErrors errors={errorsFor("alias")} />

        <label className="field-label" htmlFor="jh-user">
          {t("jumpHosts.userLabel")}
        </label>
        <input
          id="jh-user"
          className="input"
          value={user}
          onChange={(e) => {
            setUser(e.target.value);
            clearServerError("user");
          }}
          placeholder={t("jumpHosts.userPlaceholder")}
        />
        <FieldErrors errors={errorsFor("user")} />

        <div className="field-row">
          <div className="field-row__main">
            <label className="field-label" htmlFor="jh-host">
              {t("jumpHosts.hostLabel")}
            </label>
            <input
              id="jh-host"
              className="input"
              value={hostValue}
              onChange={(e) => {
                setHostValue(e.target.value);
                clearServerError("host");
              }}
              placeholder={t("jumpHosts.hostPlaceholder")}
            />
            <FieldErrors errors={errorsFor("host")} />
          </div>
          <div className="field-row__port">
            <label className="field-label" htmlFor="jh-port">
              {t("jumpHosts.portLabel")}
            </label>
            <input
              id="jh-port"
              className="input"
              value={portText}
              onChange={(e) => {
                setPortText(e.target.value);
                clearServerError("port");
              }}
              placeholder="22"
            />
            <FieldErrors errors={errorsFor("port")} />
          </div>
        </div>

        <label className="field-label" htmlFor="jh-identity">
          {t("jumpHosts.identityLabel")}
        </label>
        <input
          id="jh-identity"
          className="input"
          value={identityFile}
          onChange={(e) => {
            setIdentityFile(e.target.value);
            clearServerError("identityFile");
          }}
          placeholder={t("jumpHosts.identityPlaceholder")}
        />
        <FieldErrors errors={errorsFor("identityFile")} />

        <label className="field-label" htmlFor="jh-note">
          {t("jumpHosts.noteLabel")}
        </label>
        <textarea
          id="jh-note"
          className="input jump-host-editor__note"
          value={note}
          onChange={(e) => {
            setNote(e.target.value);
            clearServerError("note");
          }}
          placeholder={t("jumpHosts.notePlaceholder")}
        />
        <FieldErrors errors={errorsFor("note")} />
        <p className="field-hint">{t("jumpHosts.noteHint")}</p>

        <div className="jump-host-editor__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={saving || localErrors.length > 0}
            onClick={handleSave}
          >
            {saving ? t("common.saving") : t("common.save")}
          </button>
        </div>
      </div>
    </Overlay>
  );
}

function FieldErrors({ errors }: { errors: string[] }) {
  if (errors.length === 0) return null;
  return (
    <>
      {errors.map((message, i) => (
        <div key={i} className="field-error">
          {message}
        </div>
      ))}
    </>
  );
}
