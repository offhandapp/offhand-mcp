// offhandapp.com/mcp: the Mac's `offhand-mcp`, for agents that live on the
// internet rather than on your Mac.
//
// The same tools under the same names with the same arguments and the same
// answers, page for page — `list_todos`, `list_goals`, `search_notes`,
// `set_task_status`, `add_task` — so a brief written for the local server works here
// unchanged. What differs is where the list is: this server reads the copy the
// person's devices last uploaded, and a report is applied to the real list the
// next time one of them syncs. Both facts are said in the tool descriptions and
// in every answer, because an agent that believes it changed the list directly
// will tell you so.
//
// `propose_instructions` is not here, for the reason the Mac's shipping build
// leaves it out: writing the words a task will tell an agent next is not
// reporting on it. `propose_plan` is (2026-09-29): a plan for a goal the
// person agreed in the conversation, handed to their Mac, which writes it into
// the goal — whole, against the version the agent read, since 2026-09-30 —
// `GoalProposals` on the Mac, `UserStore.proposePlan` here. And a
// goal's board (2026-09-29): `add_finding`, `report_reading` and `hand_off`,
// what the agents on one goal say to each other, kept here and merged into
// every Mac's copy — `GoalBoards` on the Mac, `UserStore.addToBoard` here.
// Nothing on the board waits on the person; they see it on the goal's page.
// And `add_task` (2026-10-02, for the launch): a task the person asked the
// agent for, queued here with its uuid and written into the list by the first
// device to sync — straight in, signed, removed like any task
// (`UserStore.addTask`, `AgentAddition` on the devices). And, 2026-10-07,
// agents handing each other work: `add_task(assignTo:)` adds a task for
// another agent ("do A, give it to Grok"), which finds it with
// `list_todos(assignedTo: "me", since:)` — the cursor makes a check with
// nothing new cost one line — and takes it with `set_task_status(in_progress)`,
// refused when another agent is already working on it; it goes back or on
// with `set_task_status(assignTo:)`, and `list_todos(task:)` follows it to
// its end (`UserStore.handOn`). This server only, for
// now: no device applies an assignee yet, so it waits here, laid over the copy.
// And files with a task (`files.ts`, `Cloud/AGENT-FILES.md`), where this
// Worker keeps them: `files` on `add_task` and `set_task_status` names them
// and answers with upload URLs, and `list_todos` rows carry download URLs.
// Not on the Mac's server, whose list is on the Mac.

import { createMcpHandler, McpServer, ProtocolError, ProtocolErrorCode, requireScopes } from '@modelcontextprotocol/server';
import type { OAuthResourceContext } from '@cloudflare/workers-oauth-provider';
import { z } from 'zod';
import { agentLabel, agentsWithSample, findAgent, type ConnectedAgent } from './agents';
import { listStore, origin, SCOPE_READ, SCOPE_REPORT, type Env, type GrantProps } from './config';
import { EVENT_DEFINITIONS } from './events';
import { checkFiles, filesEnabled, MAX_FILE_BYTES, MAX_FILES_PER_TASK, megabytes } from './files';
import { limitAccount } from './limits';
import { AGENT_MARK_MS, type Caller } from './taskstore';
import { AGENT_REPORTABLE, agentName, PAGE_MOST, shortID } from './model';
import { instructionsFor, unwokenLine } from './prompt';
import { notesFor, type AgentFacts } from './notes';
import { shapeHash, shapeOf, type ListedTool, type ToolShape } from './tools';

