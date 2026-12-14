import { describe, expect, it } from "vitest";
import { buildSshCommand } from "./sshCommand";

// A4: six exact-character assertions per the design table (§5.6/B7.1).
describe("buildSshCommand", () => {
  it("omits -p for the default port 22 and has no -i without an identity", () => {
    expect(
      buildSshCommand({ user: "u", host: "h", port: 22, identity_file: null }),
    ).toBe("ssh u@h");
  });

  it("adds -p for a non-default port", () => {
    expect(buildSshCommand({ user: "u", host: "h", port: 2222 })).toBe(
      "ssh -p 2222 u@h",
    );
  });

  it("keeps an '@' inside the username (host forbids '@', so no ambiguity)", () => {
    expect(buildSshCommand({ user: "liu.zy@pg.com", host: "h", port: 22 })).toBe(
      "ssh liu.zy@pg.com@h",
    );
  });

  it("adds -i for a configured identity after user@host", () => {
    expect(
      buildSshCommand({
        user: "u",
        host: "h",
        port: 2222,
        identity_file: "/home/u/.ssh/work",
      }),
    ).toBe("ssh -p 2222 u@h -i /home/u/.ssh/work");
  });

  it("double-quotes an identity path containing whitespace", () => {
    expect(
      buildSshCommand({
        user: "u",
        host: "h",
        port: 22,
        identity_file: "/home/my keys/id_ed25519",
      }),
    ).toBe('ssh u@h -i "/home/my keys/id_ed25519"');
  });

  it("passes a bare IPv6 address through without brackets", () => {
    expect(buildSshCommand({ user: "u", host: "2001:db8::1", port: 22 })).toBe(
      "ssh u@2001:db8::1",
    );
  });
});
