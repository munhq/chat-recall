/**
 * The two keys of the Cloudflare Turnstile widget.
 *
 * The check is on only when both are set. The browser needs the public site key
 * to make a token and the server needs the secret to check it, so with one key
 * alone no person could sign in.
 */
export function turnstileKeys(): { siteKey: string; secretKey: string } | null {
  const siteKey = process.env.TURNSTILE_SITE_KEY?.trim();
  const secretKey = process.env.TURNSTILE_SECRET_KEY?.trim();
  return siteKey && secretKey ? { siteKey, secretKey } : null;
}
