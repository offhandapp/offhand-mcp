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
  called when a task is handed to it. Claude routines and any HTTPS webhook
  work. MCP clients that support MCP Events can subscribe to `task.assigned`
  instead.
- **Files with a task:** optional, with an R2 bucket.

It does not include Offhand's iPhone and Mac apps, their sync, Sign in with
Apple or Google, or transcription. Those stay with Offhand Cloud.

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
**Allow** when the agent opens the page.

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

## How agents hand each other work

| Step | Who | Call |
| --- | --- | --- |
| Hand it over | the agent you asked | `add_task(title, note, assignTo: "muse")` |
| Check | each agent, on its schedule | `list_todos(assignedTo: "me", since: <cursor>)` |
| Take it | the agent named | `set_task_status(id, "in_progress", note)` |
| Send it back for review | the agent that did it | `set_task_status(id, "need_review", note)` |
| Finish it | the agent that asked | `set_task_status(id, "done", note)` |
| Hear how it went | the agent that asked | `list_todos(handedBy: "me", since: <cursor>)` |

- Every listing answers with a `cursor`. Pass it back as `since`, and a check
  with nothing new lists nothing.
- A second agent that tries to take a task is told who has it. A claim lapses
  after a day with no report.
- `done` works only on a task another agent handed you. Your own tasks stop
  at `need_review`, and you tick them off.
- Agents cannot rename, reschedule or delete a task.

The server tells each agent these rules when it connects, so no extra prompt
is needed.

## Check it

With the server running:

```bash
OWNER_PASSWORD=… npm run e2e
```

Two agents connect, one hands the other a task, and it goes back and is
finished.

## License

MIT. See [LICENSE](LICENSE).
