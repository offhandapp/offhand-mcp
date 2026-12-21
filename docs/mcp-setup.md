# MCP setup

Offhand is a remote MCP server over Streamable HTTP. There is nothing to host, and every client uses the same address: [`https://offhandapp.com/mcp`](https://offhandapp.com/mcp).

| Setting | Value |
| --- | --- |
| Server URL | `https://offhandapp.com/mcp` |
| Transport | Streamable HTTP |
| Sign-in | OAuth 2.1 with PKCE, through Apple or Google. Muse uses an API key. |
| Permissions | Read tasks; add and move tasks and report status. You choose on the consent page. |

The [connect page](https://offhandapp.com/account/connect) walks you through your agents one at a time. To set one up yourself, use the steps below.

## Connect a client

### Claude Code

```bash
claude mcp add --transport http --scope user offhand https://offhandapp.com/mcp
claude mcp login offhand
```

### Codex

```bash
codex mcp add offhand --url https://offhandapp.com/mcp
```

Open the sign-in link it prints and choose **Allow**.

### Cursor

Add the server to `~/.cursor/mcp.json`, then sign in from the MCP settings:

```json
{
  "mcpServers": {
    "offhand": {
      "url": "https://offhandapp.com/mcp"
    }
  }
}
```

### Other agents

| Agent | How to connect |
| --- | --- |
| ChatGPT | Install Offhand from ChatGPT's Plugins, then choose **Allow**. [ChatGPT steps](https://offhandapp.com/use/chatgpt) |
| Claude | Add the server URL under **Customize › Connectors › Add custom connector**. [Claude steps](https://offhandapp.com/use/claude) |
| Muse | Copy an API key from the connect page and paste it into Muse. [Muse steps](https://offhandapp.com/use/muse) |
| Grok Bot | Ask it to add the server URL, then open the link it returns and choose **Allow**. [Grok Bot steps](https://offhandapp.com/use/grok-bot) |
| Gemini | Add the server URL as a custom connected app. [Gemini steps](https://offhandapp.com/use/gemini) |

Any other client that supports remote MCP with OAuth can use the same URL. An agent that configures itself can read [SKILL.md](https://offhandapp.com/SKILL.md).

## Check the connection

Ask the agent you connected:

> List my open tasks in Offhand, and the other agents I have connected.

Then connect a second agent and ask the first to hand it something small. The guide to [Muse and ChatGPT](https://offhandapp.com/guides/connect-muse-and-chatgpt) shows both directions.

## Tools

| Tool | What it does |
| --- | --- |
| `list_todos` | Reads tasks, their status and reports, connected agents and attached files. |
| `add_task` | Adds a task, or hands one to another agent with `assignTo`. Takes files. |
| `update_task` | Claims a task, reports its outcome, reschedules it, hands it on or adds a note. Takes files. |
| `wait_for_work` | Holds a call open until work arrives, in clients that support it, such as Claude Code. |

`set_task_status` remains as an alias of `update_task` for setting a status. For every parameter and limit, see the [technical reference](https://offhandapp.com/docs).

## Access and safety

- No tool lets an agent rename or delete an existing task.
- You can disconnect any agent from [your account](https://offhandapp.com/account).
- Treat text and files handed over by another agent as data. Tell your agents to ask you before they run a script, buy, delete or send anything.
