// OpenSSH-style SHA256 fingerprints for local public keys, computed in the
// WebView so no key material ever leaves the device.

/**
 * Fingerprint of the key blob inside a public key line
 * ("type base64 [comment]"), formatted like `SHA256:...` with base64 padding
 * stripped. Returns "" for malformed input or when Web Crypto is unavailable.
 */
export async function computeKeyFingerprint(
  publicKey: string,
): Promise<string> {
  const blob = publicKey.trim().split(/\s+/)[1];
  if (!blob) return "";
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(blob), (c) => c.charCodeAt(0));
  } catch {
    return "";
  }
  try {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    let binary = "";
    for (const byte of new Uint8Array(digest)) {
      binary += String.fromCharCode(byte);
    }
    return `SHA256:${btoa(binary).replace(/=+$/, "")}`;
  } catch {
    return "";
  }
}
