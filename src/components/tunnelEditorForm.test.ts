import { describe, expect, it } from "vitest";
import type { JumpHost, TunnelConfig } from "../types";
import {
  configToFormState,
  duplicateFormState,
  formToCommand,
  formToJumpLink,
  matchJumpHostId,
  selectJumpHost,
  switchJumpMode,
  validateFormState,
  type EditorFormState,
} from "./tunnelEditorForm";

function host(overrides: Partial<JumpHost> = {}): JumpHost {
  return {
    id: "h1",
    alias: "Ops",
    user: "ops",
    host: "jump.example",
    port: 2222,
    identity_file: "/keys/host",
    ...overrides,
  };
}

function config(overrides: Partial<TunnelConfig> = {}): TunnelConfig {
  return {
    id: "t1",
    name: "tunnel",
    raw_command: "ssh -L 1:h:2 u@j",
    jump_user: "u",
    jump_host: "j",
    jump_port: 22,
    forwards: [{ local_port: 1, remote_host: "h", remote_port: 2, kind: "local" }],
    bind_all: false,
    identity_file: null,
    auto_reconnect: true,
    ...overrides,
  };
}

function form(overrides: Partial<EditorFormState> = {}): EditorFormState {
  return {
    jumpMode: "manual",
    jumpHostId: "",
    jumpUser: "u",
    jumpHost: "j",
    jumpPort: "22",
    identityMode: "override",
    identityFile: "",
    forwards: [{ localPort: "1", remoteHost: "h", remotePort: "2" }],
    bindAll: false,
    ...overrides,
  };
}

function codes(state: EditorFormState, hosts: JumpHost[] = []): string[] {
  return validateFormState(state, hosts).map((e) => e.code);
}

describe("tunnelEditorForm jump host mode", () => {
  it("config_to_form_linked_preselects_host", () => {
    const state = configToFormState(
      config({
        jump_host_id: "h1",
        identity_override: false,
        identity_file: "/keys/host",
      }),
      [host()],
    );
    expect(state.jumpMode).toBe("library");
    expect(state.jumpHostId).toBe("h1");
    expect(state.identityMode).toBe("inherit");
  });

  it("config_to_form_manual_uses_inline_values", () => {
    const state = configToFormState(
      config({ jump_user: "inline", jump_host: "inline-host", jump_port: 2200 }),
      [host()],
    );
    expect(state.jumpMode).toBe("manual");
    expect(state.jumpHostId).toBe("");
    expect(state.jumpUser).toBe("inline");
    expect(state.jumpHost).toBe("inline-host");
    expect(state.jumpPort).toBe("2200");
    expect(state.identityMode).toBe("override");
  });

  it("validate_library_requires_existing_host", () => {
    expect(codes(form({ jumpMode: "library", jumpHostId: "" }), [host()])).toContain(
      "editor.jumpHostRequired",
    );
    expect(
      codes(form({ jumpMode: "library", jumpHostId: "missing" }), [host()]),
    ).toContain("editor.jumpHostRequired");
    expect(codes(form({ jumpMode: "library", jumpHostId: "h1" }), [host()])).toEqual(
      [],
    );
  });

  it("validate_manual_applies_user_host_port_rules", () => {
    expect(codes(form({ jumpUser: "" }))).toContain("editor.validate.usernameRequired");
    expect(codes(form({ jumpHost: "a b" }))).toContain("editor.validate.jumpHostNoSpaces");
    expect(codes(form({ jumpPort: "0" }))).toContain("editor.validate.portRange");
    expect(codes(form({ jumpPort: "65536" }))).toContain("editor.validate.portRange");
  });

  it("form_to_command_inherit_omits_identity", () => {
    const result = formToCommand(
      form({
        jumpMode: "library",
        jumpHostId: "h1",
        identityMode: "inherit",
        identityFile: "/keys/ignored",
      }),
      [host()],
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.command).not.toContain("-i");
    expect(result.command).toContain("ops@jump.example");
    expect(result.command).toContain("-p 2222");
  });

  it("form_to_command_override_includes_identity", () => {
    const result = formToCommand(
      form({
        jumpMode: "library",
        jumpHostId: "h1",
        identityMode: "override",
        identityFile: "/keys/own",
      }),
      [host()],
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.command).toContain("-i /keys/own");
  });

  it("form_to_command_brackets_ipv6", () => {
    const result = formToCommand(form({ jumpHost: "::1" }), []);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.command).toContain("u@[::1]");
  });

  it("form_to_jump_link_library_and_manual_flags", () => {
    expect(
      formToJumpLink(
        form({
          jumpMode: "library",
          jumpHostId: "h1",
          identityMode: "override",
          identityFile: "/keys/own",
        }),
        [host()],
      ),
    ).toEqual({ jump_host_id: "h1", jump_host_manual: false, identity_override: true });
    expect(
      formToJumpLink(
        form({ jumpMode: "library", jumpHostId: "h1", identityMode: "inherit" }),
        [host()],
      ),
    ).toEqual({ jump_host_id: "h1", jump_host_manual: false, identity_override: false });
    expect(formToJumpLink(form(), [host()])).toEqual({
      jump_host_manual: true,
      identity_override: false,
    });
  });

  it("switch_to_library_with_empty_identity_inherits", () => {
    // Fresh manual form (override + empty path) switches to the library: the
    // empty override must become inherit so the host default is materialized.
    const manual = form({
      jumpMode: "manual",
      identityMode: "override",
      identityFile: "",
    });
    const switched = switchJumpMode(manual, "library");
    expect(switched.jumpMode).toBe("library");
    expect(switched.identityMode).toBe("inherit");

    const selected = selectJumpHost(switched, host());
    expect(selected.jumpMode).toBe("library");
    expect(selected.jumpHostId).toBe("h1");
    expect(selected.identityMode).toBe("inherit");

    // A real custom path keeps the explicit override through mode changes.
    const custom = form({
      jumpMode: "manual",
      identityMode: "override",
      identityFile: "/keys/own",
    });
    expect(switchJumpMode(custom, "library").identityMode).toBe("override");
    expect(selectJumpHost(switchJumpMode(custom, "library"), host()).identityMode).toBe(
      "override",
    );

    // Defensive link metadata: an empty override cannot override anything.
    expect(
      formToJumpLink(
        { ...selected, identityMode: "override", identityFile: "   " },
        [host()],
      ),
    ).toEqual({ jump_host_id: "h1", jump_host_manual: false, identity_override: false });
    expect(formToJumpLink(custom, [host()])).toEqual({
      jump_host_manual: true,
      identity_override: false,
    });
  });

  it("match_jump_host_id_exact_triple", () => {
    expect(matchJumpHostId("ops", "jump.example", 2222, [host()])).toBe("h1");
    expect(matchJumpHostId("ops", "jump.example", 22, [host()])).toBeNull();
    expect(matchJumpHostId("other", "jump.example", 2222, [host()])).toBeNull();
  });
});

