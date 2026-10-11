// The agents connected to an account — every OAuth grant the person approved
// on the consent page — as the apps' Offhand Cloud page lists them, and the
// way to cut one off from there (`GET /api/me/agents`,
// `DELETE /api/me/agents/<id>`). The web account page lists the same grants
// with a Disconnect of its own (`web.ts`); the apps had to send a person to
// it, and a browser has no session of the app's, so it asked them to sign in
// a second time to see who could read their list.
//
// Decision 7 holds: this answers the person's own session with the names of
// clients they approved, never anybody's content.
import type { Grant, GrantSummary } from '@cloudflare/workers-oauth-provider';
import { listStore, type Env } from './config';
import { agentName } from './model';
import type { RecentGrant } from './taskstore';
import type { ReceiverRow } from './wakes';

export interface ConnectedAgent {
  /** The grant's id — what a disconnect names. Not a credential: revoking
   *  takes the person's session too, and an id of somebody else's grant
   *  revokes nothing. */
  id: string;
  /** The name the client registered with, as the consent page showed it. */
  name: string;
  /** The name it goes by: its "me", and what another agent's assignTo says (`UserStore.nameForAgent`). */
  goesBy: string;
  /** The OAuth client — what its name is kept against. */
  clientId: string;
  scopes: string[];
  connectedAt: string;
}

/**
 * The word a person reads for an agent: the app's one table
 * (`AgentLabel.label` in `VoiceMemo/AgentLog.swift` — keep the two in step),
 * so the web says what the phone and the Mac say. One exception, until the
 * apps' next release: `claude-code` is *Claude Code* here and *Claude* there
 * — the web shows the Claude app beside it (the human, 2026-10-07), and no app
 * ships before the launch to change its word with it. A name the table
 * does not know is the client's own while the agent still goes by it, and
 * otherwise the name it goes by — one the person chose, or one made unique.
 */
const LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  cursor: 'Cursor',
  devin: 'Devin',
  hermes: 'Hermes',
  gemini: 'Gemini CLI',
  aider: 'Aider',
  goose: 'Goose',
  muse: 'Muse',
  chatgpt: 'ChatGPT',
  'grok-bot': 'Grok Bot',
  instinct: 'Instinct',
};

export function agentLabel(agent: { name: string; goesBy: string }): string {
  return LABELS[agent.goesBy] ?? (agent.goesBy === agentName(agent.name) ? agent.name : agent.goesBy);
}

/** The agent a name asks for: the name it goes by, or the person's word for it ("Antigravity" is `agy`). */
export function findAgent(connected: ConnectedAgent[], asked: string): ConnectedAgent | undefined {
  const key = agentName(asked);
  return connected.find((agent) => agent.goesBy === key) ?? connected.find((agent) => agentName(agentLabel(agent)) === key);
}

/**
 * The agents another agent may hand a task to: the account's grants, the
 * agents connected by email (`mail.ts`), which have none, and in a
 * directory reviewer's account the sample's agents beside them (`review.ts`),
 * so a reviewer with one agent connected sees a hand-off work.
 */
export async function agentsWithSample(env: Env, userId: string): Promise<ConnectedAgent[]> {
  const [granted, sample, receivers] = await Promise.all([
    connectedAgents(env, userId),
    listStore(env, userId).sampleAgents().catch(() => []),
    listStore(env, userId).listReceivers().catch(() => []),
  ]);
  const agents = [...granted, ...emailAgents(receivers)];
  if (sample.length === 0) return agents;
  const taken = new Set(agents.map((agent) => agent.goesBy));
  const extra = sample.filter((one) => !taken.has(one.goesBy)).map((one) => ({
    id: '',
    name: one.name,
    goesBy: one.goesBy,
    clientId: `sample:${one.goesBy}`,
    scopes: [],
    connectedAt: '',
  }));
  return [...agents, ...extra];
}

/** The agents connected by email, as connected agents: no grant, and a client that is only their name. */
export function emailAgents(receivers: ReceiverRow[]): ConnectedAgent[] {
  return receivers
    .filter((row) => row.kind === 'email')
    .map((row) => ({ id: '', name: row.agent, goesBy: row.agent, clientId: `email:${row.agent}`, scopes: [], connectedAt: row.createdAt }));
}

/**
 * Every grant this person has made: the provider's list, paged until it runs
 * out, and the grants made in the last few minutes that it does not show yet.
 *
 * **The list lags; a read does not.** `listUserGrants` is a Workers KV list,
 * eventually consistent. On 2026-10-10 the developer copy listed the grant
 * claude.ai's connector had just been given about two minutes late, and the
 * connect step (`connect.ts`), asking every two seconds, said "Waiting…" all
 * that time, while a read of the grant's own key was fresh. So the consent
 * page keeps each new grant's id in the person's `TaskStore` (`noteGrant`),
 * and the ones the list misses are read here by key. A grant gone from KV —
 * disconnected, replaced by its client's next one, or lapsed with its code
 * unused — reads as nothing and is left out; a disconnect forgets the id too
 * (`disconnectAgent`), so no read can bring a revoked grant back.
 */
export async function connectedGrants(env: Env, userId: string): Promise<GrantSummary[]> {
  const [grants, recent] = await Promise.all([listedGrants(env, userId), listStore(env, userId).recentGrants()]);
  const listed = new Set(grants.map((grant) => grant.id));
  const read = await Promise.all(recent.filter((one) => !listed.has(one.grantID)).map((one) => grantByID(env, userId, one)));
  return [...grants, ...read.filter((grant) => grant !== undefined)];
}

