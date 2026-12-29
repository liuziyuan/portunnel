import { describe, expect, it } from "vitest";
import {
  enqueuePrompt,
  removeJumpTestPrompts,
  removePromptById,
} from "./promptQueue";

interface Prompt {
  id: string;
  source?: "tunnel" | "jumpTest" | "replace";
  hostId?: string;
}

function prompt(id: string, overrides: Partial<Prompt> = {}): Prompt {
  return { id, ...overrides };
}

describe("enqueuePrompt", () => {
  it("appends at the tail, preserving arrival order", () => {
    const q = enqueuePrompt(enqueuePrompt<Prompt>([], prompt("a")), prompt("b"));
    expect(q.map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("ignores a duplicate id and keeps the same reference", () => {
    const q = [prompt("a")];
    expect(enqueuePrompt(q, prompt("a"))).toBe(q);
  });
});

describe("removePromptById", () => {
  it("removes the head and exposes the next item", () => {
    const q = [prompt("a"), prompt("b"), prompt("c")];
    const next = removePromptById(q, "a");
    expect(next.map((p) => p.id)).toEqual(["b", "c"]);
    expect(next[0]?.id).toBe("b");
  });

  it("removes a non-head item without disturbing order", () => {
    const q = [prompt("a"), prompt("b"), prompt("c")];
    expect(removePromptById(q, "b").map((p) => p.id)).toEqual(["a", "c"]);
  });

  it("is a no-op for an unknown id", () => {
    const q = [prompt("a")];
    expect(removePromptById(q, "zzz").map((p) => p.id)).toEqual(["a"]);
  });
});

describe("removeJumpTestPrompts", () => {
  it("drops only the matching host's jump-test prompts, anywhere in the queue", () => {
    const q: Prompt[] = [
      prompt("p1", { source: "jumpTest", hostId: "h1" }),
      prompt("p2", { source: "tunnel" }),
      prompt("p3", { source: "jumpTest", hostId: "h2" }),
      prompt("p4", { source: "jumpTest", hostId: "h1" }),
      prompt("p5", { source: "replace" }),
    ];
    expect(removeJumpTestPrompts(q, "h1").map((p) => p.id)).toEqual([
      "p2",
      "p3",
      "p5",
    ]);
  });

  it("removing the head lets the next prompt become the head", () => {
    const q: Prompt[] = [
      prompt("p1", { source: "jumpTest", hostId: "h1" }),
      prompt("p2", { source: "tunnel" }),
    ];
    expect(removeJumpTestPrompts(q, "h1")[0]?.id).toBe("p2");
  });

  it("does not match a tunnel prompt that happens to carry the same hostId", () => {
    const q: Prompt[] = [prompt("p1", { source: "tunnel", hostId: "h1" })];
    expect(removeJumpTestPrompts(q, "h1").map((p) => p.id)).toEqual(["p1"]);
  });

  it("leaves the queue empty when only the cancelled host was queued", () => {
    const q: Prompt[] = [prompt("p1", { source: "jumpTest", hostId: "h1" })];
    expect(removeJumpTestPrompts(q, "h1")).toEqual([]);
  });
});
