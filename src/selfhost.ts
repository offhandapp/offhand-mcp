// A self-hosted Offhand: one person's to-do list, shared by their agents, on
// their own Cloudflare account or on their own computer under `wrangler dev`.
//
// **The same list half offhandapp.com runs** — `TaskStore`, `/mcp` and its
// tools, hand-offs, webhooks, MCP Events and files — with none of the
// account half. Where offhandapp.com signs a person in with Apple or Google,
// this has one owner and a password (`OWNER_PASSWORD`, a secret); where it
// has the apps' sync, Pro and transcription, this has nothing. The boundary
// is checked in the Offhand repository this is published from
// (`scripts/selfhost-check.mjs`): nothing this file reaches may import the
// account half.
//
// The owner's pages are three: sign in, let an agent connect (the OAuth
// consent the agent's own app opens), and the list of connected agents —
// where each is renamed, given the webhook it is woken at, or disconnected.

import {
  AuthorizationError,
  CimdFetchError,
  OAuthProvider,
  type AuthRequest,
  type ClientInfo,
  type OAuthProviderOptions,
} from '@cloudflare/workers-oauth-provider';
import { agentLabel, connectedAgents, disconnectAgent, noteGrant, renameAgent, type ConnectedAgent } from './agents';
import { listStore, mcpResource, origin, SCOPE_READ, SCOPE_REPORT, SCOPES, type Env, type GrantProps } from './config';
import { handleFiles } from './files';
import {
  apiError,
  base64url,
  cookieName,
  cookies,
  escapeHTML as e,
  html,
  localPath,
  redirect,
  setCookie,
  timingSafeEqual,
} from './http';
import { limitAnonymous, rateLimited } from './limits';
import { mcpApiHandler } from './mcp';
import { receiverKind, routineFireURL, type ReceiverRow } from './wakes';

export { TaskStore } from './taskstore';

/** The one account a self-hosted server holds: every agent's grant and the list are its. */
const OWNER = 'owner';

/** How long signing in holds: a month, as offhandapp.com's web session does. */
const SESSION_SECONDS = 30 * 24 * 60 * 60;

// MARK: - The owner's session

/**
 * A session is its expiry and an HMAC of it under the password, so changing
 * the password signs every browser out and nothing is kept server-side.
 */
async function sessionMAC(password: string, expires: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`offhand-owner:${expires}`));
  return base64url(new Uint8Array(mac));
}

function secure(env: Env): boolean {
  return origin(env).startsWith('https:');
}

function sessionCookie(env: Env): string {
  return cookieName('offhand_owner', secure(env));
}

async function signedIn(request: Request, env: Env): Promise<boolean> {
  if (!env.OWNER_PASSWORD) return false;
  const value = cookies(request).get(sessionCookie(env)) ?? '';
  const [expires, mac] = value.split('.');
  const until = Number(expires);
  if (!mac || !Number.isFinite(until) || until < Date.now() / 1000) return false;
  return timingSafeEqual(mac, await sessionMAC(env.OWNER_PASSWORD, until));
}

/**
 * A form posted from this origin's own page. Every POST here asks it —
 * signing out too, which needs no session and so is not covered by
 * `SameSite=Lax`: another site's form could otherwise sign the owner out.
 * A browser sends `Origin` with every form POST, so one without it is
 * refused rather than trusted.
 */
function sameOrigin(request: Request, env: Env): boolean {
  return request.headers.get('Origin') === new URL(origin(env)).origin;
}

/** The dev vars example's placeholder, which a server must not keep. */
const EXAMPLE_PASSWORD = 'change-me-to-a-long-password';
/** The shortest password a server signs anybody in with. */
const PASSWORD_MIN = 16;

/**
 * Why nobody can sign in, or undefined: no password, the example's, or one
 * too short to stand a guess a second from every address that reaches it.
 */
function passwordRefusal(env: Env): string | undefined {
  const password = env.OWNER_PASSWORD;
  if (!password) return 'Set OWNER_PASSWORD on this server first.';
  if (password === EXAMPLE_PASSWORD) return 'OWNER_PASSWORD is still the example. Set your own.';
  if (password.length < PASSWORD_MIN) return `OWNER_PASSWORD is shorter than ${PASSWORD_MIN} characters. Set a longer one.`;
  return undefined;
}