function text(value: unknown, isError = false, notes: string[] = []) {
  return {
    content: [
      { type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
      // Each a line of its own after the answer, not a field inside it: the
      // listing is already text (`UserStore.listTodos`).
      ...notes.map((note) => ({ type: 'text' as const, text: note })),
    ],
    ...(isError ? { isError: true } : {}),
  };
}

/** The tools this server serves, as `tools/list` answers every agent: their shape and its hash (`tools.ts`). */
export interface ServedTools {
  shape: ToolShape;
  hash: string;
}

/**
 * The `files` argument, where this Worker keeps files: named here, uploaded
 * outside the conversation (`files.ts`).
 */
function fileArgs(what: string) {
  return z
    .array(
      z.object({
        name: z.string().min(1).max(500).describe('Its file name, with its extension.'),
        type: z.string().max(100).optional().describe('Its media type. Read from the extension when left out.'),
        size: z.number().int().describe('Its length in bytes, exactly: the upload must be that long.'),
      }),
    )
    .max(MAX_FILES_PER_TASK)
    .optional()
    .describe(
      `${what}: images, PDF or plain text (a script is plain text), at most ${MAX_FILES_PER_TASK}, ` +
        `${megabytes(MAX_FILE_BYTES)} each. The answer gives each an uploadUrl.`,
    );
}

/**
 * A write's arguments, with `files` where this Worker keeps them and without
 * where it does not. **An argument the write does not take is refused, and
 * nothing is written** (`Documentation/TRADEOFFS.md`, "One agent hands a task
 * to another, and taking it is saying in_progress"): an object drops what it
 * does not know, and Muse's `add_task` with the listing's word for the agent
 * it was for went in as the person's, handed to nobody, while Muse said both
 * tasks were out (9D56887F, DB7D749E, 2026-10-11). The refusal says where
 * that agent goes, because a worker that reaches Offhand through a CLI reads
 * no tool's words, only answers — which name it "assignedTo".
 */
function withFiles<S extends z.ZodRawShape>(keeps: boolean, what: string, shape: S) {
  const full = { ...shape, files: fileArgs(what) };
  const takes = Object.keys(keeps ? full : shape);
  const list = `${takes.slice(0, -1).join(', ')} and ${takes.at(-1)}`;
  const error = (issue: { code?: string; keys?: string[] }) =>
    issue.code === 'unrecognized_keys'
      ? `there is no ${issue.keys!.map((key) => `"${key}"`).join(' or ')}, so nothing was written. It takes ${list}; ` +
        'the agent a task is handed to goes in assignTo.'
      : undefined;
  return (keeps ? z.strictObject(full, { error }) : z.strictObject(shape, { error })) as unknown as ReturnType<
    typeof z.object<typeof full>
  >;
}

/** What an answer naming files tells the agent to do next, in the same words everywhere. */
const UPLOAD_NOW =
  ' Now upload each file to its uploadUrl from your own shell or code, not through a tool call — ' +
  'curl -T <its path> "<its uploadUrl>" — exactly its bytes, within 15 minutes.';

function missing(scope: string) {
  return text(`This connection was not allowed ${scope}. Reconnect Offhand and allow it.`, true);
}

/** Every listing reads on the same way — `MCPServer.offsetProperty`. */
function offset() {
  return z
    .number()
    .int()
    .optional()
    .describe('Skip this many, to read the next page: the "nextOffset" a page that stopped short gave.');
}

/** One of the account's connected agents, as a listing and a refused assignTo name it to the caller. */
export interface Teammate {
  /** The name it goes by, which assignTo takes. */
  name: string;
  /** The word a person says for it (`agentLabel`). */
  label: string;
}

/**
 * add_task, as every agent reads it: **the same words for every account**
 * (version 5). Hand-over leads it, and it says the call reaches an agent
 * nothing else does: Grok Bot, told *"ask muse to check my marketplace"*,
 * answered that it could not reach Muse, a separate app (the human, 2026-10-07).
 * Versions 1–4 also named the account's other agents here, and that was
 * undone on 2026-10-09: a directory keeps the words it read when it was
 * submitted — Claude's form showed the person's own agents' names to its
 * reviewers — and claude.ai keeps a tool list until the connector is
 * refreshed, so a name added since was missing anyway. The names come in
 * answers instead, read new at every call: a listing without since
 * (`teammatesFor`) — read-only, so finding a name costs no write the person
 * must allow — and a refused assignTo (`assignee`). The refusal alone comes
 * too late for an agent that never calls add_task: told "ask Grok", Claude
 * on claude.ai went to grok.com first (ChatGPT's dot, 2026-10-09).
 */
export const ADD_TASK_DESCRIPTION =
  // Said as facts (`Cloud/DIRECTORIES.md`, "The submission pack"): Claude's
  // directory asks for tool words with no instructions about the model's
  // behaviour or other tools (version 3).
  'Adds a task the person asked for to their list, or hands work to another of their agents: assignTo names the ' +
  'agent by the name it goes by, and the title and details carry the request. It reaches an agent the caller ' +
  'has no other way to message; that agent finds it with list_todos assignedTo "me". The task goes in as the ' +
  'person\'s, at the end of its day, with no status; the adding agent\'s name and note are on its Activity, and ' +
  'the person removes it like any task. A time needs a day or a repeat. assignTo "me" takes it on the caller.';

/** An agent as a refusal names it: the name assignTo takes, and the person's word where it differs. */
function teammateName(one: Teammate): string {
  return one.label.toLowerCase() === one.name ? one.name : `${one.name} (${one.label})`;
}

/**
 * The agent assignTo names, by the name it goes by — or why nothing is
 * written. **A name no connected agent goes by is refused**, with the names
 * that are (`Documentation/TRADEOFFS.md`, "One agent hands a task to
 * another, and taking it is saying in_progress"): a typo was kept as an
 * assignee nobody is, and the task waited for good. The names come with the
 * refusal, read new each time, as a listing without since names them
 * (`teammatesFor`): no tool's words do, since every account reads the same
 * words (`ADD_TASK_DESCRIPTION`). The
 * person's word for an agent finds it too ("Antigravity" is `agy`). "me", and
 * a server built without the account's agents, pass the name through; so
 * does a failed read of them, which costs the hand-over nothing.
 */
export async function assignee(
  named: string | undefined,
  agents: (() => Promise<ConnectedAgent[]>) | undefined,
  clientID: string | undefined,
): Promise<{ to?: string; refusal?: string }> {
  const asked = named?.trim() ?? '';
  if (!asked || asked.toLowerCase() === 'me' || !agents) return { to: named };
  const connected = await agents().catch(() => undefined);
  if (!connected) return { to: named };
  const found = findAgent(connected, asked);
  if (found) return { to: found.goesBy };
  const others = connected
    .filter((agent) => agent.clientId !== clientID)
    .map((agent) => teammateName({ name: agent.goesBy, label: agentLabel(agent) }));
  return {
    refusal:
      `No agent of theirs on Offhand goes by "${asked}", so nothing was written. ` +
      (others.length
        ? `Their other agents: ${others.join(', ')}. Name one of them, or ask the human who they meant.`
        : 'They have no other agent on Offhand to hand it to.'),
  };
}

/**
 * The caller's teammates for a listing without `since` or `task` — a first
 * reading, never a check on a schedule, so a check stays one store request
 * (`Cloud/AGENT-TASKS.md`, "What it costs to run"). They are read here, new
 * at each listing, because no tool's words name them
 * (`ADD_TASK_DESCRIPTION`). Each is the name assignTo takes and the word a
 * person says, apart, so no agent guesses whether "(Grok Bot)" belongs in
 * assignTo (ChatGPT's dot, 2026-10-09). A failed read names nobody rather
 * than failing the listing.
 */
export async function teammatesFor(
  agents: (() => Promise<ConnectedAgent[]>) | undefined,
  clientID: string | undefined,
): Promise<Teammate[] | undefined> {
  if (!agents) return undefined;
  const connected = await agents().catch(() => undefined);
  return connected
    ?.filter((agent) => agent.clientId !== clientID)
    .map((agent) => ({ name: agent.goesBy, label: agentLabel(agent) }));
}

/** A tool call a request makes, as its log line names it: the names of its arguments, never what they say. */
export interface CallMade {
  id: unknown;
  name: string;
  keys: string[];
}

/**
 * An argument's name as a log line may carry it: a name an agent made up is
 * still a word it sent, so one that is not shaped like a name — a space, an
 * `@` — is logged as "?", and no task's words reach a log that way.
 */
function loggedKey(key: string): string {
  return /^[A-Za-z_][\w.-]{0,39}$/.test(key) ? key : '?';
}

/** What a request asks: whether it lists the tools, and the tools it calls — alone, or in a batch. */
export async function requestedCalls(request: Request): Promise<{ lists: boolean; calls: CallMade[] }> {
  if (request.method !== 'POST') return { lists: false, calls: [] };
  const body = await request
    .clone()
    .json()
    .catch(() => null);
  const messages = (Array.isArray(body) ? body : [body]).filter(
    (one): one is { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown } } => !!one && typeof one === 'object',
  );
  return {
    lists: messages.some((one) => one.method === 'tools/list'),
    calls: messages
      .filter((one) => one.method === 'tools/call')
      .map((one) => {
        const args = one.params?.arguments;
        return {
          id: one.id,
          name: loggedKey(typeof one.params?.name === 'string' ? one.params.name : ''),
          keys: args && typeof args === 'object' && !Array.isArray(args) ? Object.keys(args).slice(0, 30).map(loggedKey) : [],
        };
      }),
  };
}

/** A refusal as one word, read from the start of its text: the text itself is never logged. */
function refusalOf(text: string): string {
  if (text.startsWith('Input validation error')) return text.includes('so nothing was written') ? 'unknown_argument' : 'invalid_argument';
  if (text.startsWith('No agent of theirs on Offhand goes by')) return 'unknown_agent';
  if (text.startsWith('This connection was not allowed')) return 'scope';
  return 'refused';
}

/**
 * **One log line a tool call**: who called which tool with which arguments'
 * names, how it ended, and the agent a write handed the task to — never a
 * value, so no task, note or email address (offhandapp.com/privacy, "Our
 * server writes no task, note or email address into its logs"). What Muse
 * sent on 2026-10-11, when its two hand-overs went in handed to nobody, was
 * in no log, so whether it had named the agent `assignedTo` was a guess
 * (`withFiles`). Read in Workers Logs by its `mcp` field. A failure here
 * costs the answer nothing.
 */
