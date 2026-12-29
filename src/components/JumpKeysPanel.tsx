import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { UnlistenFn } from "@tauri-apps/api/event";
import {
  closeJumpPanel,
  deleteAuthorizedKeys,
  listAuthorizedKeys,
  listPublicKeys,
  replaceAuthorizedKey,
  startJumpTest,
  uploadAuthorizedKey,
  onJumpTestResult,
  type PublicKeyInfo,
} from "../api";
import { computeKeyFingerprint } from "../lib/sshKey";
import {
  deleteConfirmVariant,
  matchLocalKey,
  testAdviceKey,
  type LocalKeyCandidate,
  type LocalKeyMatch,
} from "../lib/authorizedKeys";
import i18n, { renderMsg, toMessage } from "../i18n";
import type { AuthorizedKeyEntry, JumpHost } from "../types";
import type { Notify } from "../App";
import Overlay from "./Overlay";
import SelectField from "./SelectField";

interface Props {
  host: JumpHost;
  notify: Notify;
  onClose: () => void;
  /** Called once a key-replace verification command has settled. */
  onReplaceSettled: (hostId: string) => void;
}

type Phase =
  | { kind: "authenticating" }
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "error"; reason: string; advice: string };

type Confirming = null | "delete" | "replace";

/**
 * Authorized-keys panel (B9/B10). Opens on a panel-mode connection test
 * (started by the caller); the authenticated session lives in the manager
 * until the panel closes. Data is fetched live and never persisted (N6/N8).
 * The component listens to its host's jump://test-result events to move
 * authenticating → loading → ready, with a retryable error view in between
 * (B9.6). Unmount cleanup ALWAYS closes the panel session (JD2: the backend
 * also cancels a still-running test for this host).
 */
