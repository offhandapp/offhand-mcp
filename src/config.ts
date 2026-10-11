// What this Worker is configured with, and the one rule about local
// development that everything else leans on. The list's half only: what
// offhandapp.com adds for accounts, Pro and transcription is
// `account-env.ts`, merged into `Env` there.

import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { TaskStore } from './taskstore';

/**
 * The Durable Object class this Worker runs for a list: `TaskStore`, unless a
 * module adds `account` here — offhandapp.com's `UserStore`, in
 * `account-env.ts`. Added to rather than redeclared, so the list's half
 * compiles alone and the account half reads its own class through the same
 * `Env`.
 */
export interface StoreRegistry {}
type ListStoreClass = StoreRegistry extends { account: infer Account extends TaskStore } ? Account : TaskStore;

export interface Env {
  OAUTH_KV: KVNamespace;
  /**
   * Keys that find a list from outside it: an email agent's reply address
   * (`mail.ts`) — and, on offhandapp.com, sign-ins and sessions (`accounts.ts`).
   */
  ACCOUNTS: KVNamespace;
  /** One Durable Object per list (`TaskStore`; `UserStore` on offhandapp.com). */
  USER_STORE: DurableObjectNamespace<ListStoreClass>;
  /** Rate limits (`limits.ts`): per IP, per account, and transcription per account. */
  LIMIT_ANON?: RateLimit;
  LIMIT_ACCOUNT?: RateLimit;
  LIMIT_ASR?: RateLimit;
  /** Client registration (`/oauth/register`) per IP, apart from sign-in's `LIMIT_ANON`. */
  LIMIT_REGISTER?: RateLimit;
  /** Injected by `OAuthProvider` into every handler it calls. */
  OAUTH_PROVIDER: OAuthHelpers;

  /** Where the browser and agents reach this Worker: https://offhandapp.com, or a self-hosted server's own address. */
  PUBLIC_ORIGIN: string;
  /**
   * 32 bytes in base64 that seal the keys of the receivers agents are woken
   * through (`wakes.ts`), a secret (`wrangler secret put RECEIVER_KEY`).
   * Without it no receiver is kept and no agent is woken.
   */
  RECEIVER_KEY?: string;

  /**
   * Agents that take only email (`mail.ts`): the `send_email` binding, and
   * the domain their mail goes out from and their replies come back to — a
   * subdomain onboarded to Cloudflare Email Sending and Email Routing, never
   * offhandapp.com itself, whose mail goes elsewhere. Without both, no agent is
   * connected by email.
   */
  AGENT_MAIL?: SendEmail;
  AGENT_MAIL_DOMAIN?: string;
  /**
   * Comma-separated: the only domains an agent's address may be at — Instinct's
   * own, `mail.instinct.com` (`mailDomains` in `mail.ts`). Empty, and no agent
   * is connected by email.
   */
  AGENT_MAIL_TO_DOMAINS?: string;

  /**
   * Files with a task (`files.ts`): the R2 bucket that keeps them, and the
   * key their upload and download URLs are signed with, a secret (`wrangler
   * secret put FILES_KEY`). Without both, /mcp offers no files.
   */
  FILES?: R2Bucket;
  FILES_KEY?: string;
  /** Where file URLs point: its own host (files.offhandapp.com), or `PUBLIC_ORIGIN`. */
  FILES_ORIGIN?: string;

  /**
   * `1` offers goals on /mcp: `list_goals`, `propose_plan` and a goal's board.
   * The developer copy only, until goals ship (the human, 2026-10-07: the release
   * is agents handing each other tasks, goals after) — as a shipping Mac
   * build offers none of them (`MCPServer.toolDescriptions`).
   */
  GOAL_TOOLS?: string;
  /**
   * `1` offers `search_notes` on /mcp. The developer copy only, like goals
   * (the human, 2026-10-07: not in the release); a task's row still
   * carries the words of the note it came from (`fromNote`).
   */
  NOTE_TOOLS?: string;

  /**
   * A self-hosted server's one password (`selfhost.ts`), a secret (`wrangler
   * secret put OWNER_PASSWORD`). Unset, nobody can sign in, and no agent can
   * connect. offhandapp.com has none.
   */
  OWNER_PASSWORD?: string;

  // Local development only — see `devMode`.
  DEV_LOGIN?: string;
}

/** Props an MCP access token carries, written at `completeAuthorization`. */
export interface GrantProps {
  userId: string;
  /** The name the MCP client registered with; the default author of a report. */
  clientName: string;
}

export const SCOPE_READ = 'offhand:read';
export const SCOPE_REPORT = 'offhand:report';
export const SCOPES = [SCOPE_READ, SCOPE_REPORT] as const;

export function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

/**
 * Whether the development conveniences may run: the test-user sign-in, Pro for
 * everyone, the mock transcriber.
 *
 * **Two conditions, and the second is the one that matters.** The variable has
 * to be set, and the origin this Worker believes it is serving — and the one
 * the request actually arrived on — both have to be loopback. A variable
 * copied into production by mistake therefore does nothing: offhandapp.com is
 * not loopback, and no request to it can claim to be.
 */
export function devMode(env: Env, request?: Request): boolean {
  if (env.DEV_LOGIN !== '1') return false;
  if (!isLoopbackHost(new URL(env.PUBLIC_ORIGIN).hostname)) return false;
  if (request && !isLoopbackHost(new URL(request.url).hostname)) return false;
  return true;
}

export function origin(env: Env): string {
  return env.PUBLIC_ORIGIN.replace(/\/+$/, '');
}

export function mcpResource(env: Env): string {
  return `${origin(env)}/mcp`;
}

/**
 * The list's Durable Object for one account — `TaskStore`, whatever class the
 * Worker runs. offhandapp.com's account half asks for `UserStore` through
 * `userStore` (`accounts.ts`).
 */
export function listStore(env: Env, userId: string): DurableObjectStub<TaskStore> {
  return env.USER_STORE.get(env.USER_STORE.idFromName(userId)) as DurableObjectStub<TaskStore>;
}
