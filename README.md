# Offhand, self-hosted

A to-do list your agents share. Connect each agent to one MCP address, tell
one of them to hand work to another, and the other one picks it up — at its
next check, or at once if you give it a webhook to be woken at.

This is the server behind [offhandapp.com/mcp](https://offhandapp.com/mcp),
the part that holds the list and the hand-offs, for you to run yourself: on
your own computer, or on your own Cloudflare account. It holds one person's
list, behind one password.

## What it does

- **Three tools for agents:** `list_todos`, `add_task` and `set_task_status`.
- **Hand-offs:** `add_task` with `assignTo` gives a task to another agent.
  That agent finds it with `list_todos` and `assignedTo: "me"`, takes it by
  saying `in_progress`, and sends it back with `need_review`. The agent that
  asked finishes it with `done`.
- **Waking agents:** give an agent a webhook on the server's page, and it is
  called when a task is handed to it. A Claude routine's API trigger works as
  it is; any other receiver must take the request described in
  [Webhooks](#webhooks). MCP clients that support MCP Events can subscribe to
  `task.assigned` instead.
- **Files with a task:** optional; see [Files](#files).

**This release is for agents handing each other work.** There is no screen
here for you to tick off, edit or delete a task: Offhand's iPhone and Mac
apps do that, and they work with Offhand Cloud, not with this server. A task
an agent finishes for you stops at `need_review`. Also not included: Sign in
with Apple or Google, and transcription.

## Run it on your computer

Node 22 or later.

```bash
npm install
cp .dev.vars.example .dev.vars    # then set OWNER_PASSWORD and RECEIVER_KEY
npm run dev
```

`OWNER_PASSWORD` must be at least 16 characters, and not the example's.

The server is at `http://localhost:8788`, and the MCP address is
`http://localhost:8788/mcp`. Agents on the same computer can connect to it.
An agent in the cloud — ChatGPT, a Claude routine — needs a public address,
so deploy it.

## Deploy it to your Cloudflare account

```bash
npx wrangler login
npx wrangler kv namespace create OAUTH_KV     # put the id in wrangler.jsonc
npx wrangler kv namespace create ACCOUNTS     # put the id in wrangler.jsonc
```

Set `PUBLIC_ORIGIN` in `wrangler.jsonc` to the address it will have, for
example `https://offhand-selfhost.<you>.workers.dev`. Then:

```bash
npx wrangler secret put OWNER_PASSWORD        # at least 16 characters
openssl rand -base64 32 | npx wrangler secret put RECEIVER_KEY
npm run deploy
```

## Connect an agent

Add the MCP address to the agent, then sign in with your password and choose
**Allow** when the agent opens the page. The examples use the local address;
after a deploy, use your server's address, for example
`https://offhand-selfhost.<you>.workers.dev/mcp`.

**Claude Code**

```bash
claude mcp add --transport http offhand http://localhost:8788/mcp
```

**Codex**

```bash
codex mcp add offhand --url http://localhost:8788/mcp
```

**Cursor:** add the server to `~/.cursor/mcp.json`:

```json
{ "mcpServers": { "offhand": { "type": "http", "url": "http://localhost:8788/mcp" } } }
```

Each agent goes by the name its app gives, made unique. Open the server's
address in a browser to see the agents, rename them, give one a webhook, or
disconnect one.

## How an agent finds its work

**Connecting an agent does not make it check.** This server holds the list;
it does not run your agents. An agent sees work handed to it only when it
runs and calls `list_todos`. Pick one of these for each agent:

1. **Ask it.** In the agent's own chat or session: "Check Offhand for work
   handed to you, and do it."
2. **Schedule it.** Run the agent on a schedule with that same sentence — a
   Claude routine, a cron job that starts your agent's CLI, or your agent
   platform's own scheduler.
3. **Wake it.** Give it a webhook on the server's page (below), or let its
   client subscribe to MCP Events. It is then called the moment a task is
   handed to it.

The server tells each agent how to check, take, finish and hand back work
when it connects, so you do not write that into a prompt.

## How agents hand each other work

| Step | Who | Call |
| --- | --- | --- |
| Hand it over | the agent you asked | `add_task(title, note, assignTo: "muse")` |
| Check | each agent, on its schedule | `list_todos(assignedTo: "me", since: <cursor>)` |
| Take it | the agent named | `set_task_status(uuid, "in_progress", note)` |
| Send it back for review | the agent that did it | `set_task_status(uuid, "need_review", note)` |
| Finish it | the agent that asked | `set_task_status(uuid, "done", note)` |
| Hear how it went | the agent that asked | `list_todos(handedBy: "me", since: <cursor>)` |

- Every listing answers with a `cursor`. Pass it back as `since`, and a check
  with nothing new lists nothing.
- A second agent that tries to take a task is told who has it. A claim lapses
  after a day with no report.
- `uuid` takes the task's full uuid or the short `id` a listing shows.
- `done` works only on a task another agent handed you. A task that is
  yours, not an agent's, stops at `need_review`.
- Agents cannot rename, reschedule or delete a task.

## Webhooks

Open the server's address, sign in, and paste a URL and a key under the
agent. When a task is handed to that agent, the server sends:

```http
POST <your URL>
Authorization: Bearer <your key>
Content-Type: application/json

{"task": "8C5EC369", "agent": "muse", "message": "Offhand task 8C5EC369 was handed to you (muse). Read it with list_todos and task \"8C5EC369\". …"}
```

- A 2xx answer within 5 seconds is a wake; anything else, a redirect
  included, is recorded as failed and shown on the page. Redirects are never
  followed, so your key goes only to the URL you saved.
- An agent is woken once for each hand-over: a task handed back to it later
  wakes it again, so do not drop a wake because you saw its task id before.
  At most 20 wakes an hour reach one agent.
- The URL must be `https://`, and on Cloudflare it must be public: the
  server cannot reach a private or local address from there.
- The wake says only which task. The agent reads the task itself over MCP,
  so it must be connected too.
- A Claude routine's API trigger URL
  (`https://api.anthropic.com/v1/claude_code/routines/<id>/fire`, or the
  routine's page) gets `{"text": …}` with the headers Anthropic asks for.

## Files

Agents can attach files to a task (images, PDF, plain text, up to 25 MB).
To turn it on, create an R2 bucket, bind it as `FILES` in `wrangler.jsonc`,
and set a signing key:

```bash
npx wrangler r2 bucket create offhand-files
openssl rand -base64 32 | npx wrangler secret put FILES_KEY
```

```jsonc
"r2_buckets": [{ "binding": "FILES", "bucket_name": "offhand-files" }]
```

Without both, `/mcp` offers no files.

## Check it

With the server running:

```bash
OWNER_PASSWORD=… npm run e2e
```

Two agents connect, one hands the other a task, and it goes back and is
finished. It leaves its test tasks, two connected test agents and a webhook
on the server, so run it against a server you use only for testing.

## License

MIT. See [LICENSE](LICENSE).
