import { useState, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { addTunnel, updateTunnel, parseCommand, listPrivateKeys, pickPrivateKeyPath, identityPathExists } from "../api";
import {
  resolveHops,
  type ForwardSpec,
  type JumpHost,
  type TunnelConfig,
  type TunnelInfo,
  type TunnelJumpLink,
} from "../types";
import type { Notify } from "../App";
import i18n, { renderMsg, toMessage } from "../i18n";
import { normalizeLabels } from "../lib/labels";
import { countJumpHostUsage } from "../lib/jumpHosts";
import { findPortConflicts, type PortConflict } from "../lib/portConflicts";
import { isRequiredError } from "../lib/requiredErrors";
import LabelEditor from "./LabelEditor";
import JumpHostEditor from "./JumpHostEditor";
import Overlay from "./Overlay";
import Icon from "./Icon";
import SelectField from "./SelectField";
import {
  EMPTY_FORM_STATE,
  configToFormState,
  duplicateFormState,
  formToCommand,
  formToJumpLink,
  isFormBlank,
  matchJumpHostId,
  selectedJumpHost,
  selectJumpHost,
  stripHostBrackets,
  switchJumpMode,
  validateFormState,
  type EditorFormState,
  type ForwardRow,
  type FormFieldError,
  type JumpLinkMeta,
} from "./tunnelEditorForm";

// Editor lifecycle passed from App: add opens empty, edit prefills and saves
// over the target, duplicate prefills from the source snapshot but saves as a
// brand-new tunnel through the add path (new id, stopped state).
type Props = {
  tunnels: TunnelInfo[];
  jumpHosts: JumpHost[];
  notify: Notify;
  onClose: () => void;
  onSaved: () => void;
  /** Refresh the library after an inline add/edit of a jump host. */
  onJumpHostsChanged: () => void;
} & (
  | { mode: "add" }
  | { mode: "edit"; target: TunnelInfo }
  | { mode: "duplicate"; target: TunnelInfo }
);

const TAB_STORAGE_KEY = "sshmgmt.editor.tab";

// Read the remembered editor tab; anything invalid or unavailable falls
// back to "form" (first-time users must land on the form tab).
function readStoredTab(): "form" | "command" {
  try {
    return window.localStorage.getItem(TAB_STORAGE_KEY) === "command"
      ? "command"
      : "form";
  } catch {
    return "form";
  }
}

// Persist the tab choice; failures only lose the preference across
// sessions, so they are silently ignored.
function writeStoredTab(tab: "form" | "command"): void {
  try {
    window.localStorage.setItem(TAB_STORAGE_KEY, tab);
  } catch {
    // ignore
  }
}

// The form models exactly one jump host plus a list of -L rules. Configs
// with a multi-hop chain or any non-local rule (-D/-R/unknown) cannot be
// represented there: saving such a tunnel from the form would silently
// rewrite it as a single-hop -L tunnel. Those configs use the command tab.
function canEditInForm(cfg: TunnelConfig): boolean {
  if (resolveHops(cfg).length > 1) return false;
  return cfg.forwards.every((f) => f.kind === "local");
}

export default function TunnelEditor(props: Props) {
  const { t } = useTranslation();
  const { tunnels, jumpHosts, notify, onClose, onSaved, onJumpHostsChanged } = props;
  const { mode } = props;
  // edit/duplicate carry the prefill source; add has none. Reading the mode
  // off props keeps the union narrowed without a `!` assertion.
  const target = props.mode === "add" ? undefined : props.target;
  // Mount-time snapshot of the config the editor prefills from (the edit
  // target or the duplicate source); useState initializers only run once.
  const prefill = target?.config;
  // Single discriminator for every derived behavior: title, save channel,
  // command-tab link retention and auto-naming. Duplicate deliberately falls
  // through to the add semantics wherever isEdit is false.
  const isEdit = mode === "edit";
  // The form tab is locked only when editing an unsupported config; a
  // duplicate is always editable there (B5), so there is no mode check.
  // (`target` is always set when isEdit holds; the undefined guard is a
  // compile-time narrowing aid only.)
  const formLocked = isEdit && target !== undefined && !canEditInForm(target.config);
  const [activeTab, setActiveTab] = useState<"form" | "command">(() =>
    formLocked ? "command" : readStoredTab(),
  );

  const [rawCommand, setRawCommand] = useState(prefill?.raw_command ?? "");
  const [name, setName] = useState(
    prefill
      ? isEdit
        ? prefill.name
        // Clone prefill: "{source name} copy", localized when the editor
        // opens; the snapshot keeps the suffix stable across later language
        // switches.
        : i18n.t("editor.duplicateName", { name: prefill.name })
      : "",
  );
  const [group, setGroup] = useState(prefill ? (prefill.group ?? "") : "");
  const [environment, setEnvironment] = useState(prefill ? (prefill.environment ?? "") : "");
  const [labels, setLabels] = useState<string[]>(prefill ? (prefill.labels ?? []) : []);
  const [sshDir, setSshDir] = useState("");
  const [sshPaths, setSshPaths] = useState<string[]>([]);
  const [preview, setPreview] = useState<TunnelConfig | null>(null);
  const [parseError, setParseError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  // Validation feedback is deferred until the first save attempt so an empty
  // new form opens clean (no red borders); after that it updates live.
  const [submitted, setSubmitted] = useState(false);
  const [formState, setFormState] = useState<EditorFormState>(() =>
    prefill
      ? isEdit
        ? configToFormState(prefill, jumpHosts)
        // Clone prefill drops the forwards the form cannot express (-D/-R/
        // unknown); the command tab still holds the raw original.
        : duplicateFormState(prefill, jumpHosts)
      : EMPTY_FORM_STATE,
  );
  // Nested jump host editor: rendered as a sibling overlay so this component
  // (and every unsaved form field) stays mounted (B12 / D7).
  const [jumpHostEditor, setJumpHostEditor] =
    useState<{ mode: "add" } | { mode: "edit"; host: JumpHost } | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // Inline explanation shown under the command box when a partially filled
  // form cannot be converted. Deliberately not a global banner: switching tabs
  // is a normal navigation, and a persistent yellow banner for it reads like
  // something went wrong.
  const [commandNote, setCommandNote] = useState("");

  // Per-render validation for red hints and the save button.
  const formErrors = validateFormState(formState, jumpHosts);
  const pickedHost = selectedJumpHost(formState, jumpHosts);

  // Token to drop stale parse responses when the user flips tabs quickly:
  // each switch bumps the counter, responses from older switches are ignored.
  const switchSeqRef = useRef(0);
  // Sequence number of the back-fill currently awaiting its parse response;
  // any form edit nulls it so the response must not overwrite user input.
  const pendingBackfillRef = useRef<number | null>(null);

  function updateForm(patch: Partial<EditorFormState>): void {
    pendingBackfillRef.current = null; // user edit voids the in-flight back-fill
    setFormState((prev) => ({ ...prev, ...patch }));
  }

  function updateForward(i: number, patch: Partial<ForwardRow>): void {
    pendingBackfillRef.current = null;
    setFormState((prev) => ({
      ...prev,
      forwards: prev.forwards.map((f, idx) => (idx === i ? { ...f, ...patch } : f)),
    }));
  }

  function addForward(): void {
    pendingBackfillRef.current = null;
    setFormState((prev) => ({
      ...prev,
      forwards: [
        ...prev.forwards,
        { localPort: "", remoteHost: "", remotePort: "" },
      ],
    }));
  }

  function removeForward(i: number): void {
    pendingBackfillRef.current = null;
    setFormState((prev) => ({
      ...prev,
      forwards: prev.forwards.filter((_, idx) => idx !== i),
    }));
  }

  function fieldErrors(field: string): FormFieldError[] {
    return formErrors.filter((e) => e.field === field);
  }

  // Errors that may be shown: nothing before the first save attempt.
  function shownErrors(field: string): FormFieldError[] {
    return submitted ? fieldErrors(field) : [];
  }

  // Focus the first invalid control after the submitted render paints it.
  function focusFirstInvalid(): void {
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>(".dialog-body .input[aria-invalid='true']")
        ?.focus();
    });
  }

  function handleSwitchTab(tab: "form" | "command"): void {
    if (tab === activeTab) return;
    if (tab === "form" && formLocked) return;
    if (mode === "duplicate") {
      // Duplicate mode: both tabs hold independent snapshots of the source
      // (form prefill vs. raw command). Switching is navigation only — no
      // parse back-fill, no command rewrite — so the prefilled originals are
      // never clobbered, and a locked-kind source can still enter the form.
      setActiveTab(tab);
      writeStoredTab(tab);
      setCommandNote("");
      return;
    }
    setActiveTab(tab);
    writeStoredTab(tab);
    if (tab === "form") {
      setCommandNote("");
      // Empty command is not a failure: keep the form as-is.
      if (!rawCommand.trim()) return;
      const seq = ++switchSeqRef.current;
      pendingBackfillRef.current = seq;
      parseCommand(rawCommand)
        .then((cfg) => {
          if (seq !== switchSeqRef.current) return;
          // A parsed command the form cannot express (multi-hop / -D / -R)
          // must never back-fill: saving the form would silently rewrite it
          // as a single-hop -L tunnel. Stay on the command tab instead.
          if (!canEditInForm(cfg)) {
            pendingBackfillRef.current = null;
            notify("warn", i18n.t("editor.cannotExpress"));
            setActiveTab("command");
            writeStoredTab("command");
            return;
          }
          if (pendingBackfillRef.current !== seq) {
            // The user edited the form while the parse IPC was in flight:
            // back-fill is voided and their input is kept (review G2).
            notify("warn", i18n.t("editor.backfillVoided"));
            return;
          }
          pendingBackfillRef.current = null;
          // Keep an existing library selection only when the parsed first hop
          // still matches it exactly; otherwise fall back to manual so a tab
          // switch never silently links or unlinks a tunnel.
          const parsedState = configToFormState(cfg, jumpHosts);
          const first = resolveHops(cfg)[0];
          const matched =
            first && matchJumpHostId(first.user, first.host, first.port, jumpHosts);
          if (
            formState.jumpMode === "library" &&
            formState.jumpHostId &&
            matched === formState.jumpHostId
          ) {
            setFormState({
              ...parsedState,
              jumpMode: "library",
              jumpHostId: formState.jumpHostId,
              identityMode: formState.identityMode,
            });
          } else {
            setFormState(parsedState);
          }
        })
        .catch((e) => {
          if (seq !== switchSeqRef.current) return;
          if (pendingBackfillRef.current === seq) pendingBackfillRef.current = null;
          notify("warn", i18n.t("editor.parseFailedKeepForm", { detail: renderMsg(toMessage(e)) }));
        });
    } else {
      const r = formToCommand(formState, jumpHosts);
      if (r.ok) {
        setRawCommand(r.command);
        setCommandNote("");
      } else if (isFormBlank(formState)) {
        // Fresh dialog, nothing typed yet: leave the command box untouched,
        // no hint needed — the user is about to paste.
        setCommandNote("");
      } else {
        setCommandNote(i18n.t("editor.formIncomplete"));
      }
    }
  }

  // Derived option lists from existing tunnels. Group options keep their
  // stored case; environments are normalized to uppercase so "qa" and "QA"
  // suggest as the same entry.
  const groupOptions = Array.from(
    new Set(tunnels.map((t) => t.config.group).filter((g): g is string => !!g))
  ).sort();

  const envOptions = Array.from(
    new Set(
      tunnels
        .map((t) => t.config.environment?.trim().toUpperCase())
        .filter((e): e is string => !!e)
    )
  ).sort();

  // Existing labels across all tunnels, keeping the first spelling per
  // case-insensitive key. Used only as editor suggestions, never persisted.
  const labelOptions = (() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const t of tunnels) {
      for (const l of t.config.labels ?? []) {
        const key = l.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(l);
      }
    }
    return out;
  })();

  // Candidate identity paths: anything already configured on a jump host or
  // this tunnel first, then ~/.ssh keys. Candidates only assist typing.
  useEffect(() => {
    let cancelled = false;
    listPrivateKeys()
      .then((list) => {
        if (cancelled) return;
        setSshDir(list.ssh_dir);
        setSshPaths(list.keys.map((key) => key.path));
      })
      .catch(() => {
        // Free-form entry still works when the list is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const identityCandidates = Array.from(
    new Set([
      ...[formState.identityFile].filter(Boolean),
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
      updateForm({ identityFile: picked });
    } catch (e) {
      notify(
        "error",
        i18n.t("common.pickFileFailed", {
          detail: renderMsg(toMessage(e)),
        }),
      );
    }
  };

  // Debounced parse preview (command tab only; switching back to the
  // command tab re-runs this so the preview matches the current text)
  useEffect(() => {
    if (activeTab !== "command") return;
    if (!rawCommand.trim()) {
      setPreview(null);
      setParseError("");
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const cfg = await parseCommand(rawCommand);
        setPreview(cfg);
        setParseError("");
        if (!name && !isEdit) setName(cfg.name);
      } catch (e) {
        setPreview(null);
        setParseError(renderMsg(toMessage(e)));
      }
    }, 400);
    return () => clearTimeout(timer);
  }, [rawCommand, activeTab]);

  // Local-port conflicts are advisory only: a tunnel may be configured now and
  // connected later, or only one of the two may ever be connected. They are
  // surfaced after a successful save so a failed save never shows a warning
  // about a config that was not written.
  const notifyPortConflicts = (conflicts: PortConflict[]): void => {
    const otherPairs = conflicts
      .filter((c) => c.others.length > 0)
      .map((c) =>
        c.suggestion > 0
          ? i18n.t("editor.portConflictPair", {
              port: c.port,
              names: c.others.map((o) => o.name).join(", "),
              suggestion: c.suggestion,
            })
          : `${c.port} (${c.others.map((o) => o.name).join(", ")})`,
      );
    if (otherPairs.length > 0) {
      notify("warn", i18n.t("editor.portConflictOthers", { pairs: otherPairs.join("; ") }));
    }
    const selfPorts = conflicts
      .filter((c) => c.selfCount > 1)
      .map((c) => String(c.port));
    if (selfPorts.length > 0) {
      notify("warn", i18n.t("editor.portConflictSelf", { ports: selfPorts.join(", ") }));
    }
  };

  // Shared save body; the command source differs per tab (see handleSave).
  // `link` carries the jump-host link metadata; omitted on the add-command
  // path, which the backend treats as explicit manual entry.
  const saveCommand = async (
    cmd: string,
    link?: JumpLinkMeta,
  ): Promise<void> => {
    setSaving(true);
    setSaveError("");
    const g = group.trim() || null;
    // Normalize the environment to uppercase so "qa" and "QA" can never
    // become two separate environments (backend does the same).
    const env = environment.trim().toUpperCase() || null;
    const normalizedLabels = normalizeLabels(labels);
    try {
      let conflicts: PortConflict[] = [];
      if (isEdit && target) {
        const fresh = await parseCommand(cmd);
        conflicts = findPortConflicts(
          { id: target.config.id, forwards: fresh.forwards },
          tunnels,
        );
        await updateTunnel({
          ...fresh,
          id: target.config.id,
          name: name || fresh.name,
          group: g,
          environment: env,
          labels: normalizedLabels,
          jump_host_id: link?.jump_host_id ?? null,
          jump_host_manual: link?.jump_host_manual ?? true,
          identity_override: link?.identity_override ?? false,
        });
      } else {
        // Best-effort check: a parse failure here is left to the backend, which
        // parses the command again and reports the authoritative error.
        try {
          const parsed = await parseCommand(cmd);
          conflicts = findPortConflicts({ forwards: parsed.forwards }, tunnels);
        } catch {
          /* backend re-parses on save */
        }
        const wireLink: TunnelJumpLink | undefined = link
          ? {
              jump_host_id: link.jump_host_id,
              manual: link.jump_host_manual,
              identity_override: link.identity_override,
            }
          : undefined;
        await addTunnel(
          cmd,
          name || undefined,
          g,
          env,
          normalizedLabels,
          wireLink,
        );
      }
      onSaved();
      notifyPortConflicts(conflicts);
      onClose();
    } catch (e) {
      const msg = renderMsg(toMessage(e));
      setSaveError(msg);
      notify("error", i18n.t("editor.saveFailed", { detail: msg }));
    } finally {
      setSaving(false);
    }
  };

  // Command-tab link retention: keep the existing library link only when the
  // newly parsed first hop still matches it exactly; otherwise the explicit
  // edit switches the tunnel to manual entry (C-5/§5.6.3).
  const commandTabLink = async (): Promise<JumpLinkMeta | undefined> => {
    if (!isEdit || !target) return undefined;
    const originalId = target.config.jump_host_id;
    const linked =
      !!originalId &&
      !target.config.jump_host_manual &&
      jumpHosts.some((h) => h.id === originalId);
    if (!linked) return { jump_host_manual: true, identity_override: false };
    const fresh = await parseCommand(rawCommand);
    const first = resolveHops(fresh)[0];
    const matched =
      first && matchJumpHostId(first.user, first.host, first.port, jumpHosts);
    if (matched && matched === originalId) {
      return {
        jump_host_id: originalId ?? undefined,
        jump_host_manual: false,
        identity_override: target.config.identity_override ?? false,
      };
    }
    return { jump_host_manual: true, identity_override: false };
  };

  // Enter in any single-line input submits via the form's implicit submit
  // (the save button is the first submit button in DOM order). Enter inside
  // the command textarea still inserts a newline — the browser never fires
  // implicit submit from a textarea, and IME composition enters are ignored.
  const handleFormSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    void handleSave();
  };

  const handleSave = async (): Promise<void> => {
    if (saving) return;
    if (activeTab === "form") {
      setSubmitted(true);
      if (formErrors.length > 0) {
        focusFirstInvalid();
        return;
      }
      const r = formToCommand(formState, jumpHosts);
      if (!r.ok) return;
      // Non-blocking guard: a missing identity path only warns, matching the
      // jump host library behavior; the backend still validates at connect time.
      const identityPath = formState.identityFile.trim();
      const usesIdentity =
        formState.jumpMode === "manual" || formState.identityMode === "override";
      if (usesIdentity && identityPath) {
        try {
          if (!(await identityPathExists(identityPath))) {
            notify(
              "warn",
              i18n.t("editor.identityMissing", { path: identityPath }),
            );
          }
        } catch {
          // Best-effort check; never block saving.
        }
      }
      await saveCommand(r.command, formToJumpLink(formState, jumpHosts));
    } else {
      if (!rawCommand.trim() || parseError) return;
      let link: JumpLinkMeta | undefined;
      try {
        link = await commandTabLink();
      } catch (e) {
        notify(
          "error",
          i18n.t("editor.saveFailed", { detail: renderMsg(toMessage(e)) }),
        );
        return;
      }
      await saveCommand(rawCommand, link);
    }
  };

  const applySavedHostToForm = (host: JumpHost): void => {
    updateForm({
      jumpMode: "library",
      jumpHostId: host.id,
      jumpUser: host.user,
      jumpHost: host.host,
      jumpPort: String(host.port),
    });
  };

  return (
    <>
      <Overlay onClose={onClose}>
      <form className="dialog-body" onSubmit={handleFormSubmit}>
        <h2 className="dialog-title">
          {isEdit ? t("editor.editTitle") : t("editor.addTitle")}
        </h2>

        <div className="dialog-tabs">
          <div className="segmented">
            <button
              type="button"
              className="segmented__btn"
              aria-pressed={activeTab === "form"}
              onClick={() => handleSwitchTab("form")}
              disabled={formLocked}
              title={formLocked ? t("editor.tabLockedTitle") : undefined}
            >
              {t("editor.tabForm")}
            </button>
            <button
              type="button"
              className="segmented__btn"
              aria-pressed={activeTab === "command"}
              onClick={() => handleSwitchTab("command")}
            >
              {t("editor.tabCommand")}
            </button>
          </div>
        </div>

        {formLocked && (
          <div style={{ color: "var(--muted)", fontSize: 12, marginBottom: 0 }}>
            {t("editor.formLockedNote")}
          </div>
        )}

        {activeTab === "form" && (
          <div>
            <label className="field-label">{t("editor.jumpHostSection")}</label>
            <div className="segmented">
              <button
                type="button"
                className="segmented__btn"
                aria-pressed={formState.jumpMode === "library"}
                onClick={() => updateForm(switchJumpMode(formState, "library"))}
              >
                {t("editor.selectJumpHost")}
              </button>
              <button
                type="button"
                className="segmented__btn"
                aria-pressed={formState.jumpMode === "manual"}
                onClick={() => updateForm(switchJumpMode(formState, "manual"))}
              >
                {t("editor.manualMode")}
              </button>
            </div>

            {formState.jumpMode === "library" ? (
              <div className="jump-picker">
                <SelectField
                  value={formState.jumpHostId}
                  options={[
                    { value: "", label: t("editor.selectPlaceholder") },
                    ...jumpHosts.map((h) => ({
                      value: h.id,
                      label: `${h.alias} · ${h.user}@${h.host}:${h.port}`,
                    })),
                  ]}
                  onChange={(id) => {
                    updateForm(selectJumpHost(formState, jumpHosts.find((h) => h.id === id)));
                  }}
                  required
                  invalid={shownErrors("jumpHostId").length > 0}
                />
                <div className="jump-picker__actions">
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => setJumpHostEditor({ mode: "add" })}
                  >
                    {t("editor.newJumpHost")}
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={!pickedHost}
                    onClick={() =>
                      pickedHost &&
                      setJumpHostEditor({ mode: "edit", host: pickedHost })
                    }
                  >
                    {t("editor.editJumpHost")}
                  </button>
                </div>
                <ErrorHints errors={shownErrors("jumpHostId")} t={t} />
                {pickedHost && (
                  <div className="jump-summary">
                    {t("editor.jumpHostSummary", {
                      alias: pickedHost.alias,
                      address: `${pickedHost.user}@${pickedHost.host}:${pickedHost.port}`,
                    })}
                  </div>
                )}
              </div>
            ) : (
              <div>
                <label className="field-label">
                  {t("editor.jumpUserLabel")}
                  <span className="field-label__required" aria-hidden="true">*</span>
                </label>
                <input
                  value={formState.jumpUser}
                  onChange={(e) => updateForm({ jumpUser: e.target.value })}
                  placeholder={t("editor.jumpUserPlaceholder")}
                  className="input"
                  aria-required="true"
                  aria-invalid={shownErrors("jumpUser").length > 0}
                />
                <ErrorHints errors={shownErrors("jumpUser")} t={t} />

                <label className="field-label">
                  {t("editor.jumpHostLabel")}
                  <span className="field-label__required" aria-hidden="true">*</span>
                </label>
                <input
                  value={formState.jumpHost}
                  onChange={(e) => updateForm({ jumpHost: stripHostBrackets(e.target.value) })}
                  placeholder={t("editor.jumpHostPlaceholder")}
                  className="input"
                  aria-required="true"
                  aria-invalid={shownErrors("jumpHost").length > 0}
                />
                <ErrorHints errors={shownErrors("jumpHost")} t={t} />

                <label className="field-label">
                  {t("editor.jumpPortLabel")}
                  <span className="field-label__required" aria-hidden="true">*</span>
                </label>
                <input
                  value={formState.jumpPort}
                  onChange={(e) => updateForm({ jumpPort: e.target.value })}
                  placeholder="22"
                  className="input"
                  aria-required="true"
                  aria-invalid={shownErrors("jumpPort").length > 0}
                />
                <ErrorHints errors={shownErrors("jumpPort")} t={t} />
                <div className="field-hint">
                  {t("editor.manualHint")}
                </div>
              </div>
            )}

            <label className="field-label">{t("editor.forwardsLabel")}</label>
            {formState.forwards.map((f, i) => (
              <div key={i} style={{ marginBottom: 8 }}>
                <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                  <div style={{ width: 130 }}>
                    <input
                      value={f.localPort}
                      onChange={(e) => updateForward(i, { localPort: e.target.value })}
                      placeholder={t("editor.localPortPlaceholder")}
                      className="input"
                      aria-required="true"
                      aria-invalid={shownErrors(`forwards[${i}].localPort`).length > 0}
                    />
                    <ErrorHints errors={shownErrors(`forwards[${i}].localPort`)} t={t} />
                  </div>
                  <div style={{ flex: 1 }}>
                    <input
                      value={f.remoteHost}
                      onChange={(e) => updateForward(i, { remoteHost: e.target.value })}
                      placeholder={t("editor.remoteHostPlaceholder")}
                      className="input"
                      aria-required="true"
                      aria-invalid={shownErrors(`forwards[${i}].remoteHost`).length > 0}
                    />
                    <ErrorHints errors={shownErrors(`forwards[${i}].remoteHost`)} t={t} />
                  </div>
                  <div style={{ width: 130 }}>
                    <input
                      value={f.remotePort}
                      onChange={(e) => updateForward(i, { remotePort: e.target.value })}
                      placeholder={t("editor.remotePortPlaceholder")}
                      className="input"
                      aria-required="true"
                      aria-invalid={shownErrors(`forwards[${i}].remotePort`).length > 0}
                    />
                    <ErrorHints errors={shownErrors(`forwards[${i}].remotePort`)} t={t} />
                  </div>
                  <button type="button" onClick={() => removeForward(i)} className="btn btn--ghost">{t("common.delete")}</button>
                </div>
              </div>
            ))}
            <ErrorHints errors={shownErrors("forwards")} t={t} />
            <div style={{ marginTop: 8 }}>
              <button type="button" onClick={addForward} className="btn btn--ghost">{t("editor.addForward")}</button>
            </div>
            <div className="field-hint" style={{ marginTop: 8 }}>
              {t("editor.forwardsHint")}
            </div>

            <div style={{ marginTop: 12 }}>
              <button type="button" onClick={() => setAdvancedOpen((v) => !v)} className="btn btn--ghost">
                {advancedOpen ? "▾ " : "▸ "}{t("editor.advanced")}
                {shownErrors("identityFile").length > 0 && t("editor.advancedErrorSuffix")}
              </button>
              {advancedOpen && (
                <div style={{ marginTop: 8 }}>
                  <div className="checkbox-row">
                    <label className="radio-row">
                      <input
                        type="checkbox"
                        checked={formState.bindAll}
                        onChange={(e) => updateForm({ bindAll: e.target.checked })}
                      />
                      {t("editor.bindAllLabel")}
                    </label>
                    <span className="help-tip">
                      <button
                        type="button"
                        className="help-tip__trigger"
                        aria-label={t("editor.bindAllHelp")}
                      >
                        <Icon name="help" size={14} />
                      </button>
                      <span className="help-tip__bubble" aria-hidden="true">
                        {t("editor.bindAllHelp")}
                      </span>
                    </span>
                  </div>
                  {formState.jumpMode === "manual" ? (
                    <>
                      <label className="field-label">{t("editor.identityLabel")}</label>
                      <div className="field-with-action">
                        <input
                          value={formState.identityFile}
                          onChange={(e) => updateForm({ identityFile: e.target.value })}
                          placeholder={t("editor.identityPlaceholder")}
                          className="input"
                          list="te-identity-options"
                          aria-invalid={shownErrors("identityFile").length > 0}
                        />
                        <button
                          type="button"
                          className="btn btn--ghost"
                          onClick={browseIdentity}
                        >
                          {t("common.browse")}
                        </button>
                      </div>
                      <ErrorHints errors={shownErrors("identityFile")} t={t} />
                    </>
                  ) : (
                    <>
                      <label className="field-label">{t("editor.identityLabel")}</label>
                      <label className="radio-row">
                        <input
                          type="radio"
                          name="identity-mode"
                          checked={formState.identityMode === "inherit"}
                          onChange={() => updateForm({ identityMode: "inherit" })}
                        />
                        {t("editor.identityInherit")}
                      </label>
                      <label className="radio-row">
                        <input
                          type="radio"
                          name="identity-mode"
                          checked={formState.identityMode === "override"}
                          onChange={() => updateForm({ identityMode: "override" })}
                        />
                        {t("editor.identityOverride")}
                      </label>
                      {formState.identityMode === "override" && (
                        <>
                          <div className="field-with-action">
                            <input
                              value={formState.identityFile}
                              onChange={(e) =>
                                updateForm({ identityFile: e.target.value })
                              }
                              placeholder={t("editor.identityPlaceholder")}
                              className="input"
                              list="te-identity-options"
                              aria-invalid={shownErrors("identityFile").length > 0}
                            />
                            <button
                              type="button"
                              className="btn btn--ghost"
                              onClick={browseIdentity}
                            >
                              {t("common.browse")}
                            </button>
                          </div>
                          <ErrorHints errors={shownErrors("identityFile")} t={t} />
                        </>
                      )}
                      <div className="field-hint">
                        {t("editor.identityInheritHint")}
                      </div>
                    </>
                  )}
                  <datalist id="te-identity-options">
                    {identityCandidates.map((path) => (
                      <option key={path} value={path} />
                    ))}
                  </datalist>
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === "command" && (
          <>
            <label className="field-label">{t("editor.commandLabel")}</label>
            <textarea
              value={rawCommand}
              onChange={(e) => { setRawCommand(e.target.value); setCommandNote(""); }}
              placeholder={t("editor.commandPlaceholder")}
              className="input tunnel-editor__command"
            />

            {commandNote && (
              <div style={{ color: "var(--warn)", fontSize: 12, marginTop: 6 }}>
                {commandNote}
              </div>
            )}

            {parseError && (
              <div className="field-error">{parseError}</div>
            )}

            {preview && <PreviewPanel config={preview} />}
          </>
        )}

        <label className="field-label">{t("editor.nameLabel")}</label>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("editor.namePlaceholder")}
          className="input"
        />

        <label className="field-label">{t("editor.groupLabel")}</label>
        <input
          list="group-options"
          value={group}
          onChange={(e) => { setGroup(e.target.value); setEnvironment(""); }}
          placeholder={t("editor.groupPlaceholder")}
          className="input"
        />
        <datalist id="group-options">
          {groupOptions.map((g) => <option key={g} value={g} />)}
        </datalist>

        <label className="field-label">{t("editor.envLabel")}</label>
        <input
          list="env-options"
          value={environment}
          onChange={(e) => setEnvironment(e.target.value)}
          placeholder={t("editor.envPlaceholder")}
          className="input"
        />
        <datalist id="env-options">
          {envOptions.map((e) => <option key={e} value={e} />)}
        </datalist>

        <label className="field-label">{t("editor.labelsLabel")}</label>
        <LabelEditor
          labels={labels}
          onChange={setLabels}
          suggestions={labelOptions}
        />

        {saveError && (
          <div className="field-error" style={{ marginTop: 8 }}>{saveError}</div>
        )}

        <div className="dialog-actions">
          <button type="button" onClick={onClose} className="btn btn--ghost">{t("common.cancel")}</button>
          <button
            type="submit"
            disabled={saving}
            className="btn btn--primary"
          >
            {saving ? t("common.saving") : t("common.save")}
          </button>
        </div>
      </form>
    </Overlay>

      {/* Sibling overlay: the main form above stays mounted, so unsaved
          content survives add/edit/cancel of the jump host (A12). */}
      {jumpHostEditor && (
        <JumpHostEditor
          mode={jumpHostEditor.mode}
          host={jumpHostEditor.mode === "edit" ? jumpHostEditor.host : undefined}
          jumpHosts={jumpHosts}
          usageCount={
            jumpHostEditor.mode === "edit"
              ? countJumpHostUsage(tunnels, jumpHostEditor.host.id)
              : 0
          }
          notify={notify}
          onClose={() => setJumpHostEditor(null)}
          onSaved={(result) => {
            setJumpHostEditor(null);
            onJumpHostsChanged();
            applySavedHostToForm(result.host);
          }}
        />
      )}
    </>
  );
}

// Single preview renderer shared by every place a parse result is shown,
// so a command produced by the form tab and one pasted in the command tab
// always render identically. Kind-aware rows keep -D/-R/unknown distinct;
// multi-hop chains get one row per hop, single hop keeps the legacy line.
function PreviewPanel({ config }: { config: TunnelConfig }) {
  const { t } = useTranslation();
  const hops = resolveHops(config);
  return (
    <div style={{
      backgroundColor: "var(--bg)", border: "1px solid var(--line)",
      borderRadius: 6, padding: 12, marginTop: 8, fontSize: 12,
    }}>
      <div style={{ color: "var(--muted)", marginBottom: 6 }}>{t("preview.title")}</div>
      {hops.length > 1 ? (
        hops.map((h, i) => (
          <Row
            key={i}
            label={t("preview.hop", { index: i + 1 })}
            value={`${h.user}@${h.host}:${h.port}`}
          />
        ))
      ) : (
        <Row
          label={t("preview.jump")}
          value={`${config.jump_user}@${config.jump_host}:${config.jump_port}`}
        />
      )}
      {config.forwards.map((f, i) => (
        <Row
          key={i}
          label={t("preview.forward", { index: i + 1 })}
          value={describeForward(f, t)}
        />
      ))}
      {config.bind_all && (
        <Row label="-g" value={t("preview.bindAll")} />
      )}
    </div>
  );
}

// One-line description of a forward rule by kind. Unknown kinds come from
// a newer backend and are surfaced as unsupported instead of guessed.
// Takes the render-path `t` so a language switch re-renders the preview.
function describeForward(
  f: ForwardSpec,
  t: (key: string, params?: Record<string, unknown>) => string,
): string {
  switch (f.kind) {
    case "dynamic":
      return t("forwardDesc.dynamic", { localPort: f.local_port });
    case "remote":
      return t("forwardDesc.remote", {
        bind: f.remote_bind ? `${f.remote_bind}:` : "",
        listenPort: f.local_port,
        targetHost: f.remote_host,
        targetPort: f.remote_port,
      });
    case "local":
      return t("forwardDesc.local", {
        localPort: f.local_port,
        targetHost: f.remote_host,
        targetPort: f.remote_port,
      });
    default:
      return t("forwardDesc.unknown");
  }
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: "flex", gap: 8, marginBottom: 4 }}>
      <span style={{ color: "var(--faint)", minWidth: 70, flexShrink: 0 }}>{label}:</span>
      <span style={{ color: "var(--fg)", minWidth: 0, overflowWrap: "anywhere" }}>{value}</span>
    </div>
  );
}

// Per-field red hint lines under form inputs; codes are translated at
// render time so a language switch refreshes open editors. Empty-required
// errors are dropped here: those fields show the generic required style
// (asterisk + red border) instead of wording.
function ErrorHints({
  errors,
  t,
}: {
  errors: FormFieldError[];
  t: (key: string, params?: Record<string, unknown>) => string;
}) {
  const hints = errors.filter((e) => !isRequiredError(e.code));
  if (hints.length === 0) return null;
  return (
    <>
      {hints.map((e, i) => (
        <div key={i} className="field-error">
          {t(e.code, e.params)}
        </div>
      ))}
    </>
  );
}
