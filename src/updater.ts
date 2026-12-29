import { useCallback, useEffect, useRef, useState } from "react";
import i18n from "./i18n";
import type { Notify } from "./App";
import {
  checkForUpdate,
  downloadAndInstallUpdate,
  relaunchApp,
  type DownloadProgress,
  type UpdateInfo,
} from "./api";

// D6: silent check shortly after startup, then once a day while the app keeps
// running. A desktop app cannot check while it is not running — inherent
// boundary, see the accepted proposal (提案-自动更新.md §3.2).
const STARTUP_CHECK_DELAY_MS = 5000;
const PERIODIC_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type UpdatePhase = "idle" | "available" | "downloading" | "installing";

export interface UseUpdaterResult {
  /** The discovered new version; retained while downloading/installing. */
  update: UpdateInfo | null;
  phase: UpdatePhase;
  progress: DownloadProgress;
  /** Manual check in flight (drives the settings button disabled state). */
  checking: boolean;
  /** Whether App should render the update bar. */
  barVisible: boolean;
  /** Version for the tray "update available" item: only while available and
   * not postponed (hidden during downloading/installing). */
  trayVersion: string | null;
  /** Manual check: returns the found version (null = up to date). Failures are
   * reported via a warn banner and then rethrown so the settings page can
   * avoid showing an "up to date" result for an error. */
  checkNow: () => Promise<UpdateInfo | null>;
  /** 「立即升级」: download with progress → install → relaunch. */
  install: () => void;
  /** 「稍后」: hide the bar for the rest of this session (memory only). */
  postpone: () => void;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * All update orchestration lives here so App.tsx only wires UI: silent +
 * manual checks, the confirm-then-install flow (never auto-install — D4),
 * and the downloading/installing phase machine. Runs on the same notify
 * banner system as every other user-facing failure.
 */
export function useUpdater(notify: Notify): UseUpdaterResult {
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [phase, setPhase] = useState<UpdatePhase>("idle");
  const [progress, setProgress] = useState<DownloadProgress>({
    percent: null,
    downloadedMb: 0,
  });
  const [checking, setChecking] = useState(false);
  const [postponed, setPostponed] = useState(false);

  // Refs mirror phase/checking for the silent-check guards without the
  // scheduled timers depending on (and re-running from) those state changes.
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const checkingRef = useRef(checking);
  checkingRef.current = checking;

  const silentCheck = useCallback(async (): Promise<UpdateInfo | null> => {
    // Never re-check mid-download/install: check() would swap the stashed
    // pendingUpdate handle and the running install could target the wrong
    // version. Skip while a manual check is in flight too.
    if (
      phaseRef.current === "downloading" ||
      phaseRef.current === "installing" ||
      checkingRef.current
    ) {
      return null;
    }
    try {
      const u = await checkForUpdate();
      if (u) {
        setUpdate(u); // the bar shows unless postponed
        setPhase("available");
      }
      return u;
    } catch (e) {
      // §4: automatic checks fail silently — a console warn only.
      console.warn("[updater] background update check failed:", e);
      return null;
    }
  }, []);

  // Startup delayed check + 24h periodic check. StrictMode-safe: paired
  // timers are cleared on cleanup and `alive` drops check() resolutions that
  // land after unmount.
  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      if (!alive) return;
      void silentCheck();
    }, STARTUP_CHECK_DELAY_MS);
    const interval = setInterval(() => {
      if (!alive) return;
      void silentCheck();
    }, PERIODIC_CHECK_INTERVAL_MS);
    return () => {
      alive = false;
      clearTimeout(t);
      clearInterval(interval);
    };
  }, [silentCheck]);

  const checkNow = useCallback(async (): Promise<UpdateInfo | null> => {
    if (checkingRef.current) return null;
    setChecking(true);
    try {
      const u = await checkForUpdate();
      if (u) {
        setUpdate(u);
        setPhase("available");
        // A manual check re-shows the bar even after 「稍后」 — postponing
        // only mutes automatic prompts for this session.
        setPostponed(false);
      }
      return u;
    } catch (e) {
      notify("warn", i18n.t("update.checkFailed", { detail: errText(e) }));
      throw e;
    } finally {
      setChecking(false);
    }
  }, [notify]);

  const install = useCallback((): void => {
    if (phaseRef.current === "downloading" || phaseRef.current === "installing") {
      return;
    }
    setPhase("downloading");
    setProgress({ percent: null, downloadedMb: 0 });
    downloadAndInstallUpdate((p) => setProgress(p))
      .then(() => {
        setPhase("installing");
        // relaunch() never resolves on success — the process exits. The only
        // reachable path past this point is failure.
        return relaunchApp();
      })
      .catch((e) => {
        notify(
          "error",
          i18n.t(
            phaseRef.current === "installing"
              ? "update.installFailed"
              : "update.downloadFailed",
            { detail: errText(e) },
          ),
        );
        // Back to `available`: the bar stays and the user can retry.
        setPhase("available");
      });
  }, [notify]);

  const postpone = useCallback((): void => {
    setPostponed(true);
  }, []);

  return {
    update,
    phase,
    progress,
    checking,
    barVisible: update !== null && !postponed,
    trayVersion:
      update !== null && !postponed && phase === "available"
        ? update.version
        : null,
    checkNow,
    install,
    postpone,
  };
}