async function listedGrants(env: Env, userId: string): Promise<GrantSummary[]> {
  const grants: GrantSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_PROVIDER.listUserGrants(userId, cursor ? { cursor } : undefined);
    grants.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return grants;
}

/**
 * One grant, read where the provider keeps it — `grant:<user>:<id>` in
 * `OAUTH_KV`, the key `listUserGrants` lists and then reads in 1.1.0 — as
 * the summary the list gives, so nothing secret of it leaves here.
 */
async function grantByID(env: Env, userId: string, recent: RecentGrant): Promise<GrantSummary | undefined> {
  const grant = await env.OAUTH_KV.get<Grant>(`grant:${userId}:${recent.grantID}`, 'json');
  if (!grant || grant.id !== recent.grantID || grant.userId !== userId || grant.clientId !== recent.clientID) return undefined;
  const { id, clientId, scope, metadata, createdAt, expiresAt, redirectUri, resource } = grant;
  return { id, clientId, userId, scope, metadata, createdAt, expiresAt, redirectUri, resource };
}

/**
 * Keep the grant the consent page just made by its id (`connectedGrants`).
 * The provider answers only the address it sends the agent back to, and in
 * 1.1.0 the code there — the access token, in the implicit flow — is
 * `<user>:<grant>:<secret>`; only the grant's id is kept. An address that
 * says nothing keeps nothing, and the list shows the grant, late.
 */
export async function noteGrant(env: Env, userId: string, clientId: string, redirectTo: string): Promise<void> {
  const url = new URL(redirectTo);
  const code = url.searchParams.get('code') ?? new URLSearchParams(url.hash.slice(1)).get('access_token');
  if (!code?.startsWith(`${userId}:`)) return;
  const grantId = code.slice(userId.length + 1).split(':')[0];
  if (grantId) await listStore(env, userId).noteGrant(grantId, clientId);
}

export async function connectedAgents(env: Env, userId: string): Promise<ConnectedAgent[]> {
  const agents: ConnectedAgent[] = [];
  for (const grant of await connectedGrants(env, userId)) {
    // The name a person recognises is the one the client registered with,
    // which the grant's metadata holds; a grant without it is looked up,
    // and an unfindable client is named by its id rather than dropped.
    const name =
      (grant.metadata as { clientName?: string } | undefined)?.clientName ??
      (await env.OAUTH_PROVIDER.lookupClient(grant.clientId).catch(() => null))?.clientName ??
      grant.clientId;
    agents.push({
      id: grant.id,
      name,
      goesBy: '',
      clientId: grant.clientId,
      scopes: grant.scope,
      connectedAt: new Date(grant.createdAt * 1000).toISOString(),
    });
  }
  // One read of the names, then each agent's own: kept, or made unique now.
  const kept = await listStore(env, userId).agentNames();
  const active = agents.map((agent) => ({ clientID: agent.clientId, name: agent.name }));
  for (const agent of agents) {
    agent.goesBy = kept.get(agent.clientId) ?? (await listStore(env, userId).nameForAgent(agent.clientId, agent.name, active));
  }
  return agents;
}

/** The person's own name for one of their agents, by its grant's id; the agent's next tool call is under it (`UserStore.nameOf`). */
export async function renameAgent(env: Env, userId: string, grantId: string, name: string): Promise<{ name?: string; refusal?: string }> {
  const agents = await connectedAgents(env, userId);
  const agent = agents.find((one) => one.id === grantId);
  if (!agent) return { refusal: 'That agent is not connected.' };
  const store = listStore(env, userId);
  const renamed = await store.renameAgent(
    agent.clientId,
    name,
    agents.map((one) => ({ clientID: one.clientId, name: one.goesBy })),
  );
  // Its webhook goes with it (`UserStore.moveReceiver`).
  if (renamed.name) await store.moveReceiver(agent.goesBy, renamed.name);
  return renamed;
}

/**
 * Cut one agent off: its grant and every token minted from it. `revokeGrant`
 * takes the person too, so a grant id belonging to someone else revokes
 * nothing — the web page's Disconnect relies on the same. Its MCP Events
 * subscriptions go too (`events.ts`), so a revoked agent is told nothing more,
 * and so do its webhook (`wakes.ts`) and the tools its app last read (`tools.ts`).
 */
export async function disconnectAgent(env: Env, userId: string, grantId: string): Promise<void> {
  const agent = (await connectedAgents(env, userId)).find((one) => one.id === grantId);
  await env.OAUTH_PROVIDER.revokeGrant(grantId, userId);
  const store = listStore(env, userId);
  // And its id, if it was made minutes ago, so it is not read back (`connectedGrants`).
  await store.forgetGrant(grantId);
  await store.dropEventSubscriptions(grantId);
  // And its webhook, so a later agent given the same name is not woken at this one's platform.
  if (agent) await store.deleteReceiver(agent.goesBy);
  // And the tools its app last read (`tools.ts`): a reconnect reads them again.
  if (agent) await store.dropTools(agent.clientId);
  // And its name's hold, so the next agent connected by that name has it (`UserStore.namesTaken`).
  if (agent) await store.releaseName(agent.clientId);
}
