import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { addJumpHost, updateJumpHost, listPrivateKeys, pickPrivateKeyPath } from "../api";
import type { Notify } from "../App";
import i18n, { renderMsg, toMessage } from "../i18n";
import {
  normalizeJumpHostInput,
  validateJumpHost,
  type JumpHostField,
} from "../lib/jumpHosts";
import { isRequiredError } from "../lib/requiredErrors";
import type { JumpHost, JumpHostSaveResult } from "../types";
import Overlay from "./Overlay";

interface Props {
  mode: "add" | "edit";
  host?: JumpHost;
  jumpHosts: JumpHost[];
  usageCount: number;
  notify: Notify;
  onClose: () => void;
  /** B2.2: `thenTest` means the user pressed the primary "save & test"
   * button — the save is fully committed first, then the caller starts the
   * connection test (a failing test never rolls the save back, B2.3). */
  onSaved: (result: JumpHostSaveResult, opts?: { thenTest?: boolean }) => void;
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

// Field → control id, used to focus the first invalid input on save.
const FIELD_ID: Record<JumpHostField, string> = {
  alias: "jh-alias",
  user: "jh-user",
  host: "jh-host",
  port: "jh-port",
  identityFile: "jh-identity",
  note: "jh-note",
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
  const [sshDir, setSshDir] = useState("");
  const [sshPaths, setSshPaths] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  // Validation feedback waits for the first save attempt: a fresh form has
  // no red borders; after that it updates live.
  const [submitted, setSubmitted] = useState(false);
  const [serverErrors, setServerErrors] = useState<Partial<Record<JumpHostField, string>>>({});
  // Backend "required is empty" rejections show as the generic required
  // style (red border, no wording), never as an inline hint.
  const [serverRequired, setServerRequired] = useState<
    Partial<Record<JumpHostField, boolean>>
  >({});

  useEffect(() => {
    let cancelled = false;
    listPrivateKeys()
      .then((list) => {
        if (cancelled) return;
        setSshDir(list.ssh_dir);
        setSshPaths(list.keys.map((key) => key.path));
      })
      .catch(() => {
        // Candidates only assist typing; free-form entry still works.
      });
    return () => {
      cancelled = true;
    };
  }, []);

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
    if (!submitted) return [];
    const out: string[] = [];
    for (const error of localErrors) {
      if (error.field === field && !isRequiredError(error.code)) {
        out.push(t(error.code, error.params));
      }
    }
    if (serverErrors[field]) out.push(serverErrors[field]!);
    return out;
  };

  const hasError = (field: JumpHostField): boolean =>
    localErrors.some((error) => error.field === field) ||
    Boolean(serverErrors[field]) ||
    Boolean(serverRequired[field]);

  const showInvalid = (field: JumpHostField): boolean =>
    submitted && hasError(field);

