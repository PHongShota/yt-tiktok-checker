export const AUTH_COOKIE_NAME = "yt_checker_auth";
const TOKEN_MESSAGE = "yt-tiktok-checker-authenticated-v1";

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function getAppPassword(): string {
  return (process.env.APP_PASSWORD || "").trim();
}

export function isAuthEnabled(): boolean {
  return getAppPassword().length > 0;
}

export async function computeAuthToken(password: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(TOKEN_MESSAGE));
  return toHex(sig);
}

export async function verifyAuthToken(token: string | undefined): Promise<boolean> {
  const password = getAppPassword();
  if (!password) return true;
  if (!token) return false;
  const expected = await computeAuthToken(password);
  if (token.length !== expected.length) return false;
  // Constant-time comparison
  let diff = 0;
  for (let i = 0; i < token.length; i++) {
    diff |= token.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}