// MARK: - Pages

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${e(title)}</title><style>
:root{color-scheme:light dark;--bg:#fbfaf7;--fg:#1d1c1a;--muted:#6b6862;--line:#e3e0d9;--accent:#2f5d50}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--fg:#ecebe7;--muted:#9c9a94;--line:#2f2e2b;--accent:#8cc7b3}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 -apple-system,system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:40px 16px}
h1{font-size:24px;margin:0 0 8px}h2{font-size:17px;margin:32px 0 8px}
p,li{color:var(--muted)}code{font-size:14px;overflow-wrap:anywhere}
.card{border:1px solid var(--line);border-radius:12px;padding:16px;margin:12px 0}
label{display:block;margin:8px 0}input[type=text],input[type=password],input[type=url]{width:100%;box-sizing:border-box;padding:8px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit;font:inherit}
button{font:inherit;padding:8px 14px;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--bg)}
.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}.warn{color:#b0492f}
</style></head><body><main>${body}</main></body></html>`;
}

function message(title: string, text: string, status = 400): Response {
  return html(page(title, `<h1>${e(title)}</h1><p>${e(text)}</p>`), status);
}

function loginPage(next: string, refusal?: string): string {
  return page(
    'Sign in',
    `<h1>Sign in to Offhand</h1>
<p>This server holds one list. Sign in with the password it was set up with.</p>
${refusal ? `<p class="warn">${e(refusal)}</p>` : ''}
<form method="post" action="/login"><input type="hidden" name="next" value="${e(next)}">
<label>Password <input type="password" name="password" autocomplete="current-password" autofocus required></label>
<div class="row"><button class="primary">Sign in</button></div></form>`,
  );
}

const SCOPE_WORDS: Record<string, { title: string; detail: string }> = {
  [SCOPE_READ]: { title: 'Read your tasks', detail: 'Titles, details, schedules, status, and what agents said about them.' },
  [SCOPE_REPORT]: {
    title: 'Add tasks and report on them',
    detail: 'Add a task, say where a task stands, and hand work to your other agents. It cannot rename, reschedule or delete a task.',
  },
};

function consentPage(client: ClientInfo, request: AuthRequest, handle: string): string {
  const name = client.clientName ?? client.clientId;
  const target = new URL(request.redirectUri);
  const named = request.scope.filter((scope) => SCOPE_WORDS[scope]);
  const rows = (named.length > 0 ? named : [SCOPE_READ, SCOPE_REPORT])
    .map(
      (scope) =>
        `<label><input type="checkbox" name="scope" value="${e(scope)}" checked> <b>${e(SCOPE_WORDS[scope]!.title)}</b><br><span>${e(
          SCOPE_WORDS[scope]!.detail,
        )}</span></label>`,
    )
    .join('');
  return page(
    `Connect ${name}`,
    `<h1>Let ${e(name)} use your Offhand list?</h1>
<p>Access goes to <b>${e(target.protocol === 'https:' || target.protocol === 'http:' ? target.hostname : target.protocol)}</b>. Continue only if you just started connecting from that agent.</p>
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${e(handle)}">
<div class="card">${rows}</div>
<div class="row"><button class="primary" name="decision" value="approve">Allow</button><button name="decision" value="deny">Don’t allow</button></div></form>`,
  );
}

function agentsPage(env: Env, agents: ConnectedAgent[], receivers: ReceiverRow[], refusal?: string): string {
  const address = mcpResource(env);
  const list =
    agents.length === 0
      ? '<p>No agent is connected yet. Add the address above to an agent as an MCP server, and sign in here when it asks.</p>'
      : agents
          .map((agent) => {
            const woken = receivers.find((row) => row.agent === agent.goesBy);
            const wake = woken
              ? `Woken at <code>${e(woken.host)}</code>${woken.lastWake ? ` — last ${woken.lastWake.ok ? 'answered' : 'failed'} ${e(woken.lastWake.at)}` : ''}.`
              : 'Not woken: it finds work when it checks.';
            return `<div class="card"><b>${e(agentLabel(agent))}</b> <code>${e(agent.goesBy)}</code>
<p>${e(agent.scopes.includes(SCOPE_REPORT) ? 'Reads and writes.' : 'Reads only.')} ${wake}</p>
<form method="post" action="/agents/webhook"><input type="hidden" name="grant" value="${e(agent.id)}">
<label>Webhook URL <input type="url" name="url" placeholder="https://…"></label>
<label>Key <input type="password" name="key" autocomplete="off"></label>
<div class="row"><button>Save webhook</button>${woken ? '<button name="action" value="remove">Remove webhook</button>' : ''}</div></form>
<form method="post" action="/agents/rename" class="row"><input type="hidden" name="grant" value="${e(agent.id)}">
<input type="text" name="name" value="${e(agent.goesBy)}" aria-label="Name it goes by"><button>Rename</button></form>
<form method="post" action="/agents/disconnect" class="row"><input type="hidden" name="grant" value="${e(agent.id)}"><button>Disconnect</button></form></div>`;
          })
          .join('');
  return page(
    'Offhand',
    `<h1>Offhand</h1>
<p>Your agents share one list here. Connect each one to this address:</p>
<div class="card"><code>${e(address)}</code></div>
${refusal ? `<p class="warn">${e(refusal)}</p>` : ''}
<h2>Connected agents</h2>${list}
<form method="post" action="/logout" class="row"><button>Sign out</button></form>`,
  );
}

// MARK: - Routes

async function agentsView(env: Env, refusal?: string): Promise<Response> {
  const [agents, receivers] = await Promise.all([connectedAgents(env, OWNER), listStore(env, OWNER).listReceivers()]);
  return html(agentsPage(env, agents, receivers, refusal), refusal ? 400 : 200);
}

async function login(request: Request, env: Env): Promise<Response> {
  const form = await request.formData();
  const next = localPath(String(form.get('next') ?? '')) ?? '/';
  const refusal = passwordRefusal(env);
  if (refusal || !env.OWNER_PASSWORD) return message('Nobody can sign in yet', refusal ?? '', 503);
  // **Guesses are counted by address, and without one too.** `limitAnonymous`
  // lets a request with no `cf-connecting-ip` through, which is every request
  // under `wrangler dev`: there they share one count, so a program on the
  // same computer guesses no faster than anybody else. Not one count for
  // all addresses: on the internet that would let a stranger lock the owner
  // out by guessing wrong on purpose.
  const ip = request.headers.get('cf-connecting-ip') ?? 'local';
  if (env.LIMIT_ANON && !(await env.LIMIT_ANON.limit({ key: `signin:${ip}` })).success) return rateLimited();
  if (!timingSafeEqual(String(form.get('password') ?? ''), env.OWNER_PASSWORD)) {
    return html(loginPage(next, 'That is not the password.'), 401);
  }
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const cookie = setCookie(sessionCookie(env), `${expires}.${await sessionMAC(env.OWNER_PASSWORD, expires)}`, {
    maxAge: SESSION_SECONDS,
    secure: secure(env),
  });
  return redirect(next, 303, [['Set-Cookie', cookie]]);
}

function authorizationFailure(error: unknown): Response {
  if (error instanceof AuthorizationError && error.redirectUri) {
    const back = new URL(error.redirectUri);
    back.searchParams.set('error', error.code);
    back.searchParams.set('error_description', error.description);
    if (error.state) back.searchParams.set('state', error.state);
    if (error.issuer) back.searchParams.set('iss', error.issuer);
    return redirect(back.href);
  }
  if (error instanceof AuthorizationError) return message('This connection could not start', error.description);
  if (error instanceof CimdFetchError) {
    return message('This agent could not be verified', 'Its description could not be fetched from where it says it lives.');
  }
  throw error;
}

async function authorize(request: Request, env: Env, url: URL): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  if (request.method === 'GET') {
    // The client, its exact redirect URI, PKCE and the resource are checked
    // before anybody is asked to sign in.
    const oauthRequest = await oauth.parseAuthRequest(request);
    if (!(await signedIn(request, env))) return html(loginPage(`${url.pathname}${url.search}`));
    const client = await oauth.lookupClient(oauthRequest.clientId);
    if (!client) return message('Unknown agent', 'This agent is not registered here.');
    // Always the page, never a remembered yes: a GET rides on Lax cookies,
    // so any site can send a signed-in owner here.
    const consent = await oauth.beginConsent(oauthRequest);
    return html(consentPage(client, oauthRequest, consent.handle), 200, consent.headers);
  }
  if (!(await signedIn(request, env)) || !sameOrigin(request, env)) {
    return message('You were signed out', 'Start connecting the agent again from the agent itself.');
  }
  const form = await request.formData();
  const handle = String(form.get('handle') ?? '');
  const ticked = form.getAll('scope').map(String).filter((scope) => (SCOPES as readonly string[]).includes(scope));
  if (form.get('decision') !== 'approve' || ticked.length === 0) {
    const denied = await oauth.denyConsent(request, handle);
    return redirect(denied.redirectTo, 302, denied.headers);
  }
  const approved = await oauth.approveConsent(request, handle, { scope: ticked });
  const client = await oauth.lookupClient(approved.request.clientId);
  // The name it goes by, unique among the agents already connected.
  const active = (await connectedAgents(env, OWNER)).map((agent) => ({ clientID: agent.clientId, name: agent.goesBy }));
  const goesBy = await listStore(env, OWNER).nameForAgent(approved.request.clientId, client?.clientName ?? 'agent', active);
  const props: GrantProps = { userId: OWNER, clientName: goesBy };
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: OWNER,
    metadata: { clientName: client?.clientName ?? 'agent' },
    scope: approved.request.scope,
    props,
  });
  // Listed at once on the agents page, not once the provider's list catches up.
  await noteGrant(env, OWNER, approved.request.clientId, redirectTo);
  return redirect(redirectTo, 302, approved.headers);
}

/** The agents page's three forms: the webhook an agent is woken at, its name, and disconnecting it. */
async function agentForm(request: Request, env: Env, action: string): Promise<Response> {
  const form = await request.formData();
  const agent = (await connectedAgents(env, OWNER)).find((one) => one.id === String(form.get('grant') ?? ''));
  if (!agent) return agentsView(env, 'That agent is not connected.');
  const store = listStore(env, OWNER);
  if (action === 'disconnect') {
    await disconnectAgent(env, OWNER, agent.id);
    return redirect('/', 303);
  }
  if (action === 'rename') {
    const renamed = await renameAgent(env, OWNER, agent.id, String(form.get('name') ?? ''));
    return renamed.refusal ? agentsView(env, renamed.refusal) : redirect('/', 303);
  }
  if (form.get('action') === 'remove') {
    await store.deleteReceiver(agent.goesBy);
    return redirect('/', 303);
  }
  const url = routineFireURL(String(form.get('url') ?? ''));
  const key = String(form.get('key') ?? '').trim();
  if (!url || !key) return agentsView(env, `To save ${agentLabel(agent)}’s webhook, paste both its URL and its key.`);
  const kept = await store.setReceiver(agent.goesBy, { kind: receiverKind(url), url, token: key });
  return kept.refusal ? agentsView(env, `The webhook for ${agentLabel(agent)} was not saved: ${kept.refusal}.`) : redirect('/', 303);
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const files = await handleFiles(request, env);
    if (files) return files;
    try {
      if (url.pathname === '/authorize') return await authorize(request, env, url);
    } catch (error) {
      return authorizationFailure(error);
    }
    if ((url.pathname === '/login' || url.pathname === '/logout') && request.method === 'POST' && !sameOrigin(request, env)) {
      return message('That did not go through', 'Reload the page and try again.');
    }
    if (url.pathname === '/login' && request.method === 'POST') return login(request, env);
    if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) return apiError(401, 'unauthorized', 'Connect with OAuth.');
    if (url.pathname === '/logout' && request.method === 'POST') {
      return redirect('/', 303, [['Set-Cookie', setCookie(sessionCookie(env), '', { maxAge: 0, secure: secure(env) })]]);
    }
    if (!(await signedIn(request, env))) {
      return url.pathname === '/' ? html(loginPage('/')) : message('Not here', 'There is nothing at this address.', 404);
    }
    if (url.pathname === '/' && request.method === 'GET') return agentsView(env);
    const action = /^\/agents\/(webhook|rename|disconnect)$/.exec(url.pathname)?.[1];
    if (action && request.method === 'POST') {
      if (!sameOrigin(request, env)) return message('That did not go through', 'Reload the page and try again.');
      return agentForm(request, env, action);
    }
    return message('Not here', 'There is nothing at this address.', 404);
  },
};

function selfHostOptions(env: Env): OAuthProviderOptions<Env> {
  return {
    apiRoute: '/mcp',
    apiHandler: mcpApiHandler,
    defaultHandler,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    clientRegistrationEndpoint: '/oauth/register',
    scopesSupported: [...SCOPES],
    resourceMetadata: {
      resource: mcpResource(env),
      authorization_servers: [origin(env)],
      scopes_supported: [...SCOPES],
      resource_name: 'Offhand',
    },
    clientIdMetadataDocumentEnabled: true,
    refreshTokenIdleTTL: 30 * 24 * 60 * 60,
    // A renamed agent's next token carries its new name, as offhandapp.com's does.
    tokenExchangeCallback: async ({ grantType, clientId, userId, props }) => {
      if (grantType !== 'refresh_token') return;
      const held = props as GrantProps;
      const name = (await listStore(env, userId).agentNames()).get(clientId);
      if (name && name !== held.clientName) return { newProps: { ...held, clientName: name } };
    },
  };
}

const providers = new Map<string, OAuthProvider<Env>>();

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const limited = await limitAnonymous(request, env);
    if (limited) return limited;
    const key = origin(env);
    let provider = providers.get(key);
    if (!provider) {
      provider = new OAuthProvider<Env>(selfHostOptions(env));
      providers.set(key, provider);
    }
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