  const clearServerError = (field: JumpHostField) => {
    setServerErrors((prev) => {
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
    setServerRequired((prev) => {
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const identityChanged =
    mode === "edit" &&
    (host?.identity_file ?? "") !== (identityFile.trim() || null);

  // Suggested identity paths: keys already configured on any jump host first
  // (works for keys outside ~/.ssh once used once), then ~/.ssh candidates.
  const identityCandidates = Array.from(
    new Set([
      ...jumpHosts
        .map((h) => h.identity_file)
        .filter((p): p is string => Boolean(p)),
      ...sshPaths,
    ]),
  );

  const browseIdentity = async (): Promise<void> => {
    try {
      const picked = await pickPrivateKeyPath(sshDir);
      if (!picked) return;
      setIdentityFile(picked);
      clearServerError("identityFile");
    } catch (e) {
      notify(
        "error",
        i18n.t("common.pickFileFailed", {
          detail: renderMsg(toMessage(e)),
        }),
      );
    }
  };

  // Shared save pipeline for both buttons (B2.2): identical validation and
  // persistence — "save & test" only differs AFTER a successful save.
  const doSave = async (): Promise<JumpHostSaveResult | null> => {
    if (saving) return null;
    setSubmitted(true);
    if (localErrors.length > 0) {
      document.getElementById(FIELD_ID[localErrors[0].field])?.focus();
      return null;
    }
    setSaving(true);
    setServerErrors({});
    setServerRequired({});
    try {
      const result =
        mode === "edit" && host
          ? await updateJumpHost(host.id, localInput)
          : await addJumpHost(localInput);
      for (const warning of result.warnings) {
        notify("warn", renderMsg(warning));
      }
      return result;
    } catch (e) {
      const message = toMessage(e);
      const field = FIELD_BY_CODE[message.code];
      if (field) {
        if (isRequiredError(message.code)) {
          setServerRequired({ [field]: true });
        } else {
          setServerErrors({ [field]: renderMsg(message) });
        }
      } else {
        notify(
          "error",
          i18n.t("jumpHosts.saveFailed", { detail: renderMsg(message) }),
        );
      }
      return null;
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async (thenTest: boolean): Promise<void> => {
    const result = await doSave();
    if (!result) return;
    onSaved(result, { thenTest });
  };

  // Enter in any single-line input submits via the form's implicit submit;
  // the "save" button is the first submit button in DOM order, so Enter
  // saves without starting a test. The note textarea keeps newline-on-Enter
  // (the browser never fires implicit submit from a textarea), and IME
  // composition enters are ignored by the browser.
  const handleFormSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    void handleSave(false);
  };

  const title = mode === "edit" ? t("jumpHosts.editTitle") : t("jumpHosts.addTitle");

  return (
    <Overlay onClose={onClose}>
      <form className="dialog-body" onSubmit={handleFormSubmit}>
        <h2 className="dialog-title">{title}</h2>

        {mode === "edit" && usageCount > 0 && (
          <p className="jump-host-editor__impact">
            {t("jumpHosts.editAffected", { count: usageCount })}
            {identityChanged ? ` ${t("jumpHosts.identityImpactHint")}` : ""}
          </p>
        )}

        <label className="field-label" htmlFor="jh-alias">
          {t("jumpHosts.aliasLabel")}
          <span className="field-label__required" aria-hidden="true">*</span>
        </label>
        <input
          id="jh-alias"
          className="input"
          value={alias}
          aria-required="true"
          aria-invalid={showInvalid("alias")}
          onChange={(e) => {
            setAlias(e.target.value);
            clearServerError("alias");
          }}
          placeholder={t("jumpHosts.aliasPlaceholder")}
        />
        <FieldErrors errors={errorsFor("alias")} />

        <label className="field-label" htmlFor="jh-user">
          {t("jumpHosts.userLabel")}
          <span className="field-label__required" aria-hidden="true">*</span>
        </label>
        <input
          id="jh-user"
          className="input"
          value={user}
          aria-required="true"
          aria-invalid={showInvalid("user")}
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
              <span className="field-label__required" aria-hidden="true">*</span>
            </label>
            <input
              id="jh-host"
              className="input"
              value={hostValue}
              aria-required="true"
              aria-invalid={showInvalid("host")}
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
              aria-invalid={showInvalid("port")}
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
        <div className="field-with-action">
          <input
            id="jh-identity"
            className="input"
            list="jh-identity-options"
            value={identityFile}
            aria-invalid={showInvalid("identityFile")}
            onChange={(e) => {
              setIdentityFile(e.target.value);
              clearServerError("identityFile");
            }}
            placeholder={t("jumpHosts.identityPlaceholder")}
          />
          <button
            type="button"
            className="btn btn--ghost"
            onClick={browseIdentity}
          >
            {t("common.browse")}
          </button>
        </div>
        <datalist id="jh-identity-options">
          {identityCandidates.map((path) => (
            <option key={path} value={path} />
          ))}
        </datalist>
        <FieldErrors errors={errorsFor("identityFile")} />

        <label className="field-label" htmlFor="jh-note">
          {t("jumpHosts.noteLabel")}
        </label>
        <textarea
          id="jh-note"
          className="input jump-host-editor__note"
          value={note}
          aria-invalid={showInvalid("note")}
          onChange={(e) => {
            setNote(e.target.value);
            clearServerError("note");
          }}
          placeholder={t("jumpHosts.notePlaceholder")}
        />
        <FieldErrors errors={errorsFor("note")} />
        <p className="field-hint">{t("jumpHosts.noteHint")}</p>

        <div className="dialog-actions">
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            className="btn btn--ghost"
            disabled={saving}
          >
            {saving ? t("common.saving") : t("common.save")}
          </button>
          {/* B2.1: "save & test" is the primary action; save demotes to ghost. */}
          <button
            type="button"
            className="btn btn--primary"
            disabled={saving}
            onClick={() => handleSave(true)}
          >
            {saving ? t("common.saving") : t("jumpHosts.saveAndTest")}
          </button>
        </div>
      </form>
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
