// Waking an agent when a task is handed to it — the push half of agents
// handing each other work (2026-10-07). MCP is pull-only, so an agent that
// checked the list on a schedule ran 288 times a day to find ten tasks, and
// paid its tool schemas every time (`Cloud/AGENT-TASKS.md`, "What the eval
// measured"). Instead the person gives this server one receiver per agent —
// the URL its own platform runs and the key it takes — and `add_task` with
// `assignTo` calls it once, with the task's id and nothing else. The agent
// then reads the task and reports through /mcp as it always has.
//
// Decided by the human on 2026-10-05 (`Cloud/README.md`, "Starting an agent from
// the phone"): this server may start a person's agents and keep the keys that
// do it, encrypted in the account's own Durable Object and revocable at the
// agent. **Only the person registers a receiver**, from their own session: an
// agent naming where it, or another agent, is woken would be an agent
// widening its own reach. A client that subscribes over /mcp itself, under
// its own grant, is `events.ts`; `UserStore.wake` sends through both.

import type { Env } from './config';
import { devMode } from './config';
import { wakeLine } from './prompt';

export const RECEIVER_KINDS = ['claude-routine', 'webhook'] as const;
/** The kinds a person pastes a URL and key for, and `email`: an agent connected by its address, whose key this server makes (`mail.ts`). */
export type ReceiverKind = (typeof RECEIVER_KINDS)[number] | 'email';

/** A receiver as the person gave it, before it is kept. */
export interface ReceiverArgs {
  kind: string;
  url: string;
  token: string;
}

/** A receiver as it is listed back: never its key. */
export interface ReceiverRow {
  agent: string;
  kind: ReceiverKind;
  host: string;
  /** Where an `email` agent is sent its tasks. */
  address?: string;
  createdAt: string;
  lastWake?: { at: string; ok: boolean; status?: number };
}

/** The most wakes one agent is sent an hour — under Claude's own 30 fires an hour per routine. */
export const MAX_WAKES_PER_HOUR = 20;
/** How long a receiver has to answer before the wake counts as failed. */
export const WAKE_TIMEOUT_MS = 5000;

const CLAUDE_ROUTINE = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/[A-Za-z0-9_-]{1,100}\/fire$/;

/**
 * The fire URL behind what a person pasted for a Claude routine — its page
 * (`claude.ai/code/routines/trig_…`) or its bare id, as well as the URL
 * itself. claude.ai shows a routine's link and its token, never the address
 * its API trigger answers on (the human, 2026-10-08). Anything else
 * comes back as pasted.
 */
export function routineFireURL(pasted: string): string {
  const text = pasted.trim();
  const id = text.match(/^(?:https:\/\/claude\.ai\/code\/routines\/)?(trig_[A-Za-z0-9_-]{1,100})(?:[/?#].*)?$/)?.[1];
  return id ? `https://api.anthropic.com/v1/claude_code/routines/${id}/fire` : text;
}

/**
 * The kind a pasted URL is, so the account page asks for only a URL and a
 * key: Anthropic's fire endpoint is a Claude routine, anything else a webhook.
 */
export function receiverKind(url: string): ReceiverKind {
  return CLAUDE_ROUTINE.test(url.trim()) ? 'claude-routine' : 'webhook';
}

/**
 * The receiver to keep, or the sentence saying what is wrong with it. A
 * Claude routine is only ever Anthropic's own fire endpoint; any other
 * receiver is an https URL — Grok Bot's routine webhook, Poke's inbound API,
 * a person's own server — and plain http only from `npm run dev`.
 */
export function checkReceiver(
  args: ReceiverArgs,
  env: Env,
): { receiver: { kind: ReceiverKind; url: string; token: string } } | { refusal: string } {
  if (!(RECEIVER_KINDS as readonly string[]).includes(args.kind)) {
    return { refusal: `kind is one of ${RECEIVER_KINDS.join(', ')}` };
  }
  const kind = args.kind as (typeof RECEIVER_KINDS)[number];
  const token = (args.token ?? '').trim();
  if (!token || token.length > 4000) return { refusal: 'token is the key the receiver takes, as its platform showed it' };
  let url: URL;
  try {
    url = new URL((args.url ?? '').trim());
  } catch {
    return { refusal: 'url is the address the agent’s platform gave for starting it' };
  }
  if (url.href.length > 2000 || url.username || url.password) return { refusal: 'url is too long, or carries a password' };
  if (kind === 'claude-routine' && !CLAUDE_ROUTINE.test(url.href)) {
    return { refusal: 'a Claude routine’s url is https://api.anthropic.com/v1/claude_code/routines/<id>/fire' };
  }
  const local = url.protocol === 'http:' && devMode(env) && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) return { refusal: 'url is https' };
  return { receiver: { kind, url: url.href, token } };
}

/**
 * The request that wakes an agent: the task's id, and a line saying what to
 * do with it — never its title or anything else of the list, which the agent
 * reads through /mcp with its own grant. Each platform's shape: a Claude
 * routine takes `text`; a webhook gets `task` (Grok Bot) and `message` (Poke).
 */
/**
 * The POST that wakes an agent: its key as a bearer token, and the line that
 * says which task. **Never following a redirect**, as an MCP Events delivery
 * does not (`events.ts`): a followed redirect carries every header to the
 * next address, the key with it, whatever host that is — and a receiver's
 * open redirect would hand the person's key to anybody. A 3xx is a wake that
 * failed, and the account page says so. Found by ChatGPT's review of the
 * self-hosted server (2026-10-11).
 */
export function wakeRequest(kind: ReceiverKind, url: string, token: string, taskID: string, agent: string): Request {
  const line = wakeLine(taskID, agent);
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  if (kind === 'claude-routine') {
    headers['anthropic-version'] = '2023-06-01';
    headers['anthropic-beta'] = 'experimental-cc-routine-2026-04-01';
    return new Request(url, { method: 'POST', headers, body: JSON.stringify({ text: line }), redirect: 'manual' });
  }
  return new Request(url, { method: 'POST', headers, body: JSON.stringify({ task: taskID, agent, message: line }), redirect: 'manual' });
}

// MARK: - Keeping the key

/**
 * The key receivers' keys are sealed with: `RECEIVER_KEY`, 32 bytes in
 * base64 (`wrangler secret put RECEIVER_KEY`). Without it no receiver can be
 * kept, and none is woken.
 */
async function sealingKey(env: Env): Promise<CryptoKey | undefined> {
  const raw = env.RECEIVER_KEY;
  if (!raw) return undefined;
  const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  if (bytes.length !== 32) return undefined;
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

const b64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** The key, sealed with the account's agent name as associated data — or undefined without `RECEIVER_KEY`. */
export async function seal(env: Env, agent: string, token: string): Promise<string | undefined> {
  const key = await sealingKey(env);
  if (!key) return undefined;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(agent) },
    key,
    new TextEncoder().encode(token),
  );
  return `${b64(iv)}.${b64(sealed)}`;
}

export async function unseal(env: Env, agent: string, sealed: string): Promise<string | undefined> {
  const key = await sealingKey(env);
  const [iv, body] = sealed.split('.');
  if (!key || !iv || !body) return undefined;
  try {
    const opened = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(iv), additionalData: new TextEncoder().encode(agent) },
      key,
      unb64(body),
    );
    return new TextDecoder().decode(opened);
  } catch {
    return undefined;
  }
}