export default function JumpKeysPanel({
  host,
  notify,
  onClose,
  onReplaceSettled,
}: Props) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>({ kind: "authenticating" });
  const [entries, setEntries] = useState<AuthorizedKeyEntry[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [localPubs, setLocalPubs] = useState<PublicKeyInfo[]>([]);
  const [localCandidates, setLocalCandidates] = useState<LocalKeyCandidate[]>([]);
  const [fps, setFps] = useState<Map<string, string>>(new Map());
  const [pubPath, setPubPath] = useState("");
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [busy, setBusy] = useState(false);

  // Single close path: the panel unmounts (Esc, ✕, retry view) and the
  // cleanup closes the backend session — close_jump_panel also cancels a
  // still-running test for this host (JD2), so nothing outlives the panel.
  //
  // StrictMode dev double-mounts (setup → cleanup → setup) and that FIRST
  // synthetic cleanup must not close the session, or a freshly opened panel
  // would cancel its own login before it started. The check is deferred one
  // macrotask: React re-runs setup synchronously after the synthetic
  // cleanup, so `alive` is true again by the time this runs — only a REAL
  // unmount (no re-setup follows) still closes the panel, keeping S11's
  // "close always calls close_jump_panel" criterion intact in production.
  useEffect(() => {
    let alive = true;
    return () => {
      alive = false;
      setTimeout(() => {
        if (!alive) closeJumpPanel(host.id).catch(() => {});
      }, 0);
    };
  }, [host.id]);

  // Local .pub list for upload/replace (H7): content kept for fingerprinting,
  // has_private flags drive the "no paired private key" suffix.
  useEffect(() => {
    let cancelled = false;
    listPublicKeys()
      .then(async (keys) => {
        const candidates: LocalKeyCandidate[] = await Promise.all(
          keys.map(async (k) => ({
            name: k.name,
            fingerprint: await computeKeyFingerprint(k.content),
            hasPrivate: k.has_private,
          })),
        );
        if (cancelled) return;
        setLocalPubs(keys);
        setLocalCandidates(candidates);
        if (keys.length > 0) setPubPath(keys[0].path);
      })
      .catch(() => {
        // Upload options stay empty; the panel still lists/deletes keys.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const loadKeys = useCallback(async () => {
    setPhase({ kind: "loading" });
    try {
      const list = await listAuthorizedKeys(host.id);
      setEntries(list);
      setSelected(new Set());
      setFps(new Map());
      setPhase({ kind: "ready" });
    } catch (e) {
      setPhase({
        kind: "error",
        reason: renderMsg(toMessage(e)),
        advice: "",
      });
    }
  }, [host.id]);

  // Panel test results: the only consumer of this host's outcome inside the
  // panel. verified → fetch the keys; every failure kind (and a cancel) →
  // the retryable error view.
  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    onJumpTestResult(({ host_id, outcome }) => {
      if (host_id !== host.id) return;
      if (outcome.kind === "verified") {
        loadKeys();
        return;
      }
      if (outcome.kind === "cancelled") {
        setPhase({
          kind: "error",
          reason: i18n.t("jumpHosts.keys.cancelled"),
          advice: "",
        });
        return;
      }
      const reason = outcome.message
        ? renderMsg(outcome.message)
        : i18n.t("jumpHosts.test.failed");
      setPhase({
        kind: "error",
        reason,
        advice: i18n.t(testAdviceKey(outcome.kind)),
      });
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [host.id, loadKeys]);

  // Remote fingerprints, computed progressively (H2: the backend returns raw
  // lines; the frontend owns fingerprinting so both sides share one
  // implementation — computeKeyFingerprint).
  useEffect(() => {
    if (phase.kind !== "ready") return;
    let cancelled = false;
    (async () => {
      const next = new Map<string, string>();
      for (const e of entries) {
        if (!e.parse_ok) continue;
        const fp = await computeKeyFingerprint(e.line);
        next.set(e.line, fp);
        if (cancelled) return;
        setFps(new Map(next));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [entries, phase.kind]);

  const matches = useMemo(() => {
    const m = new Map<string, LocalKeyMatch>();
    for (const e of entries) {
      if (!e.parse_ok) continue;
      m.set(e.line, matchLocalKey(fps.get(e.line) ?? "", localCandidates));
    }
    return m;
  }, [entries, fps, localCandidates]);

  // A row is selectable only when it parsed AND its fingerprint is known
  // (conservative: unidentifiable rows are never deletable, H1).
  const selectable = useCallback(
    (e: AuthorizedKeyEntry) => e.parse_ok && Boolean(fps.get(e.line)),
    [fps],
  );

  const toggle = (line: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(line)) next.delete(line);
      else next.add(line);
      return next;
    });
  };

  const confirmVariant = useMemo(
    () => deleteConfirmVariant([...selected], entries, matches),
    [selected, entries, matches],
  );

  const refresh = useCallback(
    () =>
      listAuthorizedKeys(host.id)
        .then((list) => {
          setEntries(list);
          setSelected(new Set());
          setFps(new Map());
        })
        .catch((e) => notify("warn", renderMsg(toMessage(e)))),
    [host.id, notify],
  );

  const handleDelete = async (): Promise<void> => {
    setConfirming(null);
    setBusy(true);
    try {
      const r = await deleteAuthorizedKeys(host.id, [...selected]);
      if (r.removed === 0) {
        notify("warn", i18n.t("jumpHosts.keys.deleteGone"));
      } else {
        notify(
          "success",
          i18n.t("banner.jumpKeysDeleted", {
            removed: r.removed,
            before: r.before,
            after: r.after,
          }),
        );
      }
      await refresh();
    } catch (e) {
      notify("warn", renderMsg(toMessage(e)));
    } finally {
      setBusy(false);
    }
  };

  const handleUpload = async (): Promise<void> => {
    if (!pubPath) return;
    setBusy(true);
    try {
      const r = await uploadAuthorizedKey(host.id, pubPath);
      if (r.added) {
        const name = localPubs.find((k) => k.path === pubPath)?.name ?? pubPath;
        notify("success", i18n.t("banner.jumpKeyUploaded", { name }));
      } else {
        notify("warn", i18n.t("jumpHosts.keys.uploadDuplicate"));
      }
      await refresh();
    } catch (e) {
      notify("warn", renderMsg(toMessage(e)));
    } finally {
      setBusy(false);
    }
  };

  const handleReplace = async (): Promise<void> => {
    const oldLine = [...selected][0];
    if (!oldLine || !pubPath) return;
    setConfirming(null);
    setBusy(true);
    try {
      const r = await replaceAuthorizedKey(host.id, oldLine, pubPath);
      if (r.replaced) {
        notify("success", i18n.t("jumpHosts.keys.replaceDone"));
      } else {
        notify(
          "warn",
          r.warning
            ? renderMsg(r.warning)
            : i18n.t("banner.jumpReplaceFailed"),
        );
      }
      // Refresh either way: on failure the appended new key row must show up
      // exactly as it is (B10.1).
      await refresh();
    } catch (e) {
      notify("warn", renderMsg(toMessage(e)));
    } finally {
      // The verification command has settled (success, failure or timeout);
      // drop any passphrase / host-key prompt it left queued for this host.
      onReplaceSettled(host.id);
      setBusy(false);
    }
  };

  // Retry re-opens the panel session with a fresh panel-mode test (B9.6).
  const retry = (): void => {
    setPhase({ kind: "authenticating" });
    startJumpTest(host.id, "panel").catch((e) => {
      setPhase({
        kind: "error",
        reason: renderMsg(toMessage(e)),
        advice: "",
      });
    });
  };

  const matchLabel = (e: AuthorizedKeyEntry): string => {
    if (!e.parse_ok) return t("jumpHosts.keys.unparsed");
    const fp = fps.get(e.line);
    if (!fp) return t("jumpHosts.keys.fpUnavailable");
    const m = matches.get(e.line);
    if (m?.kind === "default") return t("jumpHosts.keys.matchDefault");
    if (m?.kind === "file") return t("jumpHosts.keys.matchFile", { name: m.name });
    return t("jumpHosts.keys.matchOrphan");
  };

  const confirmText =
    confirming === "delete"
      ? confirmVariant === "all"
        ? t("jumpHosts.keys.deleteWarnAll")
        : confirmVariant === "default"
          ? t("jumpHosts.keys.deleteWarnDefault")
          : t("jumpHosts.keys.deleteConfirmPlain", { count: selected.size })
      : t("jumpHosts.keys.replaceConfirm");

  const canReplace =
    selected.size === 1 &&
    entries.some((e) => e.line === [...selected][0] && selectable(e)) &&
    pubPath !== "";

  return (
    <Overlay onClose={onClose}>
      <div className="jump-keys-panel">
        <div className="jump-keys-panel__head">
          <h2 className="dialog-title">
            {t("jumpHosts.keys.title", { alias: host.alias })}
          </h2>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-label={t("jumpHosts.keys.close")}
            title={t("jumpHosts.keys.close")}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        {phase.kind === "authenticating" && (
          <p className="jump-keys-panel__status">
            {t("jumpHosts.keys.authenticating")}
          </p>
        )}

        {phase.kind === "loading" && (
          <p className="jump-keys-panel__status">
            {t("jumpHosts.keys.loading")}
          </p>
        )}

        {phase.kind === "error" && (
          <div className="jump-keys-panel__status jump-keys-panel__status--error">
            <p>
              {phase.reason}
              {phase.advice ? ` ${phase.advice}` : ""}
            </p>
            <div className="dialog-actions">
              <button
                type="button"
                className="btn btn--ghost"
                onClick={onClose}
              >
                {t("jumpHosts.keys.close")}
              </button>
              <button type="button" className="btn btn--primary" onClick={retry}>
                {t("jumpHosts.keys.retry")}
              </button>
            </div>
          </div>
        )}

        {phase.kind === "ready" && (
          <>
            <div className="jump-keys-panel__list">
              <div className="jump-keys-panel__row jump-keys-panel__row--head">
                <span />
                <span>{t("jumpHosts.keys.colType")}</span>
                <span>{t("jumpHosts.keys.colFingerprint")}</span>
                <span>{t("jumpHosts.keys.colComment")}</span>
                <span>{t("jumpHosts.keys.colMatch")}</span>
              </div>
              {entries.map((e) => {
                const canSelect = selectable(e);
                return (
                  <div className="jump-keys-panel__row" key={e.line}>
                    <span>
                      {e.parse_ok ? (
                        <input
                          type="checkbox"
                          disabled={!canSelect || busy}
                          checked={selected.has(e.line)}
                          onChange={() => toggle(e.line)}
                          aria-label={e.line}
                        />
                      ) : null}
                    </span>
                    <span title={e.line}>{e.parse_ok ? e.key_type : ""}</span>
                    <span className="jump-keys-panel__fp" title={e.line}>
                      {e.parse_ok ? fps.get(e.line) || "…" : ""}
                    </span>
                    <span className="jump-keys-panel__comment">
                      {e.comment}
                    </span>
                    <span className="jump-keys-panel__match">
                      {matchLabel(e)}
                    </span>
                  </div>
                );
              })}
              {entries.some((e) => !e.parse_ok) && (
                <p className="jump-keys-panel__raw-note">
                  {t("jumpHosts.keys.unparsed")}
                </p>
              )}
              {entries.length === 0 && (
                <p className="jump-keys-panel__status">
                  {t("jumpHosts.keys.empty")}
                </p>
              )}
            </div>

            <div className="jump-keys-panel__actions">
              <div className="jump-keys-panel__group">
                <button
                  type="button"
                  className="btn btn--ghost"
                  disabled={selected.size === 0 || busy}
                  onClick={() => setConfirming("delete")}
                >
                  {t("jumpHosts.keys.deleteBtn", { count: selected.size })}
                </button>
              </div>

              <div className="jump-keys-panel__group">
                <SelectField
                  value={pubPath}
                  options={localPubs.map((k) => ({
                    value: k.path,
                    label: `${k.name}${k.has_private ? "" : t("pw.noPrivateKeySuffix")}`,
                  }))}
                  onChange={setPubPath}
                />
                <button
                  type="button"
                  className="btn btn--ghost"
                  disabled={!pubPath || busy}
                  onClick={handleUpload}
                >
                  {t("jumpHosts.keys.uploadBtn")}
                </button>
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={!canReplace || busy}
                  title={
                    canReplace ? undefined : t("jumpHosts.keys.replaceSelectOne")
                  }
                  onClick={() => setConfirming("replace")}
                >
                  {t("jumpHosts.keys.replaceBtn")}
                </button>
              </div>
            </div>

            {confirming !== null && (
              <div className="jump-keys-panel__confirm">
                <p>{confirmText}</p>
                <div className="dialog-actions">
                  <button
                    type="button"
                    className="btn btn--ghost"
                    disabled={busy}
                    onClick={() => setConfirming(null)}
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    className="btn btn--primary btn--danger"
                    disabled={busy}
                    onClick={confirming === "delete" ? handleDelete : handleReplace}
                  >
                    {t("common.confirm")}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Overlay>
  );
}
