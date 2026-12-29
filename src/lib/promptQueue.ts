// Pure helpers for the pending backend-prompt queues (password / passphrase /
// host-key confirmation). Several prompts can arrive at once (e.g. the tray
// "connect all" starts many tunnels in parallel); the queue keeps every
// backend wait slot reachable, and only the head is shown to the user.

export interface PromptOrigin {
  /** Prompt origin: "tunnel" / "jumpTest" / "replace" (absent = tunnel). */
  source?: string;
  /** Jump-host library id; present only when source === "jumpTest". */
  hostId?: string;
}

/** Append a prompt; a duplicate id (same backend request emitted twice) is ignored. */
export function enqueuePrompt<T extends { id: string }>(queue: T[], item: T): T[] {
  if (queue.some((q) => q.id === item.id)) return queue;
  return [...queue, item];
}

/** Drop the prompt with this id (dequeue head, or close a submitted prompt). */
export function removePromptById<T extends { id: string }>(
  queue: readonly T[],
  id: string,
): T[] {
  return queue.filter((q) => q.id !== id);
}

/** Drop every jump-test prompt belonging to `hostId` (its test was cancelled).
 * Other hosts' tests and tunnel prompts stay queued untouched. */
export function removeJumpTestPrompts<T extends PromptOrigin>(
  queue: readonly T[],
  hostId: string,
): T[] {
  return queue.filter((q) => !(q.source === "jumpTest" && q.hostId === hostId));
}

/**
 * Drop every key-replace verification prompt belonging to `hostId`. The
 * replace command has settled (succeeded, failed or timed out), so any prompt
 * it left behind is stale. Jump-test and tunnel prompts are never matched
 * here, even for the same host.
 */
export function removeReplacePrompts<T extends PromptOrigin>(
  queue: readonly T[],
  hostId: string,
): T[] {
  return queue.filter((q) => !(q.source === "replace" && q.hostId === hostId));
}

/**
 * Drop every tunnel-origin prompt of `tunnelId` once that tunnel's state has
 * left "Connecting" (D6): the backend is no longer waiting for those answers
 * (answered, timed out, or aborted by disconnect/reconnect). Jump-test and
 * key-replace prompts share the queue but are never matched here.
 */
export function removeTunnelPrompts<T extends { id: string; source?: string }>(
  queue: readonly T[],
  tunnelId: string,
): T[] {
  return queue.filter(
    (q) => !(q.id === tunnelId && (q.source === undefined || q.source === "tunnel")),
  );
}
