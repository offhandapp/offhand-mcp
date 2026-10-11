// MCP Events: the push half for agents whose platform has no receiver a
// person can paste — ChatGPT's dots and Work chats (2026-10-07). Where
// `wakes.ts` calls a URL the person gave, here the agent's own client
// subscribes over /mcp (`events/subscribe`, protocol 2026-07-28) with a
// callback and a signing secret, and this server posts to it when a task is
// handed to that agent. Spec: developers.openai.com/plugins/build/mcp-events.
// The SDK pinned here has no events, so the three methods are registered as
// custom requests in `mcp.ts` and the delivery is this file's.
//
// One event, `task.assigned`. Its payload is the task's id, title and note —
// what the agent would read next with list_todos, which the subscription
// needs the read scope for — and who handed it over. Never an instruction:
// the spec asks that user-authored text arrive as data.

import type { Env } from './config';
import { devMode } from './config';

export const TASK_ASSIGNED = 'task.assigned';

/** The answer to `events/list`. */
export const EVENT_DEFINITIONS = [
  {
    name: TASK_ASSIGNED,
    description:
      'A task on the person\'s Offhand list was handed to this agent — by the person or by another agent, with ' +
      'add_task and assignTo. Take it with set_task_status in_progress, do it, and leave it at done with one line ' +
      'on what you did, or at blocked with what you need.',
    delivery: ['webhook'],
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          description: 'The agent whose tasks to hear about, by the name it connected with. Defaults to yours.',
        },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: 'object',
      properties: {
        uuid: { type: 'string', description: 'The task, for set_task_status.' },
        id: { type: 'string', description: 'Its short id.' },
        title: { type: 'string' },
        note: { type: 'string', description: 'Why it was handed over, in the words of who handed it.' },
        assignedTo: { type: 'string' },
        assignedBy: { type: 'string', description: 'The agent that handed it over.' },
      },
      required: ['uuid', 'id', 'title', 'assignedTo', 'assignedBy'],
      additionalProperties: false,
    },
  },
] as const;

/** How long a subscription is granted before its client must subscribe again — and the most a revoked grant can go on being told. */
export const MAX_SUBSCRIPTION_MS = 24 * 60 * 60 * 1000;
const MIN_SUBSCRIPTION_MS = 60 * 1000;
/** After a secret is rotated, deliveries are signed with the old one too for this long. */
export const ROTATION_MS = 60 * 60 * 1000;
/** The spec's ceiling on one event's body. */
const MAX_BODY = 256 * 1024;
/** `CallbackEndpointError`, the spec's code for a callback that failed its challenge. */
export const CALLBACK_ENDPOINT_ERROR = -32015;

export function grantedUntil(ttlMs: number | null | undefined, now: number): number {
  const asked = typeof ttlMs === 'number' && Number.isFinite(ttlMs) ? ttlMs : MAX_SUBSCRIPTION_MS;
  return now + Math.min(MAX_SUBSCRIPTION_MS, Math.max(MIN_SUBSCRIPTION_MS, asked));
}

/** The signing key a `whsec_` secret holds, or undefined when it is not one the spec allows (24–64 bytes). */
export function secretBytes(secret: string): Uint8Array | undefined {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_')) return undefined;
  try {
    const bytes = Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

const PRIVATE_V4 = [/^10\./, /^127\./, /^169\.254\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

/**
 * The callback to keep, or why not: https, no password, and no local or
 * private address — the spec's rule, so a subscription cannot point this
 * server at the network it runs in. Plain http to localhost from `npm run dev`.
 */
export function checkCallback(raw: string, env: Env): { url: string } | { refusal: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { refusal: 'delivery.url is not a URL' };
  }
  if (url.href.length > 2000 || url.username || url.password) return { refusal: 'delivery.url is too long, or carries a password' };
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const local = host === 'localhost' || host === '127.0.0.1';
  if (url.protocol === 'http:' && local && devMode(env)) return { url: url.href };
  if (url.protocol !== 'https:') return { refusal: 'delivery.url is https' };
  if (
    local ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    !host.includes('.') && !host.includes(':') ||
    PRIVATE_V4.some((range) => range.test(host)) ||
    host.includes(':') // an IPv6 literal: none is a callback ChatGPT gives
  ) {
    return { refusal: 'delivery.url is a local or private address' };
  }
  return { url: url.href };
}

const b64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

/** Standard Webhooks: `v1,` and the HMAC-SHA256 of `id.timestamp.body`, space-separated for each secret. */
export async function signature(secrets: string[], id: string, timestamp: number, body: string): Promise<string> {
  const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
  const parts: string[] = [];
  for (const secret of secrets) {
    const bytes = secretBytes(secret);
    if (!bytes) continue;
    const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    parts.push(`v1,${b64(await crypto.subtle.sign('HMAC', key, signed))}`);
  }
  return parts.join(' ');
}

function randomID(prefix: string): string {
  return `${prefix}_${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export const newSubscriptionID = () => randomID('sub');
export const newEventID = () => randomID('evt');

/** One signed POST, never following a redirect. Signed afresh each try, as the spec asks of a retry. */
export async function signedPost(
  url: string,
  subscriptionID: string,
  secrets: string[],
  id: string,
  body: string,
  timeoutMs: number,
  now = Date.now(),
): Promise<Response> {
  if (new TextEncoder().encode(body).length > MAX_BODY) throw new Error('the event is over 256 KiB');
  const timestamp = Math.floor(now / 1000);
  return fetch(url, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': await signature(secrets, id, timestamp, body),
      'X-MCP-Subscription-Id': subscriptionID,
    },
    body,
  });
}

/**
 * The callback's challenge, before a subscription is kept: a random string
 * the callback must echo, compared in constant time. The reason is the
 * spec's `challenge_failed` or `timeout`.
 */
export async function verifyCallback(
  url: string,
  subscriptionID: string,
  secret: string,
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; reason: 'challenge_failed' | 'timeout' }> {
  const challenge = b64(crypto.getRandomValues(new Uint8Array(24)));
  let response: Response;
  try {
    response = await signedPost(url, subscriptionID, [secret], randomID('msg'), JSON.stringify({ type: 'verification', challenge }), timeoutMs);
  } catch (error) {
    return { ok: false, reason: (error as Error).name === 'TimeoutError' ? 'timeout' : 'challenge_failed' };
  }
  if (!response.ok) return { ok: false, reason: 'challenge_failed' };
  const echoed = await response
    .json()
    .then((body) => (body as { challenge?: unknown }).challenge)
    .catch(() => undefined);
  return typeof echoed === 'string' && sameString(echoed, challenge) ? { ok: true } : { ok: false, reason: 'challenge_failed' };
}

function sameString(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
