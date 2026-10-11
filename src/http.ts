// Small pieces every route uses: responses, cookies, random tokens, hashes.

/** Extra headers for a response: a library's `Headers`, or name/value pairs. */
export type ExtraHeaders = Headers | [string, string][];

/**
 * Copy headers across without folding two cookies into one: `Set-Cookie` is
 * the one header that may not be comma-joined, so it goes through
 * `getSetCookie()` and every other header through `forEach`.
 */
function merge(target: Headers, extra?: ExtraHeaders): void {
  if (!extra) return;
  if (Array.isArray(extra)) {
    for (const [key, value] of extra) target.append(key, value);
    return;
  }
  for (const cookie of extra.getSetCookie()) target.append('Set-Cookie', cookie);
  extra.forEach((value, key) => {
    if (key.toLowerCase() !== 'set-cookie') target.set(key, value);
  });
}

export function json(data: unknown, status = 200, headers?: ExtraHeaders): Response {
  const out = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  merge(out, headers);
  return new Response(JSON.stringify(data), { status, headers: out });
}

/** An API error: a stable machine word and a sentence a person can act on. */
export function apiError(status: number, code: string, message: string): Response {
  return json({ error: code, message }, status);
}

export function html(body: string, status = 200, headers?: ExtraHeaders): Response {
  const out = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    // Every page here either signs someone in or hands out access, so none
    // of them may be framed.
    'Content-Security-Policy': "frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  merge(out, headers);
  return new Response(body, { status, headers: out });
}

export function redirect(location: string, status = 302, headers?: ExtraHeaders): Response {
  const out = new Headers({ 'Cache-Control': 'no-store' });
  merge(out, headers);
  out.set('Location', location);
  return new Response(null, { status, headers: out });
}

export function escapeHTML(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

// MARK: - Cookies

export function cookies(request: Request): Map<string, string> {
  const jar = new Map<string, string>();
  for (const part of (request.headers.get('Cookie') ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (name && !jar.has(name)) jar.set(name, part.slice(index + 1).trim());
  }
  return jar;
}

export interface CookieOptions {
  maxAge: number;
  /** Plain http on loopback cannot carry `Secure`, and so cannot use `__Host-`. */
  secure: boolean;
  sameSite?: 'Lax' | 'Strict' | 'None';
}

export function cookieName(base: string, secure: boolean): string {
  return secure ? `__Host-${base}` : base;
}

export function setCookie(name: string, value: string, options: CookieOptions): string {
  const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', `Max-Age=${options.maxAge}`, `SameSite=${options.sameSite ?? 'Lax'}`];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

// MARK: - Tokens and hashes

export function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 256 random bits, URL-safe. Every secret this Worker mints is one of these. */
export function randomToken(byteCount = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(byteCount)));
}

export async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

export async function sha256url(text: string): Promise<string> {
  return base64url(await sha256(text));
}

export async function sha256hex(text: string): Promise<string> {
  return [...(await sha256(text))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Equal-time comparison for secrets that arrive from a client. */
export function timingSafeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left[i]! ^ right[i]!;
  return difference === 0;
}

/**
 * A path on this origin to return to after signing in, or nil.
 *
 * `//evil.example` is a path to a browser and a host to a redirect, and
 * `/\evil.example` is the same thing to some of them; both are refused, as is
 * anything that is not a path at all.
 */
export function localPath(value: string | null | undefined): string | null {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
  if (/[\u0000-\u001f]/.test(value)) return null;
  return value;
}