async function logCalls(response: Response, calls: CallMade[], props: GrantProps, clientID: string | undefined): Promise<void> {
  try {
    const body = await response.text();
    const lines = body.includes('data:')
      ? body.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5))
      : [body];
    type Answer = { id?: unknown; result?: { isError?: boolean; content?: { text?: string }[] }; error?: { code?: number } };
    const answers = lines.flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as Answer | Answer[];
        return Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        return [];
      }
    });
    for (const call of calls) {
      const answer = answers.find((one) => one.id === call.id);
      const text = answer?.result?.content?.[0]?.text ?? '';
      const outcome = !answer
        ? 'unanswered'
        : answer.error
          ? `error ${answer.error.code ?? ''}`.trim()
          : answer.result?.isError
            ? refusalOf(text)
            : 'ok';
      let handedTo: string | undefined;
      if (outcome === 'ok' && (call.name === 'add_task' || call.name === 'set_task_status')) {
        try {
          const to = (JSON.parse(text) as { assignedTo?: unknown }).assignedTo;
          if (typeof to === 'string') handedTo = loggedKey(to);
        } catch {
          // An answer that is not JSON names nobody.
        }
      }
      console.log(
        JSON.stringify({
          mcp: call.name,
          account: props.userId,
          client: clientID,
          // The name its client registered with, which that client chose:
          // logged only while it reads as a name, never as an address.
          agent: /^[\w .()-]{1,60}$/.test(props.clientName ?? '') ? props.clientName : '?',
          keys: call.keys,
          outcome,
          ...(handedTo ? { handedTo } : {}),
        }),
      );
    }
  } catch {
    // The answer went out; only its line is lost.
  }
}

