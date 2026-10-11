// How fast, and how much: the rate limits in front of sign-in, registration,
// upload, MCP and transcription, and the caps on what one account may hold.
// `Cloud/PUBLIC.md`, work orders D7 and D8.
//
// **The rate limits are advisory, and that is enough.** Cloudflare's binding
// counts per location and is eventually consistent, so a burst can overshoot
// it; what it has to do is keep a flood from exhausting a day's KV writes or a
// transcription provider's bill, not account for every request. A missing
// binding lets the request through, so a test or a `wrangler dev` without one
// behaves as it always has.
//
// **Anonymous limits are per IP, and never on `/oauth/token`.** claude.ai and
// ChatGPT refresh every person's token from a handful of egress addresses, so
// a per-IP limit there would throttle everybody at once — and a refresh token
// cannot be guessed. **Registration has a binding of its own**
// (`LIMIT_REGISTER`, 120 a minute): Muse and Grok Bot register a client by
// DCR from their platforms' servers for every person who connects one, so
// sign-in's 20 a minute would refuse a launch's rush at the first step
// (`Cloud/AGENT-TASKS.md`, "Ready for strangers"). Account limits are keyed by the account, which is known
// only after the session or the grant has been checked.

import type { Env } from './config';
import { apiError } from './http';

/** Anonymous routes, counted per IP under `LIMIT_ANON`, each on its own key. */
export type AnonymousBucket = 'register' | 'signin' | 'app-token' | 'apple-native';

/** Signed-in routes, counted per account. `asr` has a binding of its own. */
export type AccountBucket = 'sync' | 'mcp' | 'asr';

/** Seconds a limited client is told to wait: the binding's longest period. */
export const RETRY_AFTER_SECONDS = 60;

// D8's caps. The human's real list is under 500 tasks; these are for a list
// nobody keeps by hand.
export const MAX_SYNC_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_TASK_ROWS_PER_DEVICE = 50_000;
export const MAX_NOTE_ROWS_PER_DEVICE = 50_000;
export const MAX_GROUP_ROWS_PER_DEVICE = 2_000;
export const MAX_DEVICES_PER_ACCOUNT = 20;
/**
 * Tasks agents added that no device has written yet (`add_task`). A device
 * writes them all on its next sync, so this many waiting is a loop or a list
 * whose devices have stopped syncing — either way, not one more.
 */
export const MAX_PENDING_ADDITIONS = 200;

/**
 * Assignments agents made that no device has applied yet (`add_task` with `assignTo`) —
 * the additions' cap, for their reason. Until a device build applies them
 * none is ever taken off, so this is also how many an account can hold.
 */
export const MAX_PENDING_ASSIGNMENTS = 200;

/**
 * The tasks agents added, and their assignments, an account keeps when no
 * device syncs it (2026-10-07: the release is agents handing each other
 * tasks, with no app). Nothing ever writes them elsewhere, so they are the
 * list, and this is its size — the devices' caps' order, for a list nobody
 * keeps by hand. `MAX_PENDING_ADDITIONS` holds again once a device signs in.
 */
export const MAX_AGENT_TASKS = 5_000;

/**
 * The most MCP Events subscriptions one account keeps (`events.ts`): one per
 * agent and callback, so a few dozen is every agent a person could connect.
 */
export const MAX_EVENT_SUBSCRIPTIONS = 20;

/**
 * Thrown by `UserStore.sync` when an upload would cross one of the caps
 * above; `api.ts` answers it with `413 too_many`. Over the Durable Object's
 * RPC boundary `instanceof` may not survive, so `api.ts` also matches the
 * `code` property, which the serialization carries.
 */
export class StoreLimitError extends Error {
  readonly code = 'too_many';
}

/**
 * Which anonymous bucket a request falls in, or `null` for one that is not
 * limited here: `POST /oauth/register`, `/auth/start/*` and `/auth/app`,
 * `POST /api/auth/token`, `POST /api/auth/apple`.
 */
export function anonymousBucket(request: Request): AnonymousBucket | null {
  const path = new URL(request.url).pathname;
  if (request.method === 'POST' && path === '/oauth/register') return 'register';
  if (path.startsWith('/auth/start/') || path === '/auth/app') return 'signin';
  if (request.method !== 'POST') return null;
  if (path === '/api/auth/token') return 'app-token';
  if (path === '/api/auth/apple') return 'apple-native';
  return null;
}

/**
 * Called in `index.ts` before the OAuth provider, which answers
 * `/oauth/register` itself. `null` lets the request through.
 */
export async function limitAnonymous(request: Request, env: Env): Promise<Response | null> {
  const bucket = anonymousBucket(request);
  if (!bucket) return null;
  const ip = request.headers.get('cf-connecting-ip');
  const binding = bucket === 'register' ? env.LIMIT_REGISTER : env.LIMIT_ANON;
  if (!ip || !binding) return null;
  const { success } = await binding.limit({ key: `${bucket}:${ip}` });
  return success ? null : rateLimited();
}

/**
 * Called once the account is known: `api.ts` for `sync` and `asr`,
 * `mcpApiHandler` for `mcp`. `null` lets the request through.
 */
export async function limitAccount(env: Env, bucket: AccountBucket, userId: string): Promise<Response | null> {
  const binding = bucket === 'asr' ? env.LIMIT_ASR : env.LIMIT_ACCOUNT;
  if (!binding) return null;
  const { success } = await binding.limit({ key: `${bucket}:${userId}` });
  return success ? null : rateLimited();
}

/** The one answer a limited request gets, on every route. */
export function rateLimited(): Response {
  const response = apiError(429, 'rate_limited', 'Too many requests. Wait a minute and try again.');
  response.headers.set('Retry-After', String(RETRY_AFTER_SECONDS));
  return response;
}

/**
 * The body of an upload, or a `413 too_large` — checked against the declared
 * `Content-Length` before reading, and against the bytes actually read after,
 * since a chunked body declares nothing.
 */
export async function readCappedBody(request: Request, max: number): Promise<ArrayBuffer | Response> {
  const declared = Number(request.headers.get('Content-Length') ?? '0');
  if (Number.isFinite(declared) && declared > max) {
    return apiError(413, 'too_large', 'That upload is too large to send.');
  }
  const body = await request.arrayBuffer();
  if (body.byteLength > max) return apiError(413, 'too_large', 'That upload is too large to send.');
  return body;
}
