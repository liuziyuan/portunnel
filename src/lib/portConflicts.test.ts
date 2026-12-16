import { describe, expect, it } from "vitest";
import type { ForwardKind, ForwardSpec, TunnelConfig, TunnelInfo } from "../types";
import { findPortConflicts } from "./portConflicts";

function spec(local: number, kind: ForwardKind = "local"): ForwardSpec {
  return { local_port: local, remote_host: "h", remote_port: 80, kind };
}

function config(name: string, forwards: ForwardSpec[]): TunnelConfig {
  return {
    id: name,
    name,
    raw_command: "ssh -L 1:h:2 j",
    jump_user: "u",
    jump_host: "jump",
    jump_port: 22,
    forwards,
    bind_all: false,
    identity_file: null,
    auto_reconnect: true,
  };
}

function tunnel(name: string, forwards: ForwardSpec[]): TunnelInfo {
  return { config: config(name, forwards), state: { type: "Disconnected" } };
}

describe("findPortConflicts", () => {
  it("reports nothing when ports are distinct", () => {
    expect(
      findPortConflicts({ forwards: [spec(8080)] }, [tunnel("alpha", [spec(9090)])]),
    ).toEqual([]);
  });

  it("reports a port used by another tunnel, naming it", () => {
    expect(
      findPortConflicts({ forwards: [spec(8080)] }, [tunnel("alpha", [spec(8080)])]),
    ).toEqual([
      {
        port: 8080,
        others: [{ id: "alpha", name: "alpha" }],
        selfCount: 1,
        suggestion: 8081,
      },
    ]);
  });

  it("suggests the first port not used by any known tunnel", () => {
    expect(
      findPortConflicts(
        { forwards: [spec(8080)] },
        [tunnel("alpha", [spec(8080), spec(8081)])],
      )[0].suggestion,
    ).toBe(8082);
  });

  it("skips consecutive ports taken by other tunnels", () => {
    expect(
      findPortConflicts({ forwards: [spec(8080)] }, [
        tunnel("alpha", [spec(8080), spec(8081)]),
        tunnel("beta", [spec(8082)]),
      ])[0].suggestion,
    ).toBe(8083);
  });

  it("suggestion avoids the candidate's own sibling rules", () => {
    expect(
      findPortConflicts(
        { forwards: [spec(8080), spec(8081)] },
        [tunnel("alpha", [spec(8080)])],
      )[0].suggestion,
    ).toBe(8082);
  });

  it("excludes the tunnel being edited from the comparison", () => {
    expect(
      findPortConflicts(
        { id: "self", forwards: [spec(8080)] },
        [tunnel("self", [spec(8080)])],
      ),
    ).toEqual([]);
  });

  it("reports a port repeated within the candidate tunnel", () => {
    expect(
      findPortConflicts({ forwards: [spec(8080), spec(8080)] }, []),
    ).toEqual([
      { port: 8080, others: [], selfCount: 2, suggestion: 8081 },
    ]);
  });

  it("ignores remote rules (their port lives on the server)", () => {
    expect(
      findPortConflicts({ forwards: [spec(8080)] }, [tunnel("alpha", [spec(8080, "remote")])]),
    ).toEqual([]);
  });

  it("ignores port 0 (OS-assigned)", () => {
    expect(
      findPortConflicts({ forwards: [spec(0)] }, [tunnel("alpha", [spec(0)])]),
    ).toEqual([]);
  });

  it("counts dynamic rules as local listeners", () => {
    expect(
      findPortConflicts(
        { forwards: [spec(1080, "dynamic")] },
        [tunnel("alpha", [spec(1080, "dynamic")])],
      ),
    ).toEqual([
      {
        port: 1080,
        others: [{ id: "alpha", name: "alpha" }],
        selfCount: 1,
        suggestion: 1081,
      },
    ]);
  });

  it("merges several owners and sorts by port", () => {
    const result = findPortConflicts({ forwards: [spec(9000), spec(8080)] }, [
      tunnel("alpha", [spec(9000)]),
      tunnel("beta", [spec(9000)]),
      tunnel("gamma", [spec(8080)]),
    ]);
    expect(result.map((c) => c.port)).toEqual([8080, 9000]);
    expect(result[1].others.map((o) => o.name)).toEqual(["alpha", "beta"]);
  });
});