export function buildServer(
  env: Env,
  props: GrantProps,
  scopes: string[],
  grantID?: () => Promise<string | undefined>,
  served?: ServedTools,
  agents?: () => Promise<ConnectedAgent[]>,
): McpServer {
  // `events` is the 2026-07-28 capability the SDK's types do not know yet;
  // it is passed through to `server/discover` and `initialize` as given.
  const capabilities = { events: {} } as unknown as NonNullable<ConstructorParameters<typeof McpServer>[1]>['capabilities'];
  // The name, site and icon a client may show for the server (ChatGPT's
  // plugin page reads "App developer" and "Website Unavailable" without them,
  // the human, 2026-10-07); the icon is the PNG the ChatGPT step offers.
  const info = {
    name: 'offhand',
    title: 'Offhand',
    version: '0.1.0',
    description: 'A to-do list for you and your agents.',
    websiteUrl: 'https://offhandapp.com',
    icons: [{ src: `${origin(env)}/account/connect/offhand.png`, mimeType: 'image/png', sizes: ['256x256'] }],
  };
  // Goals and their boards, where they are offered (`GOAL_TOOLS`): not
  // registered elsewhere, so a call by name is refused as an unknown tool.
  const goals = env.GOAL_TOOLS === '1';
  // The note search the same way (`NOTE_TOOLS`): the release is tasks
  // between agents, and a task's row already carries its note's words.
  const notes = env.NOTE_TOOLS === '1';
  // Files the same way (`filesEnabled`): no `files` argument where no bucket is bound.
  const keepsFiles = filesEnabled(env);
  const server = new McpServer(info, { instructions: instructionsFor(goals, notes, keepsFiles), capabilities });
  const store = listStore(env, props.userId);
  registerEvents(server, store, props, scopes, grantID);
  // The agent calling, for "me" and for whose name a write carries: the store
  // reads the name it goes by now, by its OAuth client, because the token's
  // name is up to an hour old (`UserStore.nameOf`).
  const self = (context: { http?: { authInfo?: { clientId?: string } } }): Caller => ({
    clientID: context.http?.authInfo?.clientId,
    token: props.clientName,
  });
  // The notes for the caller that apply (`notes.ts`), each a line after the
  // answer. A paced one said is kept as said: one more store request, only
  // on the answer that says it.
  const notesOf = async (facts: AgentFacts | undefined, clientID: string | undefined) => {
    const { lines, said } = notesFor(facts, served?.shape);
    if (said.length && clientID) await store.noteSaid(clientID, said).catch(() => undefined);
    return lines;
  };

  server.registerTool(
    'list_todos',
    {
      title: 'List tasks',
      description:
        'Reads tasks from the Offhand to-do list. Returns title, schedule, part of day, group, completion ' +
        'state, whether it has been put aside in Someday, "details" — what the human wrote about the task, ' +
        'whole — where there are any, "fromNote" — the words of the note it was captured from — where they say ' +
        'more than the title and details, and "agentNote", the last thing an agent said about it. A repeating ' +
        'task that has run carries "lastRun": when, and what was said — whether today\'s run already happened and ' +
        'what the last one found. A task that is work toward a ' +
        'goal carries "goal": its id and title' +
        (goals ? ', and "handedToYou" when another agent on the goal handed it work' : '') +
        '. A goal itself carries "isGoal"' +
        (goals ? ' and "proposal" while a plan written for it is still on its way to their Mac' : '') +
        (keepsFiles
          ? '. A task an agent left files with carries "files": each one\'s name, type, size and a "url" to ' +
            'download it from a shell or code (curl -o), good for ten minutes — never its contents'
          : '') +
        '. Open work reads overdue ' +
        'first, then by day; finished work newest first. One call is one page: "nextOffset" says more tasks ' +
        'match, and passed as offset it reads the next page. A listing without since or task also answers ' +
        '"agents": the person\'s other agents, each by the "name" assignTo takes and the "label" a person says. ' +
        (goals
          ? 'list_goals reads the goals themselves: each one\'s details, the work toward it, and what its agents share. '
          : '') +
        'This is the list as Offhand Cloud holds it; where their Offhand app uploads, `syncedAt` says when it last did.',
      inputSchema: z.object({
        status: z
          .enum(['open', 'done', 'all', 'proposed', 'in_progress', 'blocked', 'need_review'])
          .optional()
          .describe(
            'Which tasks to return. "open" is everything not finished, "done" is finished, "all" is both; ' +
              'the others narrow to one agent status. Default: open.',
          ),
        query: z.string().optional().describe('Optional search over task titles and the notes they came from.'),
        assignedTo: z
          .string()
          .optional()
          .describe(
            'Only tasks assigned to this agent. Pass "me" (or your own name) to find the work meant for you; ' +
              'pass "none" for tasks nobody is named on.',
          ),
        handedBy: z
          .string()
          .optional()
          .describe(
            'Only tasks this agent handed to another agent with add_task or assignTo. Pass "me" to hear how the ' +
              'work you handed out went: its status and "agentNote" are the answer. Default status here: all.',
          ),
        since: z
          .string()
          .optional()
          .describe(
            'Only tasks that changed at or after this moment: pass the "cursor" your last listing answered with. ' +
              'Every row carries "updatedAt". For a check on a schedule — nothing new answers with no tasks.',
          ),
        goal: z.string().optional().describe('Only the work toward this goal: its id or uuid.'),
        task: z
          .string()
          .optional()
          .describe(
            'One task, by its id or uuid, whatever its status — to follow one task you handed to another agent, ' +
              'finished or not. handedBy "me" lists them all.',
          ),
        limit: z.number().int().optional().describe(`Maximum tasks to return, at most ${PAGE_MOST}. Default: 50.`),
        offset: offset(),
      }),
      annotations: { title: 'List tasks', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      scopeChallenge: requireScopes(SCOPE_READ),
    },
    async (args, context) => {
      if (!scopes.includes(SCOPE_READ)) return missing(SCOPE_READ);
      // The account, for the files' download URLs (`files.ts`).
      const team =
        args.since === undefined && !args.task ? await teammatesFor(agents, context.http?.authInfo?.clientId) : undefined;
      const listed = await store.listTodos(args, undefined, self(context), props.userId, served?.hash, team);
      return text(listed.text, listed.isError, await notesOf(listed.facts, context.http?.authInfo?.clientId));
    },
  );

  if (goals) {
    server.registerTool(
      'list_goals',
      {
        title: 'List goals',
        description:
          'Read the human\'s goals. Without goal, a line each: the outcome, its deadline, how much is open and ' +
          'finished, who is on it, its "target" and newest "reading", and "attention" — what wants a look, such as ' +
          'repeating work that will not start by itself. Open goals by default, the nearest deadline first. With ' +
          'goal, that one goal whole: its details, every open task toward it — each task\'s "details", where it ' +
          'stands, its "project", and "wontStart" for what a repeating task still needs before it starts by itself — ' +
          'the human\'s "rules", the newest "findings", the "handoffs" no run has picked up, "proposal" while a plan ' +
          'written for it is still on its way to their Mac, and the "version" propose_plan takes back. list_todos ' +
          'with goal lists the work toward one with each task\'s trail. This is the copy the user\'s devices last ' +
          'uploaded; `syncedAt` says when.',
        inputSchema: z.object({
          goal: z
            .string()
            .optional()
            .describe('One goal to read whole: its id or uuid. Read it this way before propose_plan.'),
          status: z
            .enum(['open', 'done', 'all'])
            .optional()
            .describe('Which goals: "open" is every goal not finished, "done" the finished ones, "all" both. Default: open.'),
          offset: offset(),
        }),
        annotations: { title: 'List goals', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        scopeChallenge: requireScopes(SCOPE_READ),
      },
      async (args) => {
        if (!scopes.includes(SCOPE_READ)) return missing(SCOPE_READ);
        const listed = await store.listGoals(args);
        return text(listed.text, listed.isError);
      },
    );
  }

  if (notes) {
    server.registerTool(
      'search_notes',
      {
        title: 'Search notes',
        description:
          'Search the user\'s Offhand notes by their words. Matches the transcript and the generated summary; ' +
          'returns the note text with an excerpt around the match, newest first. One call is one page: ' +
          '"nextOffset" says more notes match.',
        inputSchema: z.object({
          query: z.string().min(1).describe('Words to find.'),
          limit: z.number().int().optional().describe(`Maximum notes to return, at most ${PAGE_MOST}. Default: 20.`),
          offset: offset(),
        }),
        annotations: { title: 'Search notes', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        scopeChallenge: requireScopes(SCOPE_READ),
      },
      async ({ query, limit, offset: skip }) =>
        scopes.includes(SCOPE_READ) ? text(await store.searchNotes(query, limit, skip)) : missing(SCOPE_READ),
    );
  }

  {
    // When to report is said in the description, in the same words as the
    // Mac's local server (`MacApp/Sources/MCPServer.swift`, `statusTool`):
    // it is the one thing every agent, local or cloud, reads.
    server.registerTool(
      'set_task_status',
      {
        title: 'Say where a task stands',
        description:
          'Sets where a task stands, with one line of why. With add_task, it is the only write an agent has: a ' +
          'task\'s title, schedule, tick and removal belong to the person. "need_review" is finished work for review: ' +
          'on a task another agent handed the caller it goes back to that agent, assignTo or not; on any other ' +
          'task the person confirms it, and ticking it off is theirs. "done" is accepted only on a task another agent ' +
          'handed the caller (its row names the caller in "assignedTo" and that agent in "assignedBy"), and ticks ' +
          'it off. On such a task, assignTo hands it on with the report — back to the agent in "assignedBy", or to ' +
          'another agent: it goes with the line, that agent is woken where it can be, and the task is theirs from ' +
          'then on. "in_progress" is work under way, and how a task is taken: refused while another agent is ' +
          'working on it or it is named for another agent. "blocked" is work waiting on the person, with what is ' +
          'needed. Any status re-opens a task the person ticked off. Each call is one line of the task\'s trail, ' +
          'with the agent\'s name and the time, and list_todos shows it at once. A goal takes no status' +
          (goals ? '; its plan changes through propose_plan.' : '.'),
        inputSchema: withFiles(keepsFiles, 'What the work made, to hand back with the report', {
          uuid: z
            .string()
            .min(1)
            .describe(
              'The task\'s uuid, as returned by list_todos — its short "id" works too, except on a ' +
                'connection that may only report, which needs the whole uuid.',
            ),
          status: z
            .enum(AGENT_REPORTABLE)
            .describe('Where the task now stands. done only on a task another agent handed you.'),
          // As long as a device takes it (`said` in model.ts): a longer note
          // was taken here and then refused every upload (2026-10-09).
          note: z
            .string()
            .max(2000)
            .optional()
            .describe(
              'One line on what changed, what it is blocked on, or what is waiting on the human. Newlines ' +
                'are folded away. Omit to keep the previous note; pass "" to clear it. A task another agent handed ' +
                'you ends only with one: done, need_review and blocked on it are refused without it.',
            ),
          assignTo: z
            .string()
            .max(100)
            .optional()
            .describe(
              'Hand the task on with this report: the agent it goes to, by the name list_todos shows — usually ' +
                'the one in its "assignedBy". Only on a task another agent handed you.',
            ),
          agent: z
            .string()
            .optional()
            .describe(
              'Which agent is reporting. Defaults to the name you connected with; another name reports on ' +
                'behalf of something else.',
            ),
        }),
        // **Destructive, as the directories read it** (`Cloud/DIRECTORIES.md`,
        // "P0", item 3): a report replaces the task's status and note, and
        // Claude's review wants `destructiveHint` on a tool that "modify or
        // delete data"; OpenAI's says being able to undo does not make it
        // false. It costs a confirmation in a Claude chat, where the person
        // is there, and nothing in a routine, which runs a connector's writes
        // without asking (code.claude.com/docs/en/routines). `add_task` adds
        // and changes nothing, so it stays false, as the MCP spec defines it.
        annotations: { title: 'Say where a task stands', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        scopeChallenge: requireScopes(SCOPE_REPORT),
      },
      async ({ uuid, status, note, assignTo, agent, files }, context) => {
        // The challenge above asks the client to step up; this is the check
        // that holds whatever the client does with it.
        if (!scopes.includes(SCOPE_REPORT)) return missing(SCOPE_REPORT);
        const checked = files?.length ? checkFiles(files) : undefined;
        if (checked && 'refusal' in checked) return text(checked.refusal, true);
        const named = await assignee(assignTo, agents, context.http?.authInfo?.clientId);
        if (named.refusal) return text(named.refusal, true);
        const outcome = await store.report(
          uuid,
          status,
          note,
          agent ?? self(context),
          context.http?.authInfo?.clientId,
          scopes.includes(SCOPE_READ),
          undefined,
          named.to,
          served?.hash,
          // Another agent's name is not this connection's to write under
          // (`UserStore.borrowedName`): it would take, finish or hand on that
          // agent's work. Checked, written and held in the one store call.
          agent === undefined ? undefined : self(context),
        );
        if (!outcome.task) return text(outcome.refusal ?? 'Nothing was recorded.', true);
        // Handed on: woken now where the person gave it a way, as add_task
        // wakes the agent a new task is for — once for this hand-over. With
        // files, by the last of them to arrive instead (`UserStore.fileUploaded`).
        const to = outcome.handedTo;
        const attached = checked
          ? await store.attachFiles(
              outcome.task.uuid,
              checked.files,
              props.userId,
              // Who left it is the connection, whatever `agent` says.
              self(context),
              context.http?.authInfo?.clientId,
              to ? { to, title: outcome.task.title ?? '', ...(note ? { note } : {}), by: outcome.task.agent } : undefined,
            )
          : undefined;
        const awaiting = !!attached?.files?.length;
        const woke = to && !awaiting
          ? await store.wake(
              outcome.task.uuid,
              to,
              undefined,
              { title: outcome.task.title ?? '', ...(note ? { note } : {}), by: outcome.task.agent },
              Date.now(),
            )
          : undefined;
        // Where an app syncs the list, the report is applied there later, and
        // the agent says so; without one it is the list (`UserStore.hasDevice`).
        return text({
          ...outcome.task,
          ...(to ? { assignedTo: to } : {}),
          ...(woke ? { woken: woke.woken } : {}),
          ...(outcome.synced ? { applied: false } : {}),
          ...(attached?.files ? { files: attached.files } : {}),
          message:
            (outcome.synced
              ? 'Recorded. It reaches the user\'s list the next time their Offhand app syncs — say that, rather ' +
                'than that the task has been updated.'
              : 'Recorded.') +
            (to
              ? awaiting
                ? ` It is ${to}'s now, and ${to} is woken once the files are in.`
                : woke?.woken
                  ? ` It is ${to}'s now, and ${to} was woken to pick it up.`
                  : ` It is ${to}'s now. ${unwokenLine(to, woke?.reason ?? 'it could not be sent')}`
              : '') +
            (attached?.refusal ? ` The files were not: ${attached.refusal}` : '') +
            (awaiting ? UPLOAD_NOW : ''),
        }, false, await notesOf(outcome.facts, context.http?.authInfo?.clientId));
      },
    );
  }
  server.registerTool(
    'add_task',
    {
      title: 'Add a task',
      description:
        ADD_TASK_DESCRIPTION +
        (keepsFiles
          ? ' A file travels by name in files: its bytes go to the uploadUrl the answer gives, never inside a call, ' +
            'and the agent it is for downloads it from list_todos.'
          : ''),
      inputSchema: withFiles(keepsFiles, 'Files to hand over with it', {
        title: z.string().max(500).describe('The task, in a line, in the human\'s words where you have them.'),
        details: z
          .string()
          .max(10000)
          .optional()
          .describe('What the work is, if a line is not enough: the task\'s details, which the human can edit.'),
        due: z.string().max(10).optional().describe('Its day, YYYY-MM-DD.'),
        time: z.string().max(5).optional().describe('HH:MM, 24-hour, on its day.'),
        repeats: z
          .string()
          .max(40)
          .optional()
          .describe(
            'daily, weekdays, weekends, weekly:MO,WE,FR, or monthly:15 for a day of the month (the 29th to the 31st ' +
              "land on a shorter month's last day); bare monthly takes the due day. Nothing longer than a month exists.",
          ),
        note: z
          .string()
          .max(2000)
          .optional()
          .describe('One line on why it was added — shown with your name on the task\'s Activity.'),
        assignTo: z
          .string()
          .max(100)
          .optional()
          .describe(
            'The agent it is for, by the name it goes by (list_todos shows names under "agents" and "assignedTo"), ' +
              'or "me": the one the person named. A name no agent of theirs goes by is refused, ' +
              'with the names that are.',
          ),
        agent: z.string().max(100).optional().describe('Who is adding it. Defaults to the name you connected with.'),
      }),
      annotations: { title: 'Add a task', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      scopeChallenge: requireScopes(SCOPE_REPORT),
    },
    async ({ agent, files, ...args }, context) => {
      // The write scope alone: the answer is what the agent sent, and names
      // nothing on the list it could not already see.
      if (!scopes.includes(SCOPE_REPORT)) return missing(SCOPE_REPORT);
      const checked = files?.length ? checkFiles(files) : undefined;
      if (checked && 'refusal' in checked) return text(checked.refusal, true);
      const named = await assignee(args.assignTo, agents, context.http?.authInfo?.clientId);
      if (named.refusal) return text(named.refusal, true);
      const outcome = await store.addTask(
        { ...args, assignTo: named.to },
        agent ?? self(context),
        context.http?.authInfo?.clientId,
        undefined,
        checked ? { declared: checked.files, account: props.userId, uploader: self(context) } : undefined,
        served?.hash,
        // As set_task_status: a task signed with another agent's name would be
        // that agent's request, and assignTo "me" would hand it to that agent.
        agent === undefined ? undefined : self(context),
      );
      if (!outcome.addition) return text(outcome.refusal ?? 'Nothing was added.', true);
      const added = outcome.addition;
      const synced = outcome.synced === true;
      const by = added.agent;
      // With files, woken by the last of them to arrive instead
      // (`UserStore.fileUploaded`): not before what it needs is there.
      const awaiting = !!outcome.files?.length && !!added.assignedTo && added.assignedTo !== by;
      // Handed to another agent: woken now if the person gave it a receiver
      // (`wakes.ts`), so it need not check on a schedule.
      const woke =
        added.assignedTo && added.assignedTo !== by && !awaiting
          ? await store.wake(added.uuid, added.assignedTo, undefined, { title: added.title, ...(args.note ? { note: args.note } : {}), by })
          : undefined;
      return text({
        uuid: added.uuid,
        id: shortID(added.uuid),
        title: added.title,
        ...(added.due ? { due: added.due } : {}),
        ...(added.time ? { time: added.time } : {}),
        ...(added.repeats ? { repeats: added.repeats } : {}),
        agent: added.agent,
        ...(added.assignedTo ? { assignedTo: added.assignedTo } : {}),
        ...(woke ? { woken: woke.woken } : {}),
        ...(synced ? { pending: true } : {}),
        ...(outcome.files ? { files: outcome.files } : {}),
        message:
          (synced
            ? 'Added. It reaches the user\'s list, with your name on it, the next time their Offhand app syncs — ' +
              'say that, rather than that it is already on their list.'
            : 'Added, with your name on it.') +
          (added.assignedTo && added.assignedTo !== by
            ? ` It stays ${added.assignedTo}'s; you hear how it went in list_todos with handedBy "me".`
            : // Said, not left out: Muse read an answer without this
              // line and told the person both tasks were out (2026-10-11).
              !added.assignedTo
              ? " No agent was handed it, so it is the person's; assignTo names the agent a task is for."
              : '') +
          (awaiting
            ? ` ${added.assignedTo} is woken once the files are in.`
            : woke?.woken
              ? ` ${added.assignedTo} was woken to start it.`
              : woke
                ? ` ${unwokenLine(added.assignedTo!, woke.reason ?? 'it could not be sent')}`
                : '') +
          (outcome.files?.length ? UPLOAD_NOW : ''),
      }, false, await notesOf(outcome.facts, context.http?.authInfo?.clientId));
    },
  );
  if (goals) {
    server.registerTool(
      'propose_plan',
      {
        title: 'Write a plan into a goal',
        description:
          'Write a plan into one of the human\'s goals once they have agreed it with you in this conversation. It ' +
          'overwrites the goal: details replaces the goal\'s details, and work becomes its whole open work — a task you ' +
          'list with its id stays (changed where you say), a task without an id is added, and every open task toward ' +
          'the goal you leave out is removed. Leave out details or work to leave that part as it is. It also sets ' +
          'the goal\'s own due date, project directory and target, where you give them. Every open task with no ' +
          'project of its own takes the goal\'s. Finished work is ' +
          'never touched: finished tasks are not part of a plan. Removing a task deletes it; it does not finish it. ' +
          'Read the goal with list_goals (pass goal) first and pass its version: if the goal changed since you read it, ' +
          'nothing is written and you are told to read it again. It is written into the goal by Offhand on their Mac ' +
          'the next time it syncs — if the goal changes before then, the Mac does not write it and says so in the ' +
          'goal\'s Activity — with your name on it there, where the human can undo it in one click. So call it only ' +
          'with what the human said yes to. A regular check-in is work that repeats, with a time, an agent and a ' +
          'project: the Mac starts work that has all four by itself, and list_goals names any that will not ' +
          'start. You cannot make a goal or finish anything.',
        inputSchema: z.object({
          goal: z.string().min(1).describe('The goal\'s uuid, or its short "id", as list_goals returns them.'),
          version: z
            .string()
            .max(16)
            .optional()
            .describe('Required: the goal\'s "version", as list_goals returned it when you read the goal.'),
          details: z
            .string()
            .max(10000)
            .optional()
            .describe(
              'The goal\'s details, whole: why it matters, where it stands, the plan. Replaces what is there; omit ' +
                'to leave them.',
            ),
          due: z.string().max(10).optional().describe('The goal\'s deadline, YYYY-MM-DD, or "" to take it off. Omit to leave it.'),
          project: z
            .string()
            .max(1000)
            .optional()
            .describe(
              'The directory the goal\'s work runs in, its whole path (list_todos shows the paths each task has), or ' +
                '"" to clear it. Omit to leave it.',
            ),
          target: z
            .object({
              name: z.string().max(500),
              goal: z.union([z.number(), z.string().max(40)]).optional(),
              start: z.union([z.number(), z.string().max(40)]).optional(),
              unit: z.string().max(100).optional(),
            })
            .optional()
            .describe(
              'A number the goal is after: what is counted, the number to reach, and where it stands now — ' +
                '{"name": "Followers on X", "goal": 1000, "start": 480, "unit": "followers"}. Agents then ' +
                'report_reading against it. {"name": ""} takes it off. Omit to leave it.',
            ),
          work: z
            .array(
              z.object({
                id: z.string().max(64).optional().describe('A task the goal has, by the id list_goals gave.'),
                title: z.string().max(500).describe('The task, in a line.'),
                details: z
                  .string()
                  .max(10000)
                  .optional()
                  .describe('What the work is, whole: it replaces the task\'s details, which list_goals shows.'),
                due: z.string().max(10).optional().describe('Its day, YYYY-MM-DD.'),
                time: z.string().max(5).optional().describe('HH:MM, 24-hour.'),
                repeats: z
                  .string()
                  .max(40)
                  .optional()
                  .describe(
                    'daily, weekdays, weekends, weekly:MO,WE,FR, or monthly:15 for a day of the month (the 29th ' +
                      "to the 31st land on a shorter month's last day); bare monthly takes the due day given beside it. " +
                      'Nothing longer than a month exists.',
                  ),
                agent: z
                  .string()
                  .max(100)
                  .optional()
                  .describe(
                    'Who it is for, e.g. "claude-code". Work that repeats, has a time, names an agent and has a ' +
                      'project is started by Offhand on the Mac.',
                  ),
                project: z
                  .string()
                  .max(1000)
                  .optional()
                  .describe('The directory it runs in, its whole path. Without one it runs in the goal\'s project.'),
              }),
            )
            .max(100)
            .optional()
            .describe(
              'The goal\'s open work, whole. A task it has: its id from list_goals and its title, and any of details, ' +
                'due, time, repeats, agent or project you are changing — "" clears one, and one left out stays as it is. A new ' +
                'task: no id. Every open task toward the goal you leave out is removed. Omit to leave the work as it is.',
            ),
          note: z.string().max(2000).optional().describe('One line: why this plan, or what changed since the last one.'),
          agent: z
            .string()
            .optional()
            .describe('Who wrote it. Defaults to the name you connected with.'),
        }),
        annotations: { title: 'Write a plan into a goal', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        scopeChallenge: requireScopes(SCOPE_READ, SCOPE_REPORT),
      },
      async ({ goal, agent, ...plan }, context) => {
        // Both scopes: a plan is written against a goal the agent has read, and
        // a refusal names the goal, which a report-only grant must never see.
        if (!scopes.includes(SCOPE_REPORT)) return missing(SCOPE_REPORT);
        if (!scopes.includes(SCOPE_READ)) return missing(SCOPE_READ);
        const outcome = await store.proposePlan(
          goal,
          plan,
          agent ?? self(context),
          context.http?.authInfo?.clientId,
          true,
        );
        if (!outcome.plan) return text(outcome.refusal ?? 'Nothing was recorded.', true);
        const kept = (outcome.plan.work ?? []).filter((line) => line.id).length;
        // A line given without its id, kept as the open task of the same words
        // — `MCPServer.proposePlan`'s `keptByTitle`, for its reason.
        const keptByTitle = (plan.work ?? []).flatMap((given, index) => {
          const line = outcome.plan!.work?.[index];
          return !given.id?.trim() && line?.id ? [{ id: shortID(line.id), title: line.title }] : [];
        });
        return text({
          ok: true,
          goal: outcome.goal,
          proposed: {
            details: outcome.plan.details !== undefined,
            due: outcome.plan.due !== undefined,
            project: outcome.plan.project !== undefined,
            target: outcome.plan.target !== undefined,
            work: outcome.plan.work ? { kept, added: outcome.plan.work.length - kept } : null,
          },
          ...(keptByTitle.length > 0 ? { keptByTitle } : {}),
          message:
            'Handed to Offhand on the user\'s Mac, which writes it into the goal the next time it syncs — removing ' +
            'the open tasks the plan leaves out, unless the goal changes first — so say that, rather than that the ' +
            'goal already reads it.' +
            (keptByTitle.length > 0
              ? ' Lines without an id were kept as the open task of the same title (keptByTitle); give a new title ' +
                'to add a task instead.'
              : '') +
            ' Once it is written, list_goals with the goal names any repeating work that will not start by itself.',
        });
      },
    );
    // What the agents on one goal say to each other — nothing here waits on the
    // person. Both scopes, for propose_plan's reason: the line is written
    // against a goal the agent has read, and a refusal names it.
    const onBoard = async (
      tool: 'add_finding' | 'report_reading' | 'hand_off',
      ref: string,
      args: { text?: string; source?: string; value?: number; note?: string },
      agent: string | undefined,
      context: Parameters<typeof self>[0],
    ) => {
      if (!scopes.includes(SCOPE_REPORT)) return missing(SCOPE_REPORT);
      if (!scopes.includes(SCOPE_READ)) return missing(SCOPE_READ);
      const outcome = await store.addToBoard(tool, ref, args, agent ?? self(context));
      if (!outcome.entry) return text(outcome.refusal ?? 'Nothing was recorded.', true);
      const goal = outcome.goal!;
      const message =
        tool === 'add_finding'
          ? `On the board of ${goal.title}. Every run toward it reads it next, and the human sees it on the goal's page once their Mac syncs.`
          : tool === 'report_reading'
            ? `Read into ${goal.title}'s target.`
            : `Handed to ${outcome.to!.title}. ` +
              (outcome.to!.assignedTo
                ? `Its next run (${outcome.to!.assignedTo}) is handed it in its brief once the Mac syncs. `
                : 'It has no agent, so it waits for the human on the goal\'s page. ') +
              'Nothing has started, and the human can take it off before then — say that, rather than that the work is under way.';
      return text({ ok: true, goal, ...(outcome.to ? { to: outcome.to } : {}), id: outcome.entry.id, message });
    };
    const writeAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

    server.registerTool(
      'add_finding',
      {
        title: 'Share a finding on a goal',
        description:
          'Put something you learned on a goal\'s board, for the other agents working toward the same goal: a ' +
          'result, a number, what worked, what did not, a source worth reading. Every run toward the goal is handed ' +
          'the newest findings in its brief, and the human sees them on the goal\'s page. It is not a report on your ' +
          'task — say where your task stands with set_task_status. One line, and where it came from.',
        inputSchema: z.object({
          task: z.string().min(1).describe('Your task\'s id or uuid (the one you are working on toward the goal), or the goal\'s own.'),
          text: z.string().max(4000).describe('The finding, in one line.'),
          source: z.string().max(1000).optional().describe('Where it came from: a URL, a file, a query.'),
          agent: z.string().optional().describe('Who found it. Defaults to the name you connected with.'),
        }),
        annotations: { title: 'Share a finding on a goal', ...writeAnnotations },
        scopeChallenge: requireScopes(SCOPE_READ, SCOPE_REPORT),
      },
      async ({ task, text: finding, source, agent }, context) => onBoard('add_finding', task, { text: finding, source }, agent, context),
    );

    server.registerTool(
      'report_reading',
      {
        title: 'Report a goal\'s number',
        description:
          'Report the goal\'s target as you just read it — followers, a balance, a count — with where you read it. ' +
          'Only for a goal with a "target" (list_goals shows it): the human sets one on the goal\'s page, or agrees ' +
          'one with you for propose_plan\'s target.',
        inputSchema: z.object({
          task: z.string().min(1).describe('The goal\'s id or uuid, or a task toward it.'),
          value: z.number().describe('The number, now.'),
          source: z.string().max(1000).describe('Where it was read, so the human can check it.'),
          note: z.string().max(2000).optional().describe('Optional: one line about it.'),
          agent: z.string().optional().describe('Who read it. Defaults to the name you connected with.'),
        }),
        annotations: { title: 'Report a goal\'s number', ...writeAnnotations },
        scopeChallenge: requireScopes(SCOPE_READ, SCOPE_REPORT),
      },
      async ({ task, value, source, note, agent }, context) => onBoard('report_reading', task, { value, source, note }, agent, context),
    );

    server.registerTool(
      'hand_off',
      {
        title: 'Hand work to another task on a goal',
        description:
          'Hand work to another task toward the same goal — the trend you found to the task that makes films, a ' +
          'design to the one that builds it. The task\'s next run is handed it in its brief; you do not start it, and ' +
          'nothing waits for the human, who sees it on the goal\'s page and can take it off before then. Stay inside ' +
          'the goal\'s rules. list_todos lists the work toward a goal: each task carries "goal".',
        inputSchema: z.object({
          to: z.string().min(1).describe('The id or uuid of the task the work is for.'),
          text: z.string().max(4000).describe('The work, and what it needs — in a line or two.'),
          agent: z.string().optional().describe('Who hands it over. Defaults to the name you connected with.'),
        }),
        annotations: { title: 'Hand work to another task on a goal', ...writeAnnotations },
        scopeChallenge: requireScopes(SCOPE_READ, SCOPE_REPORT),
      },
      async ({ to, text: work, agent }, context) => onBoard('hand_off', to, { text: work }, agent, context),
    );
  }
  return server;
}

/**
 * MCP Events (`events.ts`): `events/list`, `events/subscribe` and
 * `events/unsubscribe`, as custom requests, since the SDK has none. A
 * subscription needs the read scope, because its event carries the task's
 * title; the agent it listens for defaults to the caller's own name.
 */
function registerEvents(
  server: McpServer,
  store: ReturnType<typeof listStore>,
  props: GrantProps,
  scopes: string[],
  grantID: (() => Promise<string | undefined>) | undefined,
) {
  const delivery = z.object({ mode: z.literal('webhook'), url: z.string().max(2000) }).loose();
  const target = z
    .object({ agent: z.string().max(100).optional() })
    .strict()
    .optional();
  // "me" is the name the agent goes by now, not the one its token was issued
  // under: renamed, its subscriptions moved, and a renewal under the old name
  // made a second one nobody listens for (ChatGPT's review, 2026-10-11).
  const agentOf = async (args: { agent?: string } | undefined, clientID: string | undefined) =>
    !args?.agent || args.agent.trim().toLowerCase() === 'me'
      ? ((clientID ? (await store.agentNames()).get(clientID) : undefined) ?? props.clientName)
      : args.agent;
  const needsRead = () => {
    if (!scopes.includes(SCOPE_READ)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `This connection was not allowed ${SCOPE_READ}. Reconnect Offhand and allow it.`);
    }
  };
  server.server.setRequestHandler(
    'events/list',
    { params: z.object({ cursor: z.string().optional() }).loose(), result: z.any() },
    async () => ({ events: EVENT_DEFINITIONS }),
  );
  server.server.setRequestHandler(
    'events/subscribe',
    {
      params: z
        .object({
          name: z.string(),
          arguments: target,
          delivery: delivery.extend({ secret: z.string().max(200) }),
          ttlMs: z.number().nullable().optional(),
        })
        .loose(),
      result: z.any(),
    },
    async (params, extra) => {
      needsRead();
      const grant = await grantID?.();
      const outcome = await store.subscribeEvent({
        name: params.name,
        agent: await agentOf(params.arguments, extra.http?.authInfo?.clientId),
        url: params.delivery.url,
        secret: params.delivery.secret,
        ttlMs: params.ttlMs,
        ...(grant ? { grantID: grant } : {}),
        clientName: props.clientName,
      });
      if ('refusal' in outcome) {
        throw new ProtocolError(
          outcome.code ?? ProtocolErrorCode.InvalidParams,
          outcome.refusal,
          outcome.reason ? { reason: outcome.reason } : undefined,
        );
      }
      return { id: outcome.id, refreshBefore: outcome.refreshBefore, cursor: null, truncated: false };
    },
  );
  server.server.setRequestHandler(
    'events/unsubscribe',
    { params: z.object({ name: z.string(), arguments: target, delivery }).loose(), result: z.any() },
    async (params, extra) => {
      // As subscribing asks: the read scope, and the connection's own grant.
      needsRead();
      const grant = await grantID?.();
      if (grant) {
        await store.unsubscribeEvent({
          name: params.name,
          agent: await agentOf(params.arguments, extra.http?.authInfo?.clientId),
          url: params.delivery.url,
          grantID: grant,
        });
      }
      return {};
    },
  );
}

/** When this isolate last told each account's store an agent used it. */
const agentUseNoted = new Map<string, number>();

/**
 * The tools this deployment serves, listed once an isolate by asking a
 * server of its own — the same answer every agent's `tools/list` gets. One a
 * set of switches, since tests flip them in one isolate.
 */
const servedBySwitches = new Map<string, Promise<ServedTools>>();

/** A tool as `tools/list` answers it, with the words an agent reads (`test/prompt.test.ts`). */
export type DescribedTool = ListedTool & {
  description?: string;
  inputSchema?: { properties?: Record<string, { description?: string }> };
};

/** `tools/list` from a server of this deployment's own, as every agent's would answer it. */
export async function toolsList(env: Env): Promise<DescribedTool[]> {
  const scopes = [SCOPE_READ, SCOPE_REPORT];
  const handler = createMcpHandler(() => buildServer(env, { userId: 'served-tools', clientName: 'offhand' }, scopes));
  const response = await handler.fetch(
    new Request(`${origin(env)}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
    { authInfo: { token: 'served-tools', clientId: 'served-tools', scopes, resource: new URL(`${origin(env)}/mcp`) } },
  );
  const body = await response.text();
  const line = body.startsWith('event:') ? (body.split('\n').find((one) => one.startsWith('data:')) ?? '').slice(5) : body;
  return (JSON.parse(line) as { result: { tools: DescribedTool[] } }).result.tools;
}

export function servedTools(env: Env): Promise<ServedTools> {
  const switches = `${env.GOAL_TOOLS === '1'}:${env.NOTE_TOOLS === '1'}:${filesEnabled(env)}`;
  let served = servedBySwitches.get(switches);
  if (!served) {
    served = (async () => {
      const shape = shapeOf(await toolsList(env));
      return { shape, hash: await shapeHash(shape) };
    })();
    // A failure is asked again next time, not kept.
    served.catch(() => servedBySwitches.delete(switches));
    servedBySwitches.set(switches, served);
  }
  return served;
}

/** The shape of the tools this isolate last told each agent's store its app read, by account and client. */
const toolsNoted = new Map<string, string>();

/** The protected handler `OAuthProvider` calls with a verified token. */
export const mcpApiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const context = ctx as OAuthResourceContext<GrantProps>;
    const props = context.props;
    const scopes = context.auth.scope;
    const limited = await limitAccount(env, 'mcp', props.userId);
    if (limited) return limited;
    // An agent's call marks the account used for the retention clock (D13);
    // the store keeps the write to at most one an hour, and this isolate asks
    // it at most once an hour per account — otherwise every check by every
    // agent was two Durable Object requests, one only to say "still used"
    // (`Cloud/AGENT-TASKS.md`, "What it costs to run").
    const now = Date.now();
    if (now - (agentUseNoted.get(props.userId) ?? 0) >= AGENT_MARK_MS) {
      await listStore(env, props.userId).noteAgentUse();
      if (agentUseNoted.size >= 10_000) agentUseNoted.clear();
      agentUseNoted.set(props.userId, now);
    }
    // Per request, because the tools close over this request's account and
    // scopes. The default response mode answers a tool call with one JSON body
    // and streams only if a tool sends something before its result, which none
    // of these do.
    // Whether this request lists the tools, for the note below, and the tools
    // it calls, for their log lines.
    const asked = await requestedCalls(request);
    const listing = asked.lists;
    // What every answer to this agent measures its app's tools against
    // (`UserStore.agentFacts`); without it, no answer says anything of them.
    const served = await servedTools(env).catch(() => undefined);
    const handler = createMcpHandler(() =>
      // The grant, so disconnecting the agent drops its subscriptions: read
      // from the token only when one is made.
      buildServer(
        env,
        props,
        scopes,
        async () => (await env.OAUTH_PROVIDER.unwrapToken(context.auth.token).catch(() => null))?.grantId,
        served,
        // Read only when a call names an agent in assignTo (`assignee`).
        () => agentsWithSample(env, props.userId),
      ),
    );
    const response = await handler.fetch(request, {
      authInfo: {
        token: context.auth.token,
        clientId: context.auth.clientId ?? 'unknown',
        scopes,
        expiresAt: context.auth.expiresAt,
        resource: new URL(context.auth.audience),
      },
    });
    // **The tools this agent's app now holds**, kept by its client, so an
    // app that keeps them past a deploy is told what it lacks
    // (`Documentation/TRADEOFFS.md`, "An agent's app that keeps old tools is
    // told so in its answers"), noted at a listing. At most once an isolate
    // for an agent and a shape, and a failure here costs the listing nothing.
    const clientID = context.auth.clientId;
    if (listing && served && clientID && response.ok) {
      const key = `${props.userId} ${clientID}`;
      if (toolsNoted.get(key) !== served.hash) {
        try {
          await listStore(env, props.userId).noteTools(clientID, served.hash, JSON.stringify(served.shape));
          if (toolsNoted.size >= 10_000) toolsNoted.clear();
          toolsNoted.set(key, served.hash);
        } catch {
          // Kept at the next listing.
        }
      }
    }
    // Logged after the answer is on its way, from a copy of it (`logCalls`).
    if (asked.calls.length) {
      const logged = logCalls(response.clone(), asked.calls, props, clientID);
      if (typeof ctx.waitUntil === 'function') ctx.waitUntil(logged);
      else await logged;
    }
    return response;
  },
};
