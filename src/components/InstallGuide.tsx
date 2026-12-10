import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { detectPlatform } from "../platform";

// Must stay byte-identical to the command quoted in README.zh-CN.md and the
// release notes — users copy it verbatim from here.
const XATTR_COMMAND =
  "xattr -dr com.apple.quarantine /Applications/portunnel.app";

const smallText: React.CSSProperties = {
  fontSize: 12,
  color: "var(--fg-2)",
  lineHeight: 1.6,
};

const steps: React.CSSProperties = {
  margin: 0,
  paddingLeft: 18,
  ...smallText,
};

/**
 * One-shot copy button: swaps its own label for ~2s on success/failure
 * instead of touching the App banner system, so InstallGuide stays reusable
 * without a notify dependency. The fallback timer is cleared on unmount.
 */
function CopyButton({ text }: { text: string }) {
  const { t } = useTranslation();
  const [state, setState] = useState<"idle" | "ok" | "failed">("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const copy = () => {
    navigator.clipboard
      .writeText(text)
      .then(() => setState("ok"))
      .catch(() => setState("failed"))
      .finally(() => {
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setState("idle"), 2000);
      });
  };

  return (
    <button
      onClick={copy}
      style={{
        flexShrink: 0,
        padding: "3px 10px",
        backgroundColor: "var(--surface-3)",
        color: state === "failed" ? "var(--danger)" : "var(--muted)",
        border: "1px solid var(--line)",
        borderRadius: 4,
        fontSize: 11,
        cursor: "pointer",
        whiteSpace: "nowrap",
      }}
    >
      {state === "ok"
        ? t("guide.macos.copied")
        : state === "failed"
          ? t("guide.macos.copyFailed")
          : t("guide.macos.copyCommand")}
    </button>
  );
}

/**
 * Install-bypass guide (提案-自动更新.md §3.3): since we ship without
 * platform signing certificates (D7), each OS needs a manual allow step.
 * Shows ONLY the current platform's steps; "unknown" falls back to listing
 * all three. Static content — it cannot detect whether the OS actually
 * blocked anything, and it never runs any command itself.
 */
export default function InstallGuide() {
  const { t } = useTranslation();
  const platform = detectPlatform();
  const showMac = platform === "macos" || platform === "unknown";
  const showWin = platform === "windows" || platform === "unknown";
  const showLinux = platform === "linux" || platform === "unknown";

  return (
    <div>
      <div style={{ fontSize: 13, color: "var(--muted)", marginBottom: 8 }}>
        {t("guide.title")}
      </div>
      <div style={{ ...smallText, color: "var(--muted)", marginBottom: 8 }}>
        {t("guide.intro")}
      </div>

      {showMac && (
        <>
          <ol style={{ ...steps, marginBottom: showWin || showLinux ? 8 : 0 }}>
            <li>{t("guide.macos.step1")}</li>
            <li>{t("guide.macos.step2")}</li>
            <li>
              {t("guide.macos.step3Intro")}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  marginTop: 4,
                }}
              >
                <code
                  style={{
                    fontSize: 11,
                    backgroundColor: "var(--bg)",
                    padding: "3px 8px",
                    borderRadius: 4,
                    wordBreak: "break-all",
                  }}
                >
                  {XATTR_COMMAND}
                </code>
                <CopyButton text={XATTR_COMMAND} />
              </div>
            </li>
          </ol>
        </>
      )}

      {showWin && (
        <>
          <div style={{ ...smallText, marginBottom: 4 }}>
            {t("guide.windows.intro")}
          </div>
          <ol style={{ ...steps, marginBottom: showLinux ? 8 : 0 }}>
            <li>{t("guide.windows.step1")}</li>
            <li>{t("guide.windows.step2")}</li>
          </ol>
        </>
      )}

      {showLinux && (
        <div style={{ ...smallText, color: "var(--muted)" }}>
          {t("guide.linux.noAction")}
        </div>
      )}
    </div>
  );
}
