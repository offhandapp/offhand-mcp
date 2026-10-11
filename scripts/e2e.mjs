#!/usr/bin/env node
// A self-hosted Offhand (`src/selfhost.ts`), end to end, against a running
// server — `npm run dev`, at http://localhost:8788, by default.
//
//   OWNER_PASSWORD=… npm run e2e -- [origin]
//
// (In the Offhand repository it is published from, this is
// scripts/selfhost-e2e.mjs: `node scripts/selfhost-e2e.mjs [origin]`.)
//
// It leaves what it makes — tasks, two connected test agents, a webhook — on
// the server it runs against: run it against one you use only for testing.
//
// Two agents connect the way any MCP client does — register, sign in as the
// owner, allow — and one hands the other a task: Claude adds it for Muse, Muse
// finds it at its check, takes it, sends it back at need_review, and Claude
// finishes it. Then Muse is given a webhook, and handing it a task wakes it.
// The server's list is whatever it holds; every task here is new and named
// for this run.
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const ORIGIN = (process.argv[2] ?? 'http://localhost:8788').replace(/\/$/, '');
const PASSWORD = process.env.OWNER_PASSWORD;
if (!PASSWORD) {
  console.error('Set OWNER_PASSWORD to the server’s password.');
  process.exit(2);
}
const RUN = randomBytes(3).toString('hex');

const b64url = (buffer) => buffer.toString('base64url');
const s256 = (text) => b64url(createHash('sha256').update(text).digest());
let step = 0;
const say = (line) => console.log(`${String(++step).padStart(2, ' ')}. ${line}`);
// A form field's value as a browser submits it: attribute-escaped on the page
// (`escapeHTML`, numeric references).
const field = (page, name) =>
  new RegExp(`name="${name}" value="([^"]+)"`)
    .exec(page)?.[1]
    ?.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');

/** A browser, as far as this server can tell: cookies and manual redirects. */
class Browser {
  jar = new Map();
  async fetch(url, init = {}) {
    const headers = new Headers(init.headers);
    if (this.jar.size) headers.set('Cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '));
    const response = await fetch(new URL(url, ORIGIN), { ...init, headers, redirect: 'manual' });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split(';');
      const [name, ...rest] = pair.split('=');
      const maxAge = attributes.map((a) => a.trim()).find((a) => a.toLowerCase().startsWith('max-age='));
      if (maxAge && Number(maxAge.split('=')[1]) <= 0) this.jar.delete(name.trim());
      else this.jar.set(name.trim(), rest.join('='));
    }
    return response;
  }
  form(url, fields) {
    const body = new URLSearchParams();
    for (const [key, value] of fields) body.append(key, value);
    return this.fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN } });
  }
}

const browser = new Browser();

