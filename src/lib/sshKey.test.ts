import { describe, expect, it } from "vitest";
import { computeKeyFingerprint } from "./sshKey";

// Non-sensitive, structurally valid ed25519 public key (the well-known
// russh test key), so the expected fingerprint can be pinned.
const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl test@example";
const EXPECTED_FINGERPRINT =
  "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU";

describe("computeKeyFingerprint", () => {
  it("returns the OpenSSH-style SHA256 fingerprint", async () => {
    expect(await computeKeyFingerprint(KEY)).toBe(EXPECTED_FINGERPRINT);
  });

  it("is stable for the same key", async () => {
    expect(await computeKeyFingerprint(KEY)).toBe(
      await computeKeyFingerprint(KEY),
    );
  });

  it("returns empty for malformed input", async () => {
    expect(await computeKeyFingerprint("")).toBe("");
    expect(await computeKeyFingerprint("ssh-ed25519")).toBe("");
    expect(await computeKeyFingerprint("ssh-ed25519 %%% not-base64")).toBe("");
  });
});
