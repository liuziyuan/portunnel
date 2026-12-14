import { describe, expect, it } from "vitest";
import {
  DEFAULT_KEY_ORDER,
  isDeletableEntry,
  matchLocalKey,
  splitKeyLine,
  testAdviceKey,
  type LocalKeyCandidate,
} from "./authorizedKeys";

// ─── testAdviceKey (B3.4) ────────────────────────────────────────────────────

describe("testAdviceKey", () => {
  it("maps the three failure kinds to distinct advice keys", () => {
    expect(testAdviceKey("timeout")).toBe("jumpHosts.test.adviceTimeout");
    expect(testAdviceKey("unreachable")).toBe(
      "jumpHosts.test.adviceUnreachable",
    );
    expect(testAdviceKey("auth")).toBe("jumpHosts.test.adviceAuth");
  });

  it("routes the internal fallback kind to the generic advice", () => {
    expect(testAdviceKey("failed")).toBe("jumpHosts.test.adviceUnreachable");
  });
});

// ─── matchLocalKey (B9.3) ────────────────────────────────────────────────────

const FP_DEFAULT = "SHA256:default";
const FP_OTHER = "SHA256:other";
const FP_REMOTE = "SHA256:remote";

const candidates: LocalKeyCandidate[] = [
  { name: "id_ed25519.pub", fingerprint: FP_DEFAULT, hasPrivate: true },
  { name: "work.pub", fingerprint: FP_OTHER, hasPrivate: false },
  { name: "legacy.pub", fingerprint: "", hasPrivate: false },
];

describe("matchLocalKey", () => {
  it("flags the entry whose fingerprint equals the current default key", () => {
    expect(matchLocalKey(FP_DEFAULT, candidates, DEFAULT_KEY_ORDER)).toEqual({
      kind: "default",
    });
  });

  it("names the local file for a non-default match", () => {
    expect(matchLocalKey(FP_OTHER, candidates, DEFAULT_KEY_ORDER)).toEqual({
      kind: "file",
      name: "work.pub",
    });
  });

  it("returns orphan when nothing matches", () => {
    expect(matchLocalKey(FP_REMOTE, candidates, DEFAULT_KEY_ORDER)).toEqual({
      kind: "orphan",
    });
  });

  it("never matches on an unavailable remote fingerprint", () => {
    expect(matchLocalKey("", candidates, DEFAULT_KEY_ORDER)).toEqual({
      kind: "orphan",
    });
  });

  it("prefers the first default-order key that HAS a private half", () => {
    // id_rsa.pub exists but without its private half, so id_ed25519.pub
    // (rank 0) with a private key remains the default.
    const withRsa: LocalKeyCandidate[] = [
      { name: "id_ed25519.pub", fingerprint: FP_DEFAULT, hasPrivate: true },
      { name: "id_rsa.pub", fingerprint: FP_OTHER, hasPrivate: false },
    ];
    expect(matchLocalKey(FP_DEFAULT, withRsa)).toEqual({ kind: "default" });
    expect(matchLocalKey(FP_OTHER, withRsa)).toEqual({
      kind: "file",
      name: "id_rsa.pub",
    });
  });
});

// ─── splitKeyLine (display split) ────────────────────────────────────────────

describe("splitKeyLine", () => {
  it("splits type, blob and comment", () => {
    expect(
      splitKeyLine("ssh-ed25519 AAAAB3Nza user@host"),
    ).toEqual({
      keyType: "ssh-ed25519",
      blob: "AAAAB3Nza",
      comment: "user@host",
    });
  });

  it("keeps a multi-token comment intact and handles a missing comment", () => {
    expect(splitKeyLine("ssh-rsa AAAA a b c").comment).toBe("a b c");
    expect(splitKeyLine("ssh-rsa AAAA").comment).toBe("");
  });

  it("returns empty tokens for garbage input", () => {
    expect(splitKeyLine("garbage")).toEqual({
      keyType: "garbage",
      blob: "",
      comment: "",
    });
    expect(splitKeyLine("")).toEqual({
      keyType: "",
      blob: "",
      comment: "",
    });
  });
});

// ─── isDeletableEntry (B9.3 conservative rule) ──────────────────────────────

describe("isDeletableEntry", () => {
  it("allows parsed entries and blocks unparseable rows", () => {
    expect(
      isDeletableEntry({
        line: "ssh-ed25519 AAAA x",
        key_type: "ssh-ed25519",
        blob_b64: "AAAA",
        comment: "x",
        parse_ok: true,
      }),
    ).toBe(true);
    expect(
      isDeletableEntry({
        line: "command=\"x\" ssh-ed25519 AAAA",
        key_type: "",
        blob_b64: "",
        comment: "",
        parse_ok: false,
      }),
    ).toBe(false);
  });
});