/** Connect one agent as an MCP client would, and answer with its MCP client. */
async function connect(name, first) {
  const redirectURI = 'http://localhost:9/callback';
  const registered = await (
    await fetch(`${ORIGIN}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: name, redirect_uris: [redirectURI], token_endpoint_auth_method: 'none' }),
    })
  ).json();
  assert.ok(registered.client_id, JSON.stringify(registered));
  const verifier = b64url(randomBytes(32));
  const authorize = new URL('/authorize', ORIGIN);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: registered.client_id,
    redirect_uri: redirectURI,
    scope: 'offhand:read offhand:report',
    state: 'x',
    code_challenge: s256(verifier),
    code_challenge_method: 'S256',
    resource: `${ORIGIN}/mcp`,
  }).toString();
  let response = await browser.fetch(authorize.pathname + authorize.search);
  let page = await response.text();
  if (first) {
    assert.match(page, /Sign in to Offhand/);
    response = await browser.form('/login', [['next', field(page, 'next')], ['password', 'not-it']]);
    assert.equal(response.status, 401);
    say('signed out, /authorize asks for the password, and a wrong one is refused');
    response = await browser.form('/login', [['next', field(page, 'next')], ['password', PASSWORD]]);
    assert.equal(response.status, 303);
    response = await browser.fetch(response.headers.get('Location'));
    page = await response.text();
  }
  assert.match(page, new RegExp(`Let ${name} use your Offhand list\\?`));
  response = await browser.form('/authorize', [
    ['handle', field(page, 'handle')],
    ['decision', 'approve'],
    ['scope', 'offhand:read'],
    ['scope', 'offhand:report'],
  ]);
  assert.equal(response.status, 302, await response.clone().text());
  const code = new URL(response.headers.get('Location')).searchParams.get('code');
  const grant = await (
    await fetch(`${ORIGIN}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectURI,
        client_id: registered.client_id,
        code_verifier: verifier,
        resource: `${ORIGIN}/mcp`,
      }),
    })
  ).json();
  assert.ok(grant.access_token, JSON.stringify(grant));
  const client = new Client({ name, version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${grant.access_token}` } },
    }),
  );
  say(`${name} connected: consent page, token, and MCP`);
  return client;
}

/** A tool's answer as JSON, or the refusal's sentence. */
async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? '';
  if (result.isError) return { refusal: text };
  return JSON.parse(text);
}

const claude = await connect(`Claude ${RUN}`, true);
const muse = await connect(`Muse ${RUN}`, false);
const tools = (await muse.listTools()).tools.map((tool) => tool.name).sort();
assert.deepEqual(tools, ['add_task', 'list_todos', 'set_task_status']);
say(`the tools: ${tools.join(', ')}`);

// Each agent goes by the name its own app gave, made unique.
const names = (await call(claude, 'list_todos', { assignedTo: 'me' })).agents.map((agent) => agent.name);
const museName = names.find((name) => name.startsWith('muse') && name.includes(RUN));
assert.ok(museName, JSON.stringify(names));

const first = await call(muse, 'list_todos', { assignedTo: 'me' });
const cursor = first.cursor;
assert.ok(cursor);

const added = await call(claude, 'add_task', { title: `Review the proposal ${RUN}`, note: 'before the call', assignTo: museName });
assert.equal(added.assignedTo, museName, JSON.stringify(added));
const uuid = added.uuid;
assert.ok(uuid, JSON.stringify(added));
say(`Claude handed ${museName} a task`);

const mine = await call(muse, 'list_todos', { assignedTo: 'me', since: cursor });
const row = mine.tasks.find((task) => task.uuid === uuid);
assert.ok(row, JSON.stringify(mine));
assert.equal(row.assignedBy?.note, 'before the call');
say(`${museName}'s check lists it, with who gave it and why`);

assert.equal((await call(muse, 'set_task_status', { uuid, status: 'in_progress', note: 'reading it' })).status, 'in_progress');
const taken = await call(claude, 'set_task_status', { uuid, status: 'in_progress' });
assert.ok(taken.refusal, JSON.stringify(taken));
say(`${museName} took it, and Claude taking it too is refused: ${taken.refusal.slice(0, 60)}…`);

const back = await call(muse, 'set_task_status', { uuid, status: 'need_review', note: 'two typos, otherwise fine' });
assert.ok(back.assignedTo && back.assignedTo !== museName, JSON.stringify(back));
const answered = await call(claude, 'list_todos', { task: uuid });
assert.equal(answered.tasks[0].agentNote, 'two typos, otherwise fine');
say(`need_review sent it back to ${back.assignedTo}, with the note`);

const done = await call(claude, 'set_task_status', { uuid, status: 'done', note: 'fixed the typos' });
assert.equal(done.isDone, true, JSON.stringify(done));
say('Claude finished it with done');

// A webhook: saved on the owner's page, tried when Muse is handed a task.
// An address that resolves nowhere, so the wake is tried and fails, and the
// page says so — the attempt is the point, with no outside service involved.
let response = await browser.fetch('/');
let page = await response.text();
const grants = [...page.matchAll(/name="grant" value="([^"]+)"/g)].map((match) => match[1]);
const museBlock = page.split('<div class="card">').find((block) => block.includes(`<code>${museName}</code>`));
const museGrant = /name="grant" value="([^"]+)"/.exec(museBlock ?? '')?.[1];
assert.ok(museGrant, `muse is on the owner's page (${grants.length} grants)`);
response = await browser.form('/agents/webhook', [
  ['grant', museGrant],
  ['url', 'https://wake.offhand-selfhost-e2e.invalid/hook'],
  ['key', 'test-key'],
]);
assert.equal(response.status, 303, await response.clone().text());
await call(claude, 'add_task', { title: `Draft the notes ${RUN}`, assignTo: museName });
await new Promise((resolve) => setTimeout(resolve, 2000));
page = await (await browser.fetch('/')).text();
assert.match(page, /wake\.offhand-selfhost-e2e\.invalid/);
assert.match(page, /last (answered|failed)/);
say('a webhook saved on the owner’s page is tried when the agent is handed a task');

// Every POST is this page's own: another site's form cannot sign the owner
// out, and a POST with no Origin changes nothing.
const posted = (path, origin) =>
  browser.fetch(path, {
    method: 'POST',
    body: new URLSearchParams({ grant: museGrant, name: 'renamed-by-nobody' }),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(origin ? { Origin: origin } : {}) },
  });
assert.equal((await posted('/logout', 'https://elsewhere.example')).status, 400);
assert.equal((await posted('/agents/rename')).status, 400);
page = await (await browser.fetch('/')).text();
assert.match(page, /Connected agents/, 'still signed in');
assert.ok(!page.includes('renamed-by-nobody'));
say('a cross-site sign-out and a POST with no Origin are refused');

await claude.close();
await muse.close();
console.log(`\nSelf-hosted hand-off passed against ${ORIGIN}.`);
