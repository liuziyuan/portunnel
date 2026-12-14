// Pure builder for the standard `ssh` login command of a jump host (B7).
// Mirrors the design table in 提案/设计文档 §5.6: -p only for non-22 ports,
// -i only for a non-empty identity, double quotes around paths with
// whitespace. Usernames may contain '@' (the host field forbids '@', so the
// user@host join stays unambiguous); IPv6 addresses arrive bare (no brackets,
// per the jump host validation rules) and are passed through as-is.

export interface SshCommandSource {
  user: string;
  host: string;
  port: number;
  identity_file?: string | null;
}

export function buildSshCommand(host: SshCommandSource): string {
  const parts: string[] = ["ssh"];
  if (host.port !== 22) {
    parts.push("-p", String(host.port));
  }
  parts.push(`${host.user}@${host.host}`);
  const identity = (host.identity_file ?? "").trim();
  if (identity) {
    parts.push("-i");
    parts.push(/\s/.test(identity) ? `"${identity}"` : identity);
  }
  return parts.join(" ");
}
