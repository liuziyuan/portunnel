import { describe, expect, it } from "vitest";
import type { JumpHost, JumpHostInput, TunnelConfig } from "../types";
import {
  MAX_JUMP_HOST_ALIAS_CHARS,
  MAX_JUMP_HOST_NOTE_CHARS,
  aliasFor,
  countJumpHostUsage,
  jumpHostById,
  normalizeJumpHostInput,
  validateJumpHost,
} from "./jumpHosts";

function host(overrides: Partial<JumpHost> = {}): JumpHost {
  return {
    id: "h1",
    alias: "Ops",
    user: "ops",
    host: "jump.example",
    port: 22,
    ...overrides,
  };
}

function input(overrides: Partial<JumpHostInput> = {}): JumpHostInput {
  return {
    alias: "Ops",
    user: "ops",
    host: "jump.example",
    port: 22,
    ...overrides,
  };
}

function tunnel(overrides: Partial<TunnelConfig> = {}): TunnelConfig {
  return {
    id: "t1",
    name: "tunnel",
    raw_command: "ssh -L 1:h:2 u@j",
    jump_user: "u",
    jump_host: "j",
    jump_port: 22,
    forwards: [],
    bind_all: false,
    identity_file: null,
    auto_reconnect: true,
    ...overrides,
  };
}

function codes(errors: Array<{ code: string }>): string[] {
  return errors.map((e) => e.code);
}

describe("jumpHosts", () => {
  it("rejects_empty_and_overlong_alias", () => {
    expect(codes(validateJumpHost(input({ alias: "   " }), []))).toContain(
      "jumpHosts.validate.aliasRequired",
    );
    const tooLong = "a".repeat(MAX_JUMP_HOST_ALIAS_CHARS + 1);
    expect(codes(validateJumpHost(input({ alias: tooLong }), []))).toContain(
      "jumpHosts.validate.aliasTooLong",
    );
    const max = "a".repeat(MAX_JUMP_HOST_ALIAS_CHARS);
    expect(validateJumpHost(input({ alias: max }), [])).toEqual([]);
  });

  it("rejects_duplicate_alias_case_insensitively", () => {
    const errors = validateJumpHost(input({ alias: "oPs" }), [host()]);
    expect(codes(errors)).toContain("jumpHosts.validate.aliasDuplicate");
  });

  it("allows_own_alias_on_update", () => {
    expect(validateJumpHost(input({ alias: "Ops" }), [host()], "h1")).toEqual([]);
    expect(
      codes(validateJumpHost(input({ alias: "Ops" }), [host(), host({ id: "h2", alias: "Dev" })], "h1")),
    ).not.toContain("jumpHosts.validate.aliasDuplicate");
  });

  it("rejects_invalid_user_host_port", () => {
    expect(codes(validateJumpHost(input({ user: "" }), []))).toContain(
      "jumpHosts.validate.userRequired",
    );
    expect(codes(validateJumpHost(input({ user: "a b" }), []))).toContain(
      "jumpHosts.validate.userNoSpaces",
    );
    expect(codes(validateJumpHost(input({ host: "" }), []))).toContain(
      "jumpHosts.validate.hostRequired",
    );
    expect(codes(validateJumpHost(input({ host: "a@b" }), []))).toContain(
      "jumpHosts.validate.hostNoAtSign",
    );
    expect(codes(validateJumpHost(input({ host: "[::1]" }), []))).toContain(
      "jumpHosts.validate.hostNoBrackets",
    );
    expect(codes(validateJumpHost(input({ port: 0 }), []))).toContain(
      "jumpHosts.validate.portRange",
    );
    expect(codes(validateJumpHost(input({ port: 65536 }), []))).toContain(
      "jumpHosts.validate.portRange",
    );
    // Bare IPv6 and usernames containing '@' are allowed.
    expect(
      validateJumpHost(input({ user: "liu.zy@pg.com", host: "::1" }), []),
    ).toEqual([]);
  });

  it("rejects_identity_quotes_and_backslash", () => {
    expect(
      codes(validateJumpHost(input({ identity_file: '/a"b' }), [])),
    ).toContain("jumpHosts.validate.identityForbiddenChars");
    expect(
      codes(validateJumpHost(input({ identity_file: "/a\\b" }), [])),
    ).toContain("jumpHosts.validate.identityForbiddenChars");
  });

  it("rejects_note_over_200_code_points", () => {
    const ok = "中".repeat(MAX_JUMP_HOST_NOTE_CHARS);
    expect(validateJumpHost(input({ note: ok }), [])).toEqual([]);
    const tooLong = "中".repeat(MAX_JUMP_HOST_NOTE_CHARS + 1);
    expect(codes(validateJumpHost(input({ note: tooLong }), []))).toContain(
      "jumpHosts.validate.noteTooLong",
    );
  });

  it("counts_jump_host_references", () => {
    const tunnels = [
      { config: tunnel({ id: "a", jump_host_id: "h1" }) },
      { config: tunnel({ id: "b", jump_host_id: "h1" }) },
      { config: tunnel({ id: "c", jump_host_id: "h1", jump_host_manual: true }) },
      { config: tunnel({ id: "d", jump_host_id: "h2" }) },
      { config: tunnel({ id: "e" }) },
    ];
    expect(countJumpHostUsage(tunnels, "h1")).toBe(2);
    expect(countJumpHostUsage(tunnels, "h2")).toBe(1);
    expect(countJumpHostUsage(tunnels, "missing")).toBe(0);
  });

  it("alias_for_returns_null_for_manual_or_missing", () => {
    const byId = jumpHostById([host()]);
    expect(aliasFor(tunnel({ jump_host_id: "h1" }), byId)).toBe("Ops");
    expect(
      aliasFor(tunnel({ jump_host_id: "h1", jump_host_manual: true }), byId),
    ).toBeNull();
    expect(aliasFor(tunnel({ jump_host_id: "missing" }), byId)).toBeNull();
    expect(aliasFor(tunnel(), byId)).toBeNull();
  });

  it("normalizes text and optional fields", () => {
    expect(
      normalizeJumpHostInput({
        alias: "  Ops  ",
        user: " u ",
        host: " h ",
        port: 22,
        identity_file: "   ",
        note: "  note  ",
      }),
    ).toEqual({
      alias: "Ops",
      user: "u",
      host: "h",
      port: 22,
      identity_file: null,
      note: "note",
    });
  });
});
