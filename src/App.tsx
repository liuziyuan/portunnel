import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  listTunnels, connectTunnel, disconnectTunnel, reconnectTunnel,
  deleteTunnel, deleteSavedPassword, onStateChanged, onPasswordRequired, onPassphraseRequired,
  onHostKeyRequired, cancelPassphrase, cancelHostKey, onNotice,
  exportTunnels, importTunnels, pickExportPath, pickImportPath,
  getGroupOrder, setGroupOrder as setGroupOrderAPI,
  getCollapsedGroups, setCollapsedGroups as setCollapsedGroupsAPI,
  getStartupWarning, listJumpHosts, onTrayHealthChanged, onTrayViewFailed,
  startJumpTest, cancelJumpTest, onJumpTestResult, clearJumpPassword,
  enterLightweightMode, leaveLightweightMode, minimizeToTray, quitApp,
} from "./api";
import type {
  PasswordRequiredPayload, PassphraseRequiredPayload, HostKeyRequiredPayload, NoticePayload,
} from "./api";
import type {
  JumpHost,
  JumpTestMode,
  JumpTestState,
  TunnelInfo,
} from "./types";
import i18n, {
  applyLanguage,
  renderMsg,
  savedLanguageChoice,
  toMessage,
  type LangChoice,
} from "./i18n";
import { testAdviceKey } from "./lib/authorizedKeys";
import { setTrayHealth, tallyTunnels } from "./lib/trayHealth";
import { setTrayUpdateVersion, syncTrayMenu } from "./lib/trayMenu";
import { useUpdater } from "./updater";
import {
  formatShortcut, matchShortcut, shortcutsFor,
  type ShortcutAction,
} from "./shortcuts";
import Header from "./components/Header";
import BusinessSidebar, {
  type BusinessPage,
} from "./components/BusinessSidebar";
import StatusBar from "./components/StatusBar";
import Toolbar from "./components/Toolbar";
import TunnelWorkspace from "./components/TunnelWorkspace";
import FloatingLayer from "./components/FloatingLayer";
import LabelFilterPopover from "./components/LabelFilterPopover";
import RowMenu from "./components/RowMenu";
import SelectedLabelsBar from "./components/SelectedLabelsBar";
import TunnelEditor from "./components/TunnelEditor";
import JumpHostsPage from "./components/JumpHostsPage";
import JumpHostRowMenu from "./components/JumpHostRowMenu";
import JumpHostEditor from "./components/JumpHostEditor";
import DeleteJumpHostDialog from "./components/DeleteJumpHostDialog";
import JumpKeysPanel from "./components/JumpKeysPanel";
import PasswordModal from "./components/PasswordModal";
import PassphraseModal from "./components/PassphraseModal";
import HostKeyModal from "./components/HostKeyModal";
import SettingsPage, {
  type SettingsSection,
} from "./components/settings/SettingsPage";
import UpdateBar from "./components/UpdateBar";
import {
  applyTheme,
  readSidebar,
  readTheme,
  readView,
  writeSidebar,
  writeTheme,
  writeView,
  type SidebarChoice,
  type ThemeChoice,
  type ViewChoice,
} from "./lib/prefs";
import {
  buildGroups,
  countLabelUsage,
  type LabelMatchMode,
  type StateBucket,
  type TunnelFilter,
} from "./lib/filtering";
import { countJumpHostUsage, jumpHostById } from "./lib/jumpHosts";
import {
  enqueuePrompt,
  removeJumpTestPrompts,
  removePromptById,
  removeReplacePrompts,
  removeTunnelPrompts,
} from "./lib/promptQueue";
import { buildSshCommand } from "./lib/sshCommand";
import { canExport } from "./lib/exportImport";

// ─── Banner (toast) feedback ───────────────────────────────────────────────────
// error / warn banners are persistent — the user must click ✕ to dismiss them.
// success / info banners auto-dismiss after a few seconds. Multiple banners
// stack instead of overwriting each other, so no error goes unnoticed.
export type BannerLevel = NoticePayload["level"] | "info";
interface Banner {
  id: number;
  level: BannerLevel;
  message: string;
}
export type Notify = (level: BannerLevel, message: string) => void;

type OverlayState =
  | { type: "labels"; anchor: DOMRect }
  | { type: "rowMenu"; tunnelId: string; anchor: DOMRect }
  | { type: "jumpHostRowMenu"; hostId: string; anchor: DOMRect };

// Tunnel-editor lifecycle (C5), mirroring jumpHostEditor's { mode } shape:
// add opens empty; edit/duplicate carry the prefill snapshot, but duplicate
// saves through the add path as a brand-new tunnel. One null state closes the
// editor, so every close path (Esc / cancel / save) converges on a single set
// and nothing can be left behind (B7).
type TunnelEditorState =
  | { mode: "add" }
  | { mode: "edit"; target: TunnelInfo }
  | { mode: "duplicate"; source: TunnelInfo };

type Page = BusinessPage | "settings";

const AUTO_DISMISS_MS = 6000;