describe("duplicateFormState (clone prefill)", () => {
  it("pure_local_config_matches_config_to_form_state_field_by_field", () => {
    const cfg = config({
      jump_host_id: "h1",
      jump_host_manual: false,
      identity_override: false,
      identity_file: "/keys/host",
      bind_all: true,
      forwards: [
        { local_port: 1, remote_host: "h", remote_port: 2, kind: "local" },
        { local_port: 3, remote_host: "h2", remote_port: 4, kind: "local" },
      ],
    });
    // Whole-object equality: any mismatch on any of the nine fields fails.
    expect(duplicateFormState(cfg, [host()])).toEqual(
      configToFormState(cfg, [host()]),
    );
  });

  it("drops_non_local_forwards_keeping_local_relative_order", () => {
    const state = duplicateFormState(
      config({
        forwards: [
          { local_port: 5, remote_host: "a", remote_port: 1, kind: "dynamic" },
          { local_port: 1, remote_host: "h", remote_port: 2, kind: "local" },
          { local_port: 6, remote_host: "srv", remote_port: 22, kind: "remote" },
          { local_port: 7, remote_host: "h3", remote_port: 3, kind: "local" },
          { local_port: 8, remote_host: "x", remote_port: 9, kind: "future-kind" },
        ],
      }),
      [],
    );
    expect(state.forwards).toEqual([
      { localPort: "1", remoteHost: "h", remotePort: "2" },
      { localPort: "7", remoteHost: "h3", remotePort: "3" },
    ]);
  });

  it("empty_forwards_when_nothing_is_local_validation_blocks_the_save", () => {
    const state = duplicateFormState(
      config({
        forwards: [
          { local_port: 5, remote_host: "a", remote_port: 1, kind: "dynamic" },
          { local_port: 6, remote_host: "srv", remote_port: 22, kind: "remote" },
        ],
      }),
      [],
    );
    expect(state.forwards).toEqual([]);
    // A locked-kind source yields a form that cannot save as-is: the empty
    // forwards fail validation, so the save is intercepted (the user adds a
    // rule or switches to the command tab, where the raw original lives).
    expect(codes(state, [])).toContain("editor.validate.forwardsRequired");
  });

  it("restores_library_link_and_identity_mode", () => {
    const linked = duplicateFormState(
      config({
        jump_host_id: "h1",
        jump_host_manual: false,
        identity_override: false,
        identity_file: "/keys/host",
      }),
      [host()],
    );
    expect(linked.jumpMode).toBe("library");
    expect(linked.jumpHostId).toBe("h1");
    expect(linked.identityMode).toBe("inherit");

    const override = duplicateFormState(
      config({
        jump_host_id: "h1",
        jump_host_manual: false,
        identity_override: true,
        identity_file: "/keys/own",
      }),
      [host()],
    );
    expect(override.jumpMode).toBe("library");
    expect(override.identityMode).toBe("override");
  });

  it("carries_bind_all_identity_file_and_first_hop_mirror_fields", () => {
    const state = duplicateFormState(
      config({
        bind_all: true,
        identity_file: "/keys/own",
        jump_user: "mu",
        jump_host: "mh",
        jump_port: 2222,
        hops: [
          { user: "first", host: "first-host", port: 2201 },
          { user: "second", host: "second-host", port: 2202 },
        ],
      }),
      [],
    );
    expect(state.bindAll).toBe(true);
    expect(state.identityFile).toBe("/keys/own");
    // Multi-hop source: the legacy mirror fields (the first hop) are carried
    // over unchanged; extra hops are not representable in the form.
    expect(state.jumpMode).toBe("manual");
    expect(state.jumpUser).toBe("mu");
    expect(state.jumpHost).toBe("mh");
    expect(state.jumpPort).toBe("2222");
  });
});
