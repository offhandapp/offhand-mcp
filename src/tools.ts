// What an agent's app holds of Offhand's tools, against what this server
// serves now. A client reads the tools with `tools/list` and keeps them:
// Claude reads them again every session, Grok Bot at most runs, and ChatGPT
// keeps the copy it read when it connected until the person opens Offhand on
// its Plugins page and chooses Refresh (`Cloud/AGENT-TASKS.md`, "When
// Offhand's tools change"). A server deploy cannot reach those copies — this
// server keeps no stream to push `notifications/tools/list_changed` on — so
// the store keeps the shape each agent's app last listed, and an answer to an
// app that holds an older one says what it lacks and how the person refreshes
// it. `Documentation/TRADEOFFS.md`, "An agent's app that keeps old tools is
// told so in its answers".

/** A tool as `tools/list` answers it: only what a call depends on is read. */
export interface ListedTool {
  name: string;
  inputSchema?: { properties?: Record<string, { type?: unknown; enum?: unknown }>; required?: string[] };
}

/**
 * The tools' shape: each tool's arguments, each argument's kind — its JSON
 * type, or `enum:` and its values — with `required ` before it where the
 * call cannot leave it out. Descriptions are not part of it: an app holding
 * last week's words calls the same tools the same way.
 */
export type ToolShape = Record<string, Record<string, string>>;

export function shapeOf(tools: ListedTool[]): ToolShape {
  const shape: ToolShape = {};
  for (const tool of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
    const required = new Set(tool.inputSchema?.required ?? []);
    const args: Record<string, string> = {};
    for (const [name, schema] of Object.entries(tool.inputSchema?.properties ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      const kind = Array.isArray(schema.enum) ? `enum:${schema.enum.map(String).sort().join('|')}` : String(schema.type ?? 'any');
      args[name] = `${required.has(name) ? 'required ' : ''}${kind}`;
    }
    shape[tool.name] = args;
  }
  return shape;
}

/** The shape's name in a short hex string: equal shapes, equal names. */
export async function shapeHash(shape: ToolShape): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(shape)));
  return [...new Uint8Array(digest).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** An enum argument's values, from its kind; none for any other kind. */
function values(kind: string): string[] {
  const bare = kind.replace(/^required /, '');
  return bare.startsWith('enum:') ? bare.slice('enum:'.length).split('|') : [];
}

/** What an app holding `held` lacks of `served`, and what it holds that is gone, in words an agent reads. */
export function shapeChanges(held: ToolShape, served: ToolShape): string[] {
  const changes: string[] = [];
  for (const [tool, args] of Object.entries(served)) {
    const had = held[tool];
    if (!had) {
      changes.push(`the tool ${tool}`);
      continue;
    }
    for (const [arg, kind] of Object.entries(args)) {
      if (!(arg in had)) {
        changes.push(`${tool}'s ${arg}`);
        continue;
      }
      const old = new Set(values(had[arg]!));
      for (const value of values(kind)) if (!old.has(value)) changes.push(`${tool}'s ${arg} "${value}"`);
    }
    for (const arg of Object.keys(had)) if (!(arg in args)) changes.push(`${tool}'s ${arg}, which is gone`);
  }
  for (const tool of Object.keys(held)) if (!served[tool]) changes.push(`${tool}, which is gone`);
  return changes;
}

/**
 * The line an answer carries to an app that holds older tools than these:
 * what is missing, and the person's step. Nothing when the difference is
 * not one a call would notice.
 */
export function refreshNote(held: ToolShape, readAt: string, served: ToolShape): string | undefined {
  const changes = shapeChanges(held, served);
  if (!changes.length) return undefined;
  return (
    `Your app still holds Offhand's tools as it read them on ${readAt.slice(0, 10)}, and they have changed since: ` +
    `${changes.join(', ')}. Tell the person to refresh Offhand in your app so you get them — in ChatGPT, open ` +
    'Offhand on the Plugins page and choose Refresh; in another app, reconnect Offhand or start a new session. ' +
    'Until then, use the tools you have.'
  );
}
