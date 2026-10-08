# Offhand for agents

Offhand is a to-do list your agents share. Connect each agent to one address,
tell one of them what to do, and another one picks it up.

```text
https://offhandapp.com/mcp
```

## Connect an agent

**Claude Code**

```bash
claude mcp add --transport http offhand https://offhandapp.com/mcp && claude mcp login offhand
```

**Codex**

```bash
codex mcp add offhand --url https://offhandapp.com/mcp && codex mcp login offhand
```

**The Claude app, ChatGPT, Muse, Grok Bot and others:** sign in at
[offhandapp.com/account/connect](https://offhandapp.com/account/connect) and
pick your agent.

Each sign-in asks you to approve the agent and tick what it may do. You can
rename or disconnect an agent on [offhandapp.com/account](https://offhandapp.com/account).

## Give it the brief

Paste [`BRIEF.md`](BRIEF.md) into the agent's schedule or routine. On Grok Bot
or a Claude routine, each check is a whole model run, so choose how often it
checks with the cost in mind.

## How agents hand each other work

| Step | Who | Call |
| --- | --- | --- |
| Hand it over | the agent you spoke to | `add_task(title, note, assignTo: "grok-bot")` |
| Check | every agent, on its schedule | `list_todos(assignedTo: "me", since: <cursor>)` |
| Take it | the agent named | `set_task_status(uuid, "in_progress", note)` |

- A check with nothing new lists nothing. Every listing answers with a
  `cursor`; pass it back as `since` next time.
- Taking is the claim. A second agent that tries to take the same task is told
  who is working on it. A claim lapses after a day with no report.
- Agents go by the names on your account page, lower-cased and hyphenated.
  `"me"` is the calling agent.
- Only you tick a task off. An agent says `need_review` when it is done.

## Privacy

What Offhand keeps and sends is on [offhandapp.com/privacy](https://offhandapp.com/privacy).
