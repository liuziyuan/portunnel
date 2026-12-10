import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LabelChip } from "./LabelChip";
import {
  MAX_LABELS,
  MAX_LABEL_CHARS,
  normalizeLabels,
} from "../lib/labels";

interface Props {
  labels: string[];
  onChange: (next: string[]) => void;
  /** Known labels from other tunnels, offered as suggestions. */
  suggestions: string[];
}

interface Hint {
  key: string;
  params?: Record<string, unknown>;
}

/**
 * Tag input used by the tunnel editor (R5.5).
 * Enter or comma adds; Backspace on an empty input removes the last chip;
 * IME composition never submits. Duplicate/oversized input is reported inline
 * without touching the chips; the limit hard-disables the input at 8.
 */
export default function LabelEditor({ labels, onChange, suggestions }: Props) {
  const { t } = useTranslation();
  const [input, setInput] = useState("");
  const [hint, setHint] = useState<Hint | null>(null);
  const composingRef = useRef(false);

  const atLimit = labels.length >= MAX_LABELS;

  const availableSuggestions = useMemo(() => {
    const chosen = new Set(labels.map((l) => l.toLowerCase()));
    const q = input.trim().toLowerCase();
    const seen = new Set<string>();
    const out: string[] = [];
    for (const s of suggestions) {
      const key = s.toLowerCase();
      if (chosen.has(key) || seen.has(key)) continue;
      if (q && !key.includes(q)) continue;
      seen.add(key);
      out.push(s);
      if (out.length === 8) break;
    }
    return out;
  }, [labels, suggestions, input]);

  function add(raw: string): boolean {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (labels.length >= MAX_LABELS) {
      setHint({ key: "editor.labelsLimit" });
      return false;
    }
    const truncated = Array.from(trimmed).slice(0, MAX_LABEL_CHARS).join("");
    if (truncated !== trimmed) {
      // Still add the truncated value, but tell the user what happened.
      setHint({ key: "editor.labelsTruncated" });
    }
    if (labels.some((l) => l.toLowerCase() === truncated.toLowerCase())) {
      setHint({ key: "editor.labelsDuplicate", params: { label: truncated } });
      return false;
    }
    const next = normalizeLabels([...labels, truncated]);
    if (next.length === labels.length) return false;
    onChange(next);
    setInput("");
    return true;
  }

  function commit(): void {
    if (add(input)) {
      // Keep an overflow-truncation notice; clear duplicate/limit hints.
      setHint((prev) =>
        prev?.key === "editor.labelsTruncated" ? prev : null,
      );
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>): void {
    if (e.nativeEvent.isComposing || composingRef.current) return;
    if (e.key === "Enter" || e.key === "," || e.key === "，") {
      e.preventDefault();
      commit();
      return;
    }
    if (e.key === "Backspace" && input === "" && labels.length > 0) {
      e.preventDefault();
      onChange(labels.slice(0, -1));
      setHint(null);
    }
  }

  function remove(label: string): void {
    onChange(labels.filter((l) => l !== label));
    setHint(null);
  }

  return (
    <div className="label-editor">
      <div className="label-editor__chips">
        {labels.map((label) => (
          <LabelChip
            key={label}
            label={label}
            onRemove={() => remove(label)}
            removeLabel={t("editor.labelsRemove", { label })}
          />
        ))}
      </div>

      <input
        className="input"
        value={input}
        onChange={(e) => {
          setInput(e.target.value);
          if (hint && hint.key !== "editor.labelsTruncated") setHint(null);
        }}
        onKeyDown={handleKeyDown}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
        placeholder={t("editor.labelsPlaceholder")}
        disabled={atLimit}
        aria-label={t("editor.labelsLabel")}
      />

      {atLimit && (
        <div className="label-editor__hint label-editor__hint--warn">
          {t("editor.labelsLimit")}
        </div>
      )}
      {hint && !atLimit && (
        <div className="label-editor__hint label-editor__hint--warn">
          {t(hint.key, hint.params)}
        </div>
      )}
      {!atLimit && hint?.key !== "editor.labelsDuplicate" && (
        <div className="label-editor__hint">{t("editor.labelsHint")}</div>
      )}

      {!atLimit && availableSuggestions.length > 0 && (
        <div className="label-editor__suggestions">
          <span className="label-editor__suggestions-label">
            {t("editor.labelsSuggestions")}
          </span>
          {availableSuggestions.map((s) => (
            <button
              key={s}
              type="button"
              className="label-editor__suggestion"
              onClick={() => add(s)}
            >
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