export default function App() {
  const { t } = useTranslation();
  const [tunnels, setTunnels] = useState<TunnelInfo[]>([]);
  const [jumpHosts, setJumpHosts] = useState<JumpHost[]>([]);
  const [tunnelEditor, setTunnelEditor] = useState<TunnelEditorState | null>(null);
  // Backend prompts are queued instead of kept in single slots: parallel
  // connects (e.g. tray "connect all") can raise several prompts at once, and
  // overwriting one would lose its backend wait slot (up to 5 min). Only the
  // queue head is shown; closing/cancelling it reveals the next.
  const [passwordQueue, setPasswordQueue] = useState<PasswordRequiredPayload[]>([]);
  const [passphraseQueue, setPassphraseQueue] = useState<PassphraseRequiredPayload[]>([]);
  const [hostKeyQueue, setHostKeyQueue] = useState<HostKeyRequiredPayload[]>([]);
  const pendingPassword = passwordQueue[0] ?? null;
  const pendingPassphrase = passphraseQueue[0] ?? null;
  const pendingHostKey = hostKeyQueue[0] ?? null;
  const [banners, setBanners] = useState<Banner[]>([]);
  const [groupOrder, setGroupOrder] = useState<string[]>([]);
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([]);
  const [theme, setTheme] = useState<ThemeChoice>(readTheme);
  const [view, setViewState] = useState<ViewChoice>(readView);
  const [page, setPage] = useState<Page>("tunnels");
  const [settingsReturnPage, setSettingsReturnPage] = useState<BusinessPage>("tunnels");
  const [settingsSection, setSettingsSection] =
    useState<SettingsSection>("appearance");
  // Bumped on every open-settings request so the page remounts at the
  // requested section even when it is already visible (e.g. header button
  // while the user navigated to another section).
  const [settingsNonce, setSettingsNonce] = useState(0);
  const [sidebar, setSidebar] = useState<SidebarChoice>(readSidebar);
  const [jumpHostEditor, setJumpHostEditor] =
    useState<{ mode: "add" } | { mode: "edit"; host: JumpHost } | null>(null);
  const [deleteJumpHostTarget, setDeleteJumpHostTarget] = useState<JumpHost | null>(null);
  // Jump-test states (B3.1/B3.2): per-host four-state badge, in-memory only —
  // an empty map at startup means "untested" and never touches storage.
  const [jumpTestStates, setJumpTestStates] = useState<Map<string, JumpTestState>>(new Map());
  // The authorized-keys panel host (B9): null = closed. Closing always
  // unmounts the panel component, whose cleanup calls closeJumpPanel (JD2).
  const [jumpKeysPanel, setJumpKeysPanel] = useState<JumpHost | null>(null);
  const [langChoice, setLangChoice] = useState<LangChoice>(savedLanguageChoice);
  const [query, setQuery] = useState("");
  const [stateFilter, setStateFilter] = useState<StateBucket>("all");
  const [selectedLabels, setSelectedLabels] = useState<string[]>([]);
  const [matchMode, setMatchMode] = useState<LabelMatchMode>("and");
  const [overlay, setOverlay] = useState<OverlayState | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const labelBtnRef = useRef<HTMLButtonElement>(null);
  const bannerIdRef = useRef(0);

  // Theme is applied after mount as an idempotent complement to the inline
  // pre-mount script in index.html (e.g. storage was unavailable there).
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const dismissBanner = useCallback((id: number) => {
    setBanners((prev) => prev.filter((b) => b.id !== id));
  }, []);

  const notify: Notify = useCallback((level, message) => {
    const id = ++bannerIdRef.current;
    setBanners((prev) => [...prev, { id, level, message }]);
    if (level === "success" || level === "info") {
      setTimeout(() => dismissBanner(id), AUTO_DISMISS_MS);
    }
  }, [dismissBanner]);

  // In-app auto-update orchestration (提案-自动更新.md): startup + 24h silent
  // checks, the update bar, and the confirm-then-install flow all live in the
  // hook; App only wires it to the UI.
  const updater = useUpdater(notify);

  // Keep a ref mirror of `tunnels` so the state-changed listener (registered
  // once) can look up a tunnel's display name without going stale.
  const tunnelsRef = useRef<TunnelInfo[]>([]);
  useEffect(() => { tunnelsRef.current = tunnels; }, [tunnels]);

  // Same for the jump host library: the test-result listener drops results
  // for hosts that no longer exist (row deleted mid-test).
  const jumpHostsRef = useRef<JumpHost[]>([]);
  useEffect(() => { jumpHostsRef.current = jumpHosts; }, [jumpHosts]);

  // Track each tunnel's previous state type so we only pop a banner on the
  // transition INTO "Failed" (not on every re-render / re-emit while it stays
  // failed), and never on reconnect churn.
  const prevStateRef = useRef<Map<string, string>>(new Map());

  // The backend switches the tray icon by itself; the menu/tooltip words are
  // ours, so every trigger re-syncs one deduplicated description (lib/trayMenu).
  const syncTray = useCallback(
    () =>
      syncTrayMenu().catch((e) => notify("warn", renderMsg(toMessage(e)))),
    [notify],
  );

  // Update item state: only while a new version is available and not
  // postponed (hidden during downloading/installing).
  useEffect(() => {
    setTrayUpdateVersion(updater.trayVersion);
    syncTray();
  }, [updater.trayVersion, syncTray]);

  const reload = useCallback(async () => {
    try {
      const list = await listTunnels();
      setTunnels(list);
      // Startup value for the tray description: the webview may mount after
      // the first health broadcasts. Same rule as the backend, trayHealth.ts.
      setTrayHealth(tallyTunnels(list));
      syncTray();
    } catch (e) {
      notify("error", i18n.t("banner.loadTunnelsFailed", { detail: renderMsg(toMessage(e)) }));
    }
    try {
      setGroupOrder(await getGroupOrder());
    } catch (e) {
      notify("error", i18n.t("banner.loadGroupOrderFailed", { detail: renderMsg(toMessage(e)) }));
    }
    try {
      setCollapsedGroups(await getCollapsedGroups());
    } catch (e) {
      notify("error", i18n.t("banner.loadCollapsedFailed", { detail: renderMsg(toMessage(e)) }));
    }
    try {
      setJumpHosts(await listJumpHosts());
    } catch (e) {
      notify("error", i18n.t("banner.loadJumpHostsFailed", { detail: renderMsg(toMessage(e)) }));
    }
  }, [notify, syncTray]);

  useEffect(() => {
    reload();
    getStartupWarning()
      .then((ws) => {
        for (const w of ws) notify("warn", renderMsg(w));
      })
      .catch(() => {});

    // Re-apply the persisted language choice once at mount: idempotent for
    // i18next, and it rebuilds the tray menu/tooltip and window title from the
    // backend's zh fallback into the user's actual language (A2/R4). The sync
    // itself is serialized and deduplicated, so any health/update change that
    // lands while it is in flight is applied afterwards.
    applyLanguage(savedLanguageChoice()).catch((e) =>
      notify("warn", renderMsg(toMessage(e)))
    );

    const unState = onStateChanged(({ id, state }) => {
      setTunnels((prev) => prev.map((t) => t.config.id === id ? { ...t, state } : t));

      // D6: leaving "Connecting" means the backend is no longer waiting on any
      // prompt of this attempt (answered, timed out or aborted). Drop this
      // tunnel's queued prompts; jump-test and key-replace prompts are skipped.
      if (state.type !== "Connecting") {
        setPasswordQueue((prev) => removeTunnelPrompts(prev, id));
        setPassphraseQueue((prev) => removeTunnelPrompts(prev, id));
        setHostKeyQueue((prev) => removeTunnelPrompts(prev, id));
      }

      const prevType = prevStateRef.current.get(id);
      prevStateRef.current.set(id, state.type);
      if (state.type === "Failed" && prevType !== "Failed") {
        const name = tunnelsRef.current.find((t) => t.config.id === id)?.config.name ?? id;
        notify("error", i18n.t("banner.tunnelFailed", { name, reason: renderMsg(state.message) }));
      }
    });

    const unPw = onPasswordRequired((payload) => {
      setOverlay(null);
      setPasswordQueue((prev) => enqueuePrompt(prev, payload));
      // D5: a prompt that arrives while lightweight mode is on would sit in a
      // hidden window for up to 5 minutes. Bring the window back so the user
      // can answer it (idempotent with the backend's own ensure_visible pass).
      leaveLightweightMode().catch((e) =>
        notify("error", renderMsg(toMessage(e)))
      );
    });

    const unPp = onPassphraseRequired((payload) => {
      setOverlay(null);
      setPassphraseQueue((prev) => enqueuePrompt(prev, payload));
      // Same lightweight-mode rule as the password prompt: never leave a
      // prompt waiting in a hidden window.
      leaveLightweightMode().catch((e) =>
        notify("error", renderMsg(toMessage(e)))
      );
    });

    const unHk = onHostKeyRequired((payload) => {
      setOverlay(null);
      setHostKeyQueue((prev) => enqueuePrompt(prev, payload));
      // Same lightweight-mode rule as the password prompt: never leave a
      // confirmation waiting in a hidden window.
      leaveLightweightMode().catch((e) =>
        notify("error", renderMsg(toMessage(e)))
      );
    });

    const unNotice = onNotice(({ level, message }) => {
      notify(level, renderMsg(message));
    });

    // Counts behind the tray icon; the icon itself is switched on the backend.
    const unTray = onTrayHealthChanged((health) => {
      setTrayHealth(health);
      syncTray();
    });

    // Tray "N failed tunnels" item: the backend already showed the window.
    // Switch to the tunnel page with only the failed filter active; overlays
    // and dialogs are deliberately left untouched (D2).
    const unViewFailed = onTrayViewFailed(() => {
      setPage("tunnels");
      setQuery("");
      setStateFilter("failed");
      setSelectedLabels([]);
    });

    // Jump-test results (B3): four-state writes plus banners. verified →
    // auto-dismiss success; cancelled → back to idle, no banner (the user
    // asked for it); every failure kind (including the internal "failed"
    // fallback) → failed row state + persistent error banner with the reason
    // and the kind-specific advice (B3.4). Results for deleted hosts are
    // dropped.
    const unJump = onJumpTestResult(({ host_id, outcome }) => {
      const host = jumpHostsRef.current.find((h) => h.id === host_id);
      if (!host) return;
      if (outcome.kind === "verified") {
        setJumpTestStates(
          (prev) => new Map(prev).set(host_id, {
            status: "verified",
            pubkey_uploaded: outcome.pubkey_uploaded,
          }),
        );
        notify("success", i18n.t("banner.jumpTestVerified", { alias: host.alias }));
        return;
      }
      if (outcome.kind === "cancelled") {
        setJumpTestStates((prev) => new Map(prev).set(host_id, { status: "idle" }));
        return;
      }
      const message = outcome.message ?? {
        code: "commandFailed" as const,
        params: { detail: outcome.kind },
      };
      // The test has ended (failed, host-key rejected/mismatched, or timed
      // out), so the backend is no longer waiting on any of its prompts. Drop
      // them from all three queues instead of leaving stale modals on screen.
      setPasswordQueue((prev) => removeJumpTestPrompts(prev, host_id));
      setPassphraseQueue((prev) => removeJumpTestPrompts(prev, host_id));
      setHostKeyQueue((prev) => removeJumpTestPrompts(prev, host_id));
      setJumpTestStates(
        (prev) => new Map(prev).set(host_id, {
          status: "failed",
          kind: outcome.kind,
          message,
        }),
      );
      notify("error", i18n.t("banner.jumpTestFailed", {
        alias: host.alias,
        reason: `${renderMsg(message)} ${i18n.t(testAdviceKey(outcome.kind))}`,
      }));
    });

    return () => {
      unState.then((fn) => fn());
      unPw.then((fn) => fn());
      unPp.then((fn) => fn());
      unHk.then((fn) => fn());
      unNotice.then((fn) => fn());
      unTray.then((fn) => fn());
      unViewFailed.then((fn) => fn());
      unJump.then((fn) => fn());
    };
  }, [reload, notify, syncTray]);

  const wrap = (fn: () => Promise<void>) => () =>
    fn().catch((e) => notify("error", renderMsg(toMessage(e))));

  const handleConnect    = (id: string) => wrap(() => connectTunnel(id))();
  const handleDisconnect = (id: string) => wrap(() => disconnectTunnel(id))();
  const handleReconnect  = (id: string) => wrap(() => reconnectTunnel(id))();

  const handleDelete = async (id: string) => {
    setOverlay(null);
    try { await deleteTunnel(id); await reload(); }
    catch (e) { notify("error", i18n.t("banner.deleteFailed", { detail: renderMsg(toMessage(e)) })); }
  };

  // Clear every saved keychain password for this tunnel (jump chain + :22
  // target hosts). The tunnel keeps running; the next connect will prompt.
  const handleClearPassword = async (id: string, name: string) => {
    setOverlay(null);
    try {
      await deleteSavedPassword(id);
      notify("success", i18n.t("banner.passwordCleared", { name }));
    } catch (e) {
      notify("error", i18n.t("banner.clearPasswordFailed", { detail: renderMsg(toMessage(e)) }));
    }
  };

  // The export file embeds keychain passwords in PLAINTEXT — remind the user
  // to treat it like a password in the success banner.
  const handleExport = async () => {
    if (!canExport(tunnels.length, jumpHosts.length)) {
      notify("warn", i18n.t("banner.noExportableItems"));
      return;
    }
    try {
      const path = await pickExportPath();
      if (!path) return; // user cancelled the dialog
      const summary = await exportTunnels(path);
      notify("success", i18n.t("banner.exportSuccess", {
        count: summary.tunnels,
        jumpHosts: summary.jump_hosts,
        path,
      }));
    } catch (e) {
      notify("error", i18n.t("banner.exportFailed", { detail: renderMsg(toMessage(e)) }));
    }
  };

  // Merge import: conflicting tunnels (same id or name) are skipped untouched.
  // A dialog cancel (null path) exits silently.
  const handleImport = async () => {
    try {
      const path = await pickImportPath();
      if (!path) return;
      const s = await importTunnels(path);
      await reload();
      if (s.warnings.length > 0) {
        notify("warn", i18n.t("banner.importWarnings", {
          warnings: s.warnings.map(renderMsg).join(i18n.t("common.listSeparator")),
        }));
      }
      if (s.skipped > 0) {
        // warn is persistent (no auto-dismiss) — the skipped-name list needs
        // to stay readable while the user checks it against the tunnel list.
        notify("warn", i18n.t("banner.importSkipped", {
          imported: s.imported,
          jumpHosts: s.jump_hosts_imported,
          skipped: s.skipped,
          names: s.skipped_names.join(i18n.t("common.nameSeparator")),
        }));
      } else {
        notify("success", i18n.t("banner.importSuccess", {
          imported: s.imported,
          jumpHosts: s.jump_hosts_imported,
        }));
      }
    } catch (e) {
      notify("error", i18n.t("banner.importFailed", { detail: renderMsg(toMessage(e)) }));
    }
  };

  // Group drag reorder: update locally for instant feedback, persist in the
  // background; a persistence failure leaves the local order in place and
  // just surfaces a banner (the next app start reloads the saved order).
  const handleGroupOrderChange = (order: string[]) => {
    setGroupOrder(order);
    setGroupOrderAPI(order).catch((e) =>
      notify("error", i18n.t("banner.saveGroupOrderFailed", { detail: renderMsg(toMessage(e)) }))
    );
  };

  // Collapse state is likewise local-first, persisted in the background.
  const handleCollapsedChange = (groups: string[]) => {
    setCollapsedGroups(groups);
    setCollapsedGroupsAPI(groups).catch((e) =>
      notify("error", i18n.t("banner.saveCollapsedFailed", { detail: renderMsg(toMessage(e)) }))
    );
  };

  // ─── View / filter / overlay state (R3/R6/R7) ────────────────────────────
  const closeOverlay = useCallback(() => setOverlay(null), []);

  const handleViewChange = (next: ViewChoice) => {
    setViewState(next);
    writeView(next);
    setOverlay(null);
  };

  const filtering =
    query.trim() !== "" || stateFilter !== "all" || selectedLabels.length > 0;
  const filter = useMemo<TunnelFilter>(
    () => ({
      query,
      state: stateFilter,
      labels: selectedLabels,
      matchMode,
    }),
    [query, stateFilter, selectedLabels, matchMode],
  );
  const labelUsages = useMemo(() => countLabelUsage(tunnels), [tunnels]);
  const jumpHostsById = useMemo(() => jumpHostById(jumpHosts), [jumpHosts]);
  const jumpHostUsage = useMemo(
    () =>
      new Map(
        jumpHosts.map((host) => [host.id, countJumpHostUsage(tunnels, host.id)]),
      ),
    [tunnels, jumpHosts],
  );
  const selectedLabelItems = selectedLabels.map((key) => ({
    key,
    label: labelUsages.get(key)?.label ?? key,
  }));

  const allGroupKeys = useMemo(
    () => buildGroups(tunnels, groupOrder).map((g) => g.key),
    [tunnels, groupOrder],
  );
  const collapsedSet = useMemo(() => new Set(collapsedGroups), [collapsedGroups]);
  const anyExpanded = allGroupKeys.some((key) => !collapsedSet.has(key));

  const expandAll = () =>
    handleCollapsedChange(
      Array.from(new Set(collapsedGroups.filter((k) => !allGroupKeys.includes(k)))),
    );
  const collapseAll = () =>
    handleCollapsedChange(Array.from(new Set([...collapsedGroups, ...allGroupKeys])));

  const handleToggleLabels = (anchor: DOMRect) =>
    setOverlay((prev) =>
      prev?.type === "labels" ? null : { type: "labels", anchor },
    );
  const handleOpenRowMenu = (id: string, anchor: DOMRect) =>
    setOverlay((prev) =>
      prev?.type === "rowMenu" && prev.tunnelId === id
        ? null
        : { type: "rowMenu", tunnelId: id, anchor },
    );
  const handleOpenJumpHostRowMenu = (hostId: string, anchor: DOMRect) =>
    setOverlay((prev) =>
      prev?.type === "jumpHostRowMenu" && prev.hostId === hostId
        ? null
        : { type: "jumpHostRowMenu", hostId, anchor },
    );
  const toggleSelectedLabel = (key: string) =>
    setSelectedLabels((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );

  // Result-bar / group-header bulk actions (R4.5/R7.4): run every call, then
  // report one aggregated banner when some failed.
  const handleBulk = async (
    action: "connect" | "disconnect",
    ids: string[],
  ): Promise<void> => {
    if (ids.length === 0) return;
    const results = await Promise.allSettled(
      ids.map((id) => (action === "connect" ? connectTunnel(id) : disconnectTunnel(id))),
    );
    const failures = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    if (failures.length > 0) {
      notify("error", i18n.t("banner.bulkFailed", {
        failed: failures.length,
        total: ids.length,
        detail: renderMsg(toMessage(failures[0].reason)),
      }));
    }
  };

  const openAdd = () => {
    setOverlay(null);
    setTunnelEditor({ mode: "add" });
  };
  const openSettings = (section: SettingsSection = "appearance") => {
    setOverlay(null);
    if (page !== "settings") setSettingsReturnPage(page);
    setSettingsSection(section);
    setSettingsNonce((n) => n + 1);
    setPage("settings");
  };
  const closeSettings = () => setPage(settingsReturnPage);

  const toggleSidebar = () => {
    const next: SidebarChoice =
      sidebar === "expanded" ? "collapsed" : "expanded";
    setSidebar(next);
    writeSidebar(next);
  };

  const handleThemeChange = (choice: ThemeChoice) => {
    setTheme(choice);
    writeTheme(choice);
    applyTheme(choice);
  };

  const selectLanguage = (choice: LangChoice) => {
    setLangChoice(choice);
    applyLanguage(choice).catch((e) =>
      notify("warn", renderMsg(toMessage(e))),
    );
  };

  // R8.8/C5: only theme, view and language are reset.
  const handleResetDefaults = () => {
    handleThemeChange("system");
    handleViewChange("cards");
    selectLanguage("auto");
  };

  const projectCount = allGroupKeys.length;
  const connectedCount = tunnels.filter((t) => t.state.type === "Connected").length;

  // User clicked ✕ / Cancel on the password prompt: route by the prompt's
  // explicit origin (D5/B5.2). A jump-test prompt gives up on the TEST
  // (cancel_jump_test — NEVER disconnect_tunnel, tests share nothing with
  // tunnels); any other prompt keeps the existing tunnel semantics (give up
  // on this login attempt = disconnect, otherwise the backend waits up to
  // 5 minutes and the tunnel sits on a dead yellow light).
  const handlePasswordCancel = () => {
    if (!pendingPassword) return;
    const { id, source, hostId } = pendingPassword;
    setPasswordQueue((prev) => removePromptById(prev, id));
    if (source === "jumpTest" && hostId) {
      cancelJumpTest(hostId).catch((e) =>
        notify("error", i18n.t("banner.cancelConnectFailed", { detail: renderMsg(toMessage(e)) }))
      );
    } else {
      disconnectTunnel(id).catch((e) =>
        notify("error", i18n.t("banner.cancelConnectFailed", { detail: renderMsg(toMessage(e)) }))
      );
    }
  };

  // User gave up on the private-key passphrase prompt: same routing and
  // abort semantics as the password prompt (cancel = give up the connection
  // attempt / the jump test, never a mere UI hide). `cancel_passphrase` drops
  // the waiting slot immediately (also covers the key-replace verification,
  // whose cancel has no tunnel/test to route through).
  const handlePassphraseCancel = () => {
    if (!pendingPassphrase) return;
    const { id, source, hostId } = pendingPassphrase;
    setPassphraseQueue((prev) => removePromptById(prev, id));
    if (source === "replace") {
      // Key-replace verification has no tunnel nor running test to abort:
      // dropping the wait slot ends the verification as cancelled.
      cancelPassphrase(id).catch((e) =>
        notify("error", i18n.t("banner.cancelConnectFailed", { detail: renderMsg(toMessage(e)) }))
      );
      return;
    }
    if (source === "jumpTest" && hostId) {
      cancelJumpTest(hostId).catch((e) =>
        notify("error", i18n.t("banner.cancelConnectFailed", { detail: renderMsg(toMessage(e)) }))
      );
    } else {
      disconnectTunnel(id).catch((e) =>
        notify("error", i18n.t("banner.cancelConnectFailed", { detail: renderMsg(toMessage(e)) }))
      );
    }
  };

  // User closed the host-key confirmation without answering: abort the
  // connection attempt / jump test (same routing as the password prompt).
  const handleHostKeyCancel = () => {
    if (!pendingHostKey) return;
    const { id, source, hostId } = pendingHostKey;
    setHostKeyQueue((prev) => removePromptById(prev, id));
    if (source === "replace") {
      cancelHostKey(id).catch((e) =>
        notify("error", i18n.t("banner.cancelConnectFailed", { detail: renderMsg(toMessage(e)) }))
      );
      return;
    }
    if (source === "jumpTest" && hostId) {
      cancelJumpTest(hostId).catch((e) =>
        notify("error", i18n.t("banner.cancelConnectFailed", { detail: renderMsg(toMessage(e)) }))
      );
    } else {
      disconnectTunnel(id).catch((e) =>
        notify("error", i18n.t("banner.cancelConnectFailed", { detail: renderMsg(toMessage(e)) }))
      );
    }
  };

  // ─── Jump-test entries (B1/B5.3/B6.1) ────────────────────────────────────
  // Soft mutex: while ANY test is running or a password modal is up, every
  // test/panel entry is disabled (the backend's JumpTestAlreadyRunning is the
  // hard fallback).
  const testEntryDisabled =
    pendingPassword !== null ||
    pendingPassphrase !== null ||
    pendingHostKey !== null ||
    Array.from(jumpTestStates.values()).some((s) => s.status === "running");

  // Optimistically mark the row running, then let the backend registration
  // speak: a conflict (or any error) rolls the row back to its previous
  // (idle) state with a banner — the state never lies about a real task.
  const startJumpTestFor = useCallback(
    (host: JumpHost, mode: JumpTestMode) => {
      if (testEntryDisabled) return;
      setJumpTestStates((prev) => new Map(prev).set(host.id, { status: "running" }));
      startJumpTest(host.id, mode).catch((e) => {
        setJumpTestStates((prev) => {
          const next = new Map(prev);
          next.delete(host.id);
          return next;
        });
        notify("error", renderMsg(toMessage(e)));
      });
    },
    [testEntryDisabled, notify],
  );

  const cancelJumpTestFor = useCallback(
    (hostId: string) => {
      cancelJumpTest(hostId).catch((e) =>
        notify("error", renderMsg(toMessage(e)))
      );
      // If this host's prompt (its current head, or any queued prompt) is up,
      // close it with the cancel (§4.4); the cancelled result event drops the
      // row back to idle. Removing the head reveals the next queued prompt.
      setPasswordQueue((prev) => removeJumpTestPrompts(prev, hostId));
      setPassphraseQueue((prev) => removeJumpTestPrompts(prev, hostId));
      setHostKeyQueue((prev) => removeJumpTestPrompts(prev, hostId));
    },
    [notify],
  );

  // Clear key-replace verification prompts once replace_authorized_key has
  // settled (success, failure or timeout): the backend wait slot is gone.
  const clearReplacePrompts = useCallback((hostId: string) => {
    setPasswordQueue((prev) => removeReplacePrompts(prev, hostId));
    setPassphraseQueue((prev) => removeReplacePrompts(prev, hostId));
    setHostKeyQueue((prev) => removeReplacePrompts(prev, hostId));
  }, []);

  // "Manage keys" (B9.2): open the panel and start a panel-mode test on the
  // shared registry. The panel switches to ready when the verified event for
  // this host arrives.
  const openJumpKeysPanel = useCallback(
    (host: JumpHost) => {
      setOverlay(null);
      setJumpKeysPanel(host);
      startJumpTestFor(host, "panel");
    },
    [startJumpTestFor],
  );

  // B7.2: copy the standard ssh command; the command builder is the pure
  // function under src/lib/sshCommand.ts.
  const handleCopySsh = useCallback(
    (host: JumpHost) => {
      const cmd = buildSshCommand(host);
      navigator.clipboard
        .writeText(cmd)
        .then(() => notify("success", i18n.t("banner.sshCopied")))
        .catch((e) =>
          notify("error", i18n.t("banner.copyFailed", { detail: String(e) })),
        );
    },
    [notify],
  );

  // B8: clear the keychain password saved for this jump host (idempotent).
  const handleClearJumpPassword = useCallback(
    (host: JumpHost) => {
      clearJumpPassword(host.id)
        .then(() =>
          notify("success", i18n.t("banner.jumpPasswordCleared", { alias: host.alias })),
        )
        .catch((e) =>
          notify("error", renderMsg(toMessage(e))),
        );
    },
    [notify],
  );

  // Forgetting a deleted host's test state keeps the map from resurrecting a
  // stale badge when a host with the same id ever reappears (it cannot, but
  // the hygiene is free).
  const handleJumpHostDeleted = useCallback(
    (id: string) => {
      setJumpTestStates((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      reload();
    },
    [reload],
  );

  // Global shortcuts (C12 + lightweight mode): one window-level keydown
  // listener dispatches the action mapped by shortcuts.ts. The latest state
  // and dispatch are read through a ref so the listener never sees stale
  // dialog/page state.
  //
  // Esc priority: overlay → jump host editor → delete dialog → backend
  // prompt dialogs (host key → passphrase → password; their modals render
  // above the keys panel and must close before it) → keys panel (unmount
  // cleanup calls closeJumpPanel) → tunnel editor → settings return.
  // FloatingLayer / MoreMenu close themselves from a capture-phase Esc
  // handler, and the nested JumpHostEditor swallows Esc in capture phase, so
  // this branch only runs for the remaining surfaces.
  const dialogOpen =
    tunnelEditor !== null ||
    pendingPassword !== null ||
    pendingPassphrase !== null ||
    pendingHostKey !== null ||
    jumpHostEditor !== null ||
    deleteJumpHostTarget !== null ||
    jumpKeysPanel !== null;

  const dispatchShortcut = useCallback((action: ShortcutAction) => {
    switch (action) {
      case "lightweight":
        enterLightweightMode().catch((e) =>
          notify("error", renderMsg(toMessage(e)))
        );
        break;
      case "quit":
        quitApp().catch((e) => notify("error", renderMsg(toMessage(e))));
        break;
      case "minimize":
        minimizeToTray().catch((e) => notify("error", renderMsg(toMessage(e))));
        break;
      case "quitHint":
        notify("info", i18n.t("banner.quitHint", {
          shortcut: formatShortcut(shortcutsFor("quit")[0]),
        }));
        break;
      // Dialog-gated actions: lightweight / quit / minimize / Esc still work
      // while a dialog is open; everything below does not.
      case "newTunnel":
        if (dialogOpen) break;
        openAdd();
        break;
      case "search":
        if (dialogOpen) break;
        // Search only exists on the tunnels page; leave settings/jump hosts.
        if (page !== "tunnels") setPage("tunnels");
        requestAnimationFrame(() => {
          searchRef.current?.focus();
          searchRef.current?.select();
        });
        break;
      case "settings":
        if (dialogOpen) break;
        if (page === "settings") {
          setPage(settingsReturnPage);
        } else {
          openSettings();
        }
        break;
      case "closeDialog":
        if (overlay) { setOverlay(null); break; }
        if (jumpHostEditor) { setJumpHostEditor(null); break; }
        if (deleteJumpHostTarget) { setDeleteJumpHostTarget(null); break; }
        // Prompt dialogs sit above the keys panel (same backdrop z-index, DOM
        // order), so Esc must cancel the prompt first; only then the panel.
        if (pendingHostKey) { handleHostKeyCancel(); break; }
        if (pendingPassphrase) { handlePassphraseCancel(); break; }
        if (pendingPassword) { handlePasswordCancel(); break; }
        // Keys panel: nulling unmounts it; the panel's cleanup invokes
        // close_jump_panel (which per JD2 also cancels a running test).
        if (jumpKeysPanel) { setJumpKeysPanel(null); break; }
        if (tunnelEditor) { setTunnelEditor(null); break; }
        if (page === "settings") setPage(settingsReturnPage);
        break;
    }
  }, [
    dialogOpen, overlay, jumpHostEditor, deleteJumpHostTarget, jumpKeysPanel,
    page, pendingPassword, pendingPassphrase, pendingHostKey, tunnelEditor,
    settingsReturnPage, notify,
    handlePasswordCancel, handlePassphraseCancel, handleHostKeyCancel,
  ]);

  const dispatchRef = useRef(dispatchShortcut);
  useEffect(() => { dispatchRef.current = dispatchShortcut; });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const action = matchShortcut(e, e.target);
      if (!action) return;
      e.preventDefault();
      dispatchRef.current(action);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const onJumpHostsPage = page === "jumpHosts";
  const headerAdd = onJumpHostsPage
    ? () => {
        setOverlay(null);
        setJumpHostEditor({ mode: "add" });
      }
    : openAdd;
  const headerAddLabel = onJumpHostsPage ? t("header.addJumpHost") : t("header.add");

  return (
    <div className="app-shell">
      <Header
        onExport={handleExport}
        onImport={handleImport}
        onOpenSettings={() => openSettings()}
        onAdd={headerAdd}
        addLabel={headerAddLabel}
      />

      {/* Feedback banners: stack of error/warn (persistent, click ✕) and
          success (auto-dismiss) — newest at the bottom. */}
      {banners.map((b) => (
        <Banner key={b.id} level={b.level} message={b.message} onClose={() => dismissBanner(b.id)} />
      ))}

      {/* Update bar: pinned like the banners, blue to stay out of their
          error/warn/success semantics. Rendered between them and <main>. */}
      {updater.barVisible && updater.update && (
        <UpdateBar
          version={updater.update.version}
          phase={updater.phase}
          progress={updater.progress}
          onInstall={updater.install}
          onPostpone={updater.postpone}
          onOpenInstallGuide={() => openSettings("update")}
        />
      )}

      <div className="app-shell__body">
        {page !== "settings" && (
          <BusinessSidebar
            page={page}
            collapsed={sidebar === "collapsed"}
            onNavigate={(next) => {
              setOverlay(null);
              setPage(next);
            }}
            onToggle={toggleSidebar}
          />
        )}

        <div className="app-content">
          {page === "tunnels" && (
            <>
              <Toolbar
                tunnels={tunnels}
                query={query}
                onQueryChange={setQuery}
                stateFilter={stateFilter}
                onStateFilterChange={setStateFilter}
                selectedLabelCount={selectedLabels.length}
                labelsOpen={overlay?.type === "labels"}
                onToggleLabels={handleToggleLabels}
                filtering={filtering}
                anyExpanded={anyExpanded}
                onExpandAll={expandAll}
                onCollapseAll={collapseAll}
                view={view}
                onViewChange={handleViewChange}
                searchRef={searchRef}
                labelBtnRef={labelBtnRef}
              />

              {selectedLabels.length > 0 && (
                <SelectedLabelsBar
                  labels={selectedLabelItems}
                  matchMode={matchMode}
                  onRemove={toggleSelectedLabel}
                  onToggleMode={() =>
                    setMatchMode((m) => (m === "and" ? "any" : "and"))
                  }
                  onClear={() => setSelectedLabels([])}
                />
              )}
            </>
          )}

          <main
            className={`app-main${page === "jumpHosts" ? " app-main--flush" : ""}`}
          >
            {page === "tunnels" ? (
              <TunnelWorkspace
                tunnels={tunnels}
                groupOrder={groupOrder}
                onGroupOrderChange={handleGroupOrderChange}
                collapsedGroups={collapsedGroups}
                onCollapsedChange={handleCollapsedChange}
                filter={filter}
                view={view}
                menuTunnelId={overlay?.type === "rowMenu" ? overlay.tunnelId : null}
                onConnect={handleConnect}
                onDisconnect={handleDisconnect}
                onOpenRowMenu={handleOpenRowMenu}
                onBulk={handleBulk}
                onAdd={openAdd}
                jumpHostById={jumpHostsById}
              />
            ) : page === "jumpHosts" ? (
              <JumpHostsPage
                jumpHosts={jumpHosts}
                tunnels={tunnels}
                usageById={jumpHostUsage}
                jumpTestStates={jumpTestStates}
                testEntryDisabled={testEntryDisabled}
                menuHostId={
                  overlay?.type === "jumpHostRowMenu" ? overlay.hostId : null
                }
                onEdit={(host) => setJumpHostEditor({ mode: "edit", host })}
                onOpenRowMenu={(host, anchor) =>
                  handleOpenJumpHostRowMenu(host.id, anchor)
                }
                onTest={startJumpTestFor}
                onCancelTest={cancelJumpTestFor}
                onAdd={() => setJumpHostEditor({ mode: "add" })}
              />
            ) : (
              <SettingsPage
                key={`${settingsSection}:${settingsNonce}`}
                notify={notify}
                onBack={closeSettings}
                initialSection={settingsSection}
                theme={theme}
                onThemeChange={handleThemeChange}
                view={view}
                onViewChange={handleViewChange}
                langChoice={langChoice}
                onLanguageChange={selectLanguage}
                onResetDefaults={handleResetDefaults}
                checkForUpdates={updater.checkNow}
                updateChecking={updater.checking}
              />
            )}
          </main>

          <StatusBar
            projectCount={projectCount}
            tunnelCount={tunnels.length}
            connectedCount={connectedCount}
          />
        </div>
      </div>

      {overlay && (
        <FloatingLayer anchor={overlay.anchor} onClose={closeOverlay}>
          {overlay.type === "labels" ? (
            <LabelFilterPopover
              usages={Array.from(labelUsages.values())}
              selected={selectedLabels}
              matchMode={matchMode}
              onToggle={toggleSelectedLabel}
              onClear={() => setSelectedLabels([])}
              onMatchMode={setMatchMode}
            />
          ) : overlay.type === "rowMenu" ? (
            (() => {
              const info = tunnels.find((t) => t.config.id === overlay.tunnelId);
              if (!info) return null;
              return (
                <RowMenu
                  key={overlay.tunnelId}
                  tunnelId={overlay.tunnelId}
                  tunnelName={info.config.name}
                  onReconnect={() => handleReconnect(info.config.id)}
                  onDisconnect={
                    info.state.type === "Failed"
                      ? () => handleDisconnect(info.config.id)
                      : undefined
                  }
                  onEdit={() => setTunnelEditor({ mode: "edit", target: info })}
                  onDuplicate={() =>
                    setTunnelEditor({ mode: "duplicate", source: info })
                  }
                  onDelete={() => handleDelete(info.config.id)}
                  onClearPassword={() =>
                    handleClearPassword(info.config.id, info.config.name)
                  }
                  onClose={closeOverlay}
                />
              );
            })()
          ) : (
            (() => {
              const host = jumpHosts.find((h) => h.id === overlay.hostId);
              if (!host) return null;
              return (
                <JumpHostRowMenu
                  key={host.id}
                  host={host}
                  usage={jumpHostUsage.get(host.id) ?? 0}
                  testEntryDisabled={testEntryDisabled}
                  onCopySsh={() => handleCopySsh(host)}
                  onManageKeys={() => openJumpKeysPanel(host)}
                  onClearPassword={() => handleClearJumpPassword(host)}
                  onDelete={(target) => setDeleteJumpHostTarget(target)}
                  onClose={closeOverlay}
                />
              );
            })()
          )}
        </FloatingLayer>
      )}

      {tunnelEditor && (
        <TunnelEditor
          // Spread per mode so each union member gets its exact prop shape:
          // edit carries `target`, duplicate carries `source`, add has none.
          {...(tunnelEditor.mode === "add"
            ? { mode: "add" as const }
            : tunnelEditor.mode === "edit"
              ? { mode: "edit" as const, target: tunnelEditor.target }
              : { mode: "duplicate" as const, target: tunnelEditor.source })}
          tunnels={tunnels}
          jumpHosts={jumpHosts}
          notify={notify}
          onClose={() => setTunnelEditor(null)}
          onSaved={reload}
          onJumpHostsChanged={reload}
        />
      )}

      {jumpHostEditor && (
        <JumpHostEditor
          mode={jumpHostEditor.mode}
          host={jumpHostEditor.mode === "edit" ? jumpHostEditor.host : undefined}
          jumpHosts={jumpHosts}
          usageCount={
            jumpHostEditor.mode === "edit"
              ? jumpHostUsage.get(jumpHostEditor.host.id) ?? 0
              : 0
          }
          notify={notify}
          onClose={() => setJumpHostEditor(null)}
          onSaved={(result, opts) => {
            setJumpHostEditor(null);
            reload();
            // B2.2: the save is committed before the test starts; a failing
            // test never rolls the save back (B2.3).
            if (opts?.thenTest) startJumpTestFor(result.host, "verify");
          }}
        />
      )}

      {deleteJumpHostTarget && (
        <DeleteJumpHostDialog
          host={deleteJumpHostTarget}
          usage={jumpHostUsage.get(deleteJumpHostTarget.id) ?? 0}
          tunnels={tunnels}
          notify={notify}
          onClose={() => setDeleteJumpHostTarget(null)}
          onDeleted={() => handleJumpHostDeleted(deleteJumpHostTarget.id)}
        />
      )}

      {/* Keys panel renders FIRST: the three prompt modals share the same
          backdrop z-index, so they must come later in DOM order to stay above
          (and clickable over) the panel — e.g. the key-replace flow raises
          passphrase/host-key prompts while the panel is open. */}
      {jumpKeysPanel && (
        <JumpKeysPanel
          host={jumpKeysPanel}
          notify={notify}
          onClose={() => setJumpKeysPanel(null)}
          onReplaceSettled={clearReplacePrompts}
        />
      )}

      {/* Only the head of each queue is shown; closing (submit) or cancelling
          dequeues it and reveals the next waiting prompt. */}

      {pendingPassword && (
        <PasswordModal
          key={pendingPassword.id}
          request={pendingPassword}
          alias={
            pendingPassword.hostId
              ? jumpHosts.find((h) => h.id === pendingPassword.hostId)?.alias
              : undefined
          }
          notify={notify}
          onClose={() =>
            setPasswordQueue((prev) => removePromptById(prev, pendingPassword.id))
          }
          onCancel={handlePasswordCancel}
        />
      )}

      {pendingPassphrase && (
        <PassphraseModal
          key={pendingPassphrase.id}
          request={pendingPassphrase}
          alias={
            pendingPassphrase.hostId
              ? jumpHosts.find((h) => h.id === pendingPassphrase.hostId)?.alias
              : undefined
          }
          notify={notify}
          onClose={() =>
            setPassphraseQueue((prev) =>
              removePromptById(prev, pendingPassphrase.id),
            )
          }
          onCancel={handlePassphraseCancel}
        />
      )}

      {pendingHostKey && (
        <HostKeyModal
          key={pendingHostKey.id}
          request={pendingHostKey}
          alias={
            pendingHostKey.hostId
              ? jumpHosts.find((h) => h.id === pendingHostKey.hostId)?.alias
              : undefined
          }
          notify={notify}
          onClose={() =>
            setHostKeyQueue((prev) => removePromptById(prev, pendingHostKey.id))
          }
          onCancel={handleHostKeyCancel}
        />
      )}
    </div>
  );
}

// ─── Feedback banner row ───────────────────────────────────────────────────────

const BANNER_STYLE: Record<BannerLevel, { bg: string; border: string; fg: string; icon: string }> = {
  error:   { bg: "var(--danger-soft)", border: "var(--danger)", fg: "var(--danger)", icon: "⛔" },
  warn:    { bg: "var(--warn-soft)", border: "var(--warn)", fg: "var(--warn)", icon: "⚠" },
  success: { bg: "var(--ok-soft)", border: "var(--ok)", fg: "var(--ok)", icon: "✅" },
  info:    { bg: "var(--accent-soft)", border: "var(--accent)", fg: "var(--accent)", icon: "ℹ" },
};

function Banner({ level, message, onClose }: { level: BannerLevel; message: string; onClose: () => void }) {
  const s = BANNER_STYLE[level];
  return (
    <div style={{
      flexShrink: 0,
      backgroundColor: s.bg, borderBottom: `1px solid ${s.border}`,
      padding: "10px 24px", fontSize: 13, color: s.fg,
      display: "flex", justifyContent: "space-between", alignItems: "center",
    }}>
      <span>{s.icon} {message}</span>
      <button onClick={onClose}
        style={{ background: "none", border: "none", color: s.fg, cursor: "pointer", fontSize: 14 }}>
        ✕
      </button>
    </div>
  );
}
