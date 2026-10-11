// What the app uploads, and the readings agents get of it.
//
// **The server holds a copy, and the phone holds the list.** Every row here is
// what the app last pushed, keyed by the app's own uuid. The one thing an
// agent may write — a status report, `AgentStatus` minus `done`, exactly the
// write `offhand-mcp` allows on the Mac — is kept beside the copy as a report
// the app applies through `RecurringTask.report` the next time it syncs. Until
// then a listing lays the pending reports over the copy, so an agent that
// reports and then lists sees what it said.
//
// The readings are ports of `MCPServer.listTodos`, `.listGoals` and
// `.searchNotes` in MacApp/Sources/MCPServer.swift, field for field and page
// for page, so an agent that knows the local server already knows this one.

import { z } from 'zod';

/** What crosses the Durable Object boundary: RPC types `unknown` as `never`. */
export type JSONValue = string | number | boolean | null | JSONValue[] | { [key: string]: JSONValue };
export type JSONObject = { [key: string]: JSONValue };

// MARK: - Upload

const text = (max: number) => z.string().max(max);
/**
 * Words an agent wrote, as a device uploads them: kept to `max` characters,
 * never refused. A device cannot shorten what an agent said, and one report
 * note of 2 145 characters — longer than this upload took — refused every
 * upload from both of one account's devices for hours on 2026-10-09, while
 * set_task_status had taken it.
 */
const said = (max: number) => z.string().transform((value) => value.slice(0, max));
const isoDate = z.string().max(40);

export const TrailEntry = z.object({
  at: isoDate,
  agent: text(100),
  status: text(40),
  said: said(2000),
});
export type TrailEntry = z.infer<typeof TrailEntry>;

// MARK: - Goals

/** One acceptance criterion — on a goal, one of its milestones. */
export const Criterion = z.object({ text: text(2000), met: z.boolean() });
export type Criterion = z.infer<typeof Criterion>;

/** A task an agent would add toward a goal — `GoalProposal.Work`. */
export const ProposedWork = z.object({
  title: text(500),
  details: text(10000).optional(),
  /** `yyyy-MM-dd`. */
  due: text(10).optional(),
  /** `HH:mm`, 24-hour. */
  time: text(5).optional(),
  /** `Recurrence.rawValue`, never an interval of hours. */
  repeats: text(40).optional(),
  agent: text(100).optional(),
  /** The directory it runs in, a whole path; "" takes it back to the goal's. Since 2026-10-05. */
  project: text(1000).optional(),
});
export type ProposedWork = z.infer<typeof ProposedWork>;

/**
 * A plan an agent wrote for a goal here, as `list_todos` and `list_goals`
 * show it until the Mac has written it into the goal (`UserStore.proposePlan`,
 * `GoalProposals` on the Mac). `proposal` on an upload is from a Mac that
 * held plans for the person to accept, before 2026-09-29; one since uploads
 * none.
 */
export const Proposal = z.object({
  agent: text(100),
  at: isoDate,
  state: z.enum(['waiting', 'sent_back']),
  note: text(2000).optional(),
  details: text(10000).optional(),
  milestones: z.array(text(2000)).max(20),
  work: z.array(ProposedWork).max(20),
  said: text(2000).optional(),
});
export type Proposal = z.infer<typeof Proposal>;

/**
 * One task of a whole plan's open work — `GoalProposal.Work`: a task the goal
 * has, by `id` (its whole uuid once `makePlan` has resolved it), or a new one
 * with none. On a task the goal has, a field left out is left as it is and an
 * empty one clears it.
 */
export const PlanWork = ProposedWork.extend({ id: text(64).optional() });
export type PlanWork = z.infer<typeof PlanWork>;

/**
 * A plan for a goal since 2026-09-30, waiting here for the Mac that writes it
 * (`GoalProposals` on the Mac): the goal whole, against the `version` the
 * agent read. `milestones` and `work` absent leave that part as it is; a
 * queued plan without a version is the older, adding kind, a `Proposal`.
 * `makePlan` writes no milestones since 2026-10-01 (`goalSummary` says why);
 * the field stays for the plans queued before.
 */
export const Plan = z.object({
  agent: text(100),
  at: isoDate,
  version: text(16),
  note: text(2000).optional(),
  details: text(10000).optional(),
  milestones: z.array(text(2000)).max(50).optional(),
  work: z.array(PlanWork).max(100).optional(),
  /** The goal's deadline, `yyyy-MM-dd`, or "" to take it off — since 2026-10-05. */
  due: text(10).optional(),
  /** The directory the goal's work runs in, or "" to clear it. */
  project: text(1000).optional(),
  /** The goal's target — `GoalProposal.Target`; an empty name takes it off. */
  target: z
    .object({ name: text(500), goal: z.number().optional(), start: z.number().optional(), unit: text(100).optional() })
    .optional(),
});
export type Plan = z.infer<typeof Plan>;

// MARK: - A goal's board (`GoalBoards` on the Mac)

/**
 * What the agents working toward one goal share, and what the person set for
 * them — `GoalBoard` in MacApp/Sources/GoalBoards.swift, key for key. Kept
 * here beside the copy, never in it, and merged rather than replaced: the
 * Macs upload theirs, agents on the internet add to it, and every copy ends
 * with the same board whatever order they talk in (`mergeBoards`). It is the
 * one thing two Macs trade through this server rather than through iCloud —
 * the human's call of 2026-09-29.
 */
export const BoardTarget = z.object({
  name: text(100),
  start: z.number().finite().nullish(),
  goal: z.number().finite(),
  unit: text(20).nullish(),
});
export type BoardTarget = z.infer<typeof BoardTarget>;

export const BoardRules = z.object({ own: text(1000), ask: text(1000), never: text(1000) });
export type BoardRules = z.infer<typeof BoardRules>;

export const BOARD_KINDS = ['finding', 'reading', 'handoff'] as const;
export type BoardKind = (typeof BOARD_KINDS)[number];

export const BoardEntry = z.object({
  id: text(64).min(1),
  kind: z.enum(BOARD_KINDS),
  agent: text(100),
  at: isoDate,
  text: text(2000),
  value: z.number().finite().nullish(),
  source: text(500).nullish(),
  to: text(64).nullish(),
});
export type BoardEntry = z.infer<typeof BoardEntry>;

const marks = z
  .record(text(64), isoDate)
  .refine((value) => Object.keys(value).length <= 1000, 'too many marks')
  .default({});

export const Board = z.object({
  goalUUID: text(64).min(1),
  target: z.object({ value: BoardTarget.nullish(), at: isoDate }).nullish(),
  rules: z.object({ value: BoardRules.nullish(), at: isoDate }).nullish(),
  entries: z.array(BoardEntry).max(600).default([]),
  removed: marks,
  taken: marks,
});
export type Board = z.infer<typeof Board>;

export const TaskUpload = z.object({
  uuid: text(64).min(1),
  title: text(2000),
  isDone: z.boolean(),
  completedAt: isoDate.nullish(),
  createdAt: isoDate,
  due: isoDate.nullish(),
  hasTime: z.boolean().optional(),
  timeZone: text(64).nullish(),
  slot: text(40).optional(),
  repeats: text(200).nullish(),
  repeatsEvery: text(200).nullish(),
  someday: z.boolean().optional(),
  groupID: text(64).nullish(),
  /** `TodoItem.agentStatus.rawValue`: the checkbox already folded in. */
  status: text(40),
  agentNote: said(2000).nullish(),
  agentStatusAt: isoDate.nullish(),
  /** The newest few lines of `agentLogRaw`, already parsed by the app. */
  trail: z.array(TrailEntry).max(20).optional(),
  agents: z.array(text(100)).max(50).optional(),
  project: text(1000).optional(),
  assignedTo: text(100).optional(),
  details: text(10000).optional(),
  fromNote: text(20000).optional(),
  /** `TodoItem.goalID`: its own uuid on a goal, the goal's on work toward one. */
  goalID: text(64).nullish(),
  /** The acceptance criteria — on a goal, its milestones, in order. */
  criteria: z.array(Criterion).max(200).optional(),
  /** On a goal, the plan the Mac holds for it, waiting or sent back. */
  proposal: Proposal.nullish(),
});
export type TaskUpload = z.infer<typeof TaskUpload>;

export const NoteUpload = z.object({
  uuid: text(64).min(1),
  createdAt: isoDate,
  transcript: text(200000),
  summary: text(2000).nullish(),
  keeps: z.boolean().nullish(),
  duration: z.number().nonnegative().optional(),
});
export type NoteUpload = z.infer<typeof NoteUpload>;

export const GroupUpload = z.object({ uuid: text(64).min(1), name: text(200) });
export type GroupUpload = z.infer<typeof GroupUpload>;

export const SyncRequest = z.object({
  /** Everything the device has, so what is missing here was deleted there. */
  full: z.boolean().default(false),
  device: text(100).optional(),
  /** The phone's zone, for tasks that name none of their own. */
  timeZone: text(64).optional(),
  tasks: z.array(TaskUpload).max(20000).default([]),
  notes: z.array(NoteUpload).max(20000).default([]),
  groups: z.array(GroupUpload).max(1000).default([]),
  deleted: z
    .object({
      tasks: z.array(text(64)).max(20000).default([]),
      notes: z.array(text(64)).max(20000).default([]),
      groups: z.array(text(64)).max(1000).default([]),
    })
    .default({ tasks: [], notes: [], groups: [] }),
  /** Every report up to this id has been applied on the device. */
  appliedReportsThrough: z.number().int().nonnegative().default(0),
  /**
   * This device writes a plan into a goal — the Mac with its agent half.
   * Only such a device is handed plans; the phone draws goals but writes no
   * plan, and one handed to it would wait where nobody sees it.
   */
  drawsGoals: z.boolean().default(false),
  /**
   * This device writes a plan whole, against the goal's version (`Plan`).
   * Such a plan is handed to no device that does not say so: an older Mac
   * would add a whole plan's lines beside the ones they replace.
   */
  wholePlans: z.boolean().optional(),
  /** Every proposal up to this id is in the device's own file now. */
  appliedProposalsThrough: z.number().int().nonnegative().default(0),
  /**
   * This device writes a task an agent added (`add_task`) — every build of
   * either app since 2026-10-02. One older would spend an addition without
   * writing it, so none is handed to it.
   */
  addsTasks: z.boolean().optional(),
  /** Every addition up to this id is written on the device. Absent from a device older than them. */
  appliedAdditionsThrough: z.number().int().nonnegative().optional(),
  /**
   * This device applies an agent's assignment (`add_task`'s `assignTo`) to the task's
   * assignee. No build says so yet: until one does, an assignment waits here
   * and is laid over the copy for every agent that reads (`Assignment`).
   */
  assignsTasks: z.boolean().optional(),
  /** Every assignment up to this id is applied on the device. Absent from a device older than them. */
  appliedAssignmentsThrough: z.number().int().nonnegative().optional(),
  /** Goals' boards this device changed since its last upload — a device that draws goals only. */
  boards: z.array(Board).max(500).default([]),
  /** Every board version up to this one is merged on the device. */
  boardsThrough: z.number().int().nonnegative().default(0),
});
export type SyncRequest = z.infer<typeof SyncRequest>;

// MARK: - Reports

/**
 * The four an agent may write: every state but Open and `done`
 * (`AgentStatus.agentWritable`). Open is no word — a task nobody has said
 * anything about is stored with an empty status — and `done` is the human's.
 */
export const AGENT_WRITABLE = ['proposed', 'in_progress', 'blocked', 'need_review'] as const;
export type AgentWritable = (typeof AGENT_WRITABLE)[number];

/**
 * What `set_task_status` takes: the four, and `done` on the one task an agent
 * may finish — one another agent handed it (`handedBy`). the human, 2026-10-07:
 * *"can we enable done for now? for this agent-to-agent"* — with no device
 * that syncs, the person sees the list only through their agents, and work
 * one agent gave another would wait at need_review for a tick nobody can
 * give. The person's own tasks still stop at need_review. TRADEOFFS, "The
 * agent's `done` and the checkbox are one truth".
 */
export const AGENT_REPORTABLE = [...AGENT_WRITABLE, 'done'] as const;
export type AgentReportable = (typeof AGENT_REPORTABLE)[number];

/**
 * The agent that handed this task to `agent`, when it was handed by another
 * one: the task carries `agent`'s name as its assignee, and the newest
 * hand-over — `assignedBy`, laid over the copy by `overlayAssignments` — or,
 * without one, its trail's addition line names a different agent. Nothing for
 * a task the person made or gave — no addition line, no hand-over — nor one an
 * agent added for itself, nor a repeating task, whose finishing rolls a series
 * only a device can roll.
 *
 * The newest hand-over, not the first (2026-10-07): a task handed back to the
 * agent that added it — for review, or because the other could not do it —
 * is that agent's to finish or pass on, as it was the other's.
 *
 * The trail keeps its newest 20 lines (`AgentLog.limit`), so a task reported
 * on twenty times has lost its addition line and is finished by the person,
 * the same on every side.
 */
export function handedBy(task: TaskUpload & { assignedBy?: JSONObject }, agent: string): string | undefined {
  if (task.repeats || (task.assignedTo ?? '') !== agent) return undefined;
  const handing = typeof task.assignedBy?.agent === 'string' ? task.assignedBy.agent : undefined;
  const by = handing ?? (task.trail ?? []).find((entry) => entry.status === ADDITION_WORD)?.agent;
  return by && by !== agent ? by : undefined;
}

/**
 * The agent that handed `agent` this task, when `agent` may tick it off with
 * `done`: `handedBy` — and, where a device syncs the list, only on a task
 * whose trail still has its addition line.
 *
 * **The test a device applies the report on** (`TodoItem.handedBy(to:handing:)`),
 * with the hand-over this answer names stamped on the report for it, since no
 * device sees hand-overs. A device keeps the addition line as its own proof
 * that the task is not the person's, so a `done` taken here without one is
 * dropped there — and once the report is spent the task reads as it did
 * before, while the agent was told `done` (found 2026-10-08). Refused here
 * instead, in words.
 *
 * **Without a device nothing drops it**, so the twenty-line trail bounds
 * nothing there: agents hand a task back and forth as long as they need and
 * the one holding it finishes it — the case `done` was opened for, and what
 * ships today (the human, 2026-10-08: only agent-to-agent ships now).
 */
export function mayFinish(
  task: TaskUpload & { assignedBy?: JSONObject },
  agent: string,
  deviceSyncs: boolean,
): string | undefined {
  if (deviceSyncs && !(task.trail ?? []).some((entry) => entry.status === ADDITION_WORD)) return undefined;
  return handedBy(task, agent);
}

/**
 * Whether `agent` handed this task to another agent that holds it now: it
 * made the newest hand-over (`assignedBy`), or added the task for another
 * (its trail's addition line), so a task it gave out and that went on to a
 * third agent is still the work it asked for. Not a task it holds itself —
 * that is in its `assignedTo` check — nor the person's own task.
 * `Documentation/TRADEOFFS.md`, "One agent hands a task to another, and taking it is saying in_progress".
 */
export function handedOut(task: TaskUpload & { assignedBy?: JSONObject }, agent: string): boolean {
  if (!task.assignedTo || task.assignedTo === agent) return false;
  const author = (task.trail ?? []).find((entry) => entry.status === ADDITION_WORD)?.agent;
  // **Giving a task back to the agent that added it is not handing work
  // out** (2026-10-10): it is that agent's answer going home, and need_review
  // does it unasked. Counted as one, every agent that finished work it was
  // given found the work under its own `handedBy: "me"` — Muse listed seven,
  // four of them Claude's tasks it had done — and its check started its model
  // again when the asker ticked each one off. Read from the trail's addition
  // line, so tasks returned before this read right too.
  if (task.assignedBy?.agent === agent) return task.assignedTo !== author;
  return author === agent;
}

/**
 * The words the removed sixth state was stored under, which read as Open —
 * `AgentStatus.retiredOpenRaws`, which says why each is here; TRADEOFFS, "A
 * retired status word is still read". Rows and trail lines uploaded before
 * 2026-10-03 carry `backlog`.
 */
export const RETIRED_OPEN: ReadonlySet<string> = new Set(['backlog', 'not_started']);

/**
 * A status read back from a stored row or trail line, in today's vocabulary —
 * `AgentStatus(stored:)`. A retired word reads as Open, which is stored as
 * `''`. Never for an agent's argument, which `report` takes in today's words
 * only.
 */
export function storedStatus(raw: string): string {
  return RETIRED_OPEN.has(raw) ? '' : raw;
}

/**
 * The word a listing says for a stored status — `AgentStatus.listed`: `open`
 * for Open, rather than the empty string it is stored as, and `done` for a
 * ticked row that carries no word.
 */
export function listedStatus(raw: string, isDone = false): string {
  return storedStatus(raw) || (isDone ? 'done' : 'open');
}

export interface Report {
  id: number;
  taskUUID: string;
  status: AgentReportable;
  /** Null keeps the previous note; "" clears it — `setAgentStatus`'s rule. */
  note: string | null;
  agent: string;
  at: string;
  /**
   * On a `done`, the agent that handed the reporter the task (`mayFinish`),
   * which a device needs to apply it: a task handed back to the agent that
   * added it reads, by its trail alone, as one that agent added for itself.
   */
  handedBy?: string;
}

/** `AgentLog.name`: one lower-case token, with the two measured aliases. */
export function agentName(raw: string): string {
  const squashed = raw.trim().toLowerCase().split(/\s+/).filter(Boolean).join('-');
  if (!squashed) return 'agent';
  const aliases: Record<string, string> = { 'codex-mcp-client': 'codex', 'antigravity-client': 'agy' };
  return aliases[squashed] ?? squashed;
}

/** `AgentLog.oneLine`: a note is one line of a ledger, never two. */
export function oneLine(raw: string): string {
  return raw
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ');
}

// MARK: - Short ids (`TaskID`)

function flatten(id: string): string {
  return id.toUpperCase().replace(/-/g, '');
}

export function shortID(uuid: string): string {
  return flatten(uuid).slice(0, 8);
}

export function idMatches(ref: string, uuid: string): boolean {
  const needle = flatten(ref);
  return needle.length > 0 && flatten(uuid).startsWith(needle);
}

// MARK: - Reading the list

export interface GroupRow {
  uuid: string;
  name: string;
}

export interface ListArgs {
  status?: string;
  query?: string;
  assignedTo?: string;
  /**
   * Only tasks this agent handed to another one (`handedOut`) — how the
   * agent that asked hears how the work went without keeping its id.
   */
  handedBy?: string;
  /**
   * Only tasks that changed at or after this moment — the "cursor" the last
   * listing answered with. What an agent that checks on a schedule passes,
   * so a check with nothing new costs a line.
   */
  since?: string;
  /** Only the work toward this goal: its uuid or any unique prefix. */
  goal?: string;
  /**
   * One task, by its uuid or any unique prefix, whatever its status — how an
   * agent follows a task it handed on, finished or not.
   */
  task?: string;
  limit?: number;
  offset?: number;
}

export interface GoalListArgs {
  /** One goal to read whole — its id or uuid — since 2026-10-05. */
  goal?: string;
  status?: string;
  offset?: number;
}

// MARK: - Pages (`MCPServer.page`)

/**
 * The most rows one page of a listing holds, whatever `limit` asks for —
 * `MCPServer.pageMost`, for its reason: an agent that wants everything asks
 * for everything, and got 317 thousand characters back. TRADEOFFS, "A listing
 * answers with a page, and names a goal rather than carrying it".
 */
export const PAGE_MOST = 100;
/** Rows stop before the one that would carry a page past this many bytes of UTF-8 — `MCPServer.pageBudget`. */
export const PAGE_BUDGET = 40_000;

const utf8 = new TextEncoder();

/** `items` from `from` on, each made a row only when a page asks for it. */
function* rowsFrom<T>(items: T[], from: number, row: (item: T) => JSONObject): Generator<JSONObject> {
  for (let index = from; index < items.length; index += 1) yield row(items[index]!);
}

/**
 * One page of a listing — `MCPServer.page`: rows in order until `limit` of
 * them or the next would carry the page past `PAGE_BUDGET`, and always the
 * first, so a page moves. Where rows are left it says where the next page
 * starts, with `narrower` as the other way on; a `limit` of none asks only
 * for the count and is told nothing more.
 */
export function page(
  key: string,
  rows: Iterable<JSONObject>,
  count: number,
  offset: number,
  limit: number,
  narrower: string | null,
): JSONObject {
  const taken: JSONObject[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (taken.length >= limit) break;
    const size = utf8.encode(JSON.stringify(row)).length;
    if (taken.length > 0 && bytes + size > PAGE_BUDGET) break;
    taken.push(row);
    bytes += size;
  }
  const head: JSONObject = { count, returned: taken.length };
  if (offset > 0) head.offset = offset;
  const next = offset + taken.length;
  if (taken.length > 0 && next < count) {
    head.nextOffset = next;
    head.more = `${count - next} more: pass offset ${next} for the next page${narrower ? `, or ${narrower}` : ''}.`;
  }
  return { ...head, [key]: taken };
}

/**
 * A page as the text a tool answers with, in `MCPServer.page`'s shape: what
 * it counted on the first line — with `extra`, `syncedAt` — then a row a
 * line. Not pretty-printed: a listing is read by a model, which pays for every
 * space, and a row a line still reads.
 */
export function pageText(listing: JSONObject, key: string, extra: JSONObject = {}): string {
  const { [key]: rows, ...head } = listing;
  const lines = ((rows ?? []) as JSONObject[]).map((row) => JSON.stringify(row));
  const top = JSON.stringify({ ...head, ...extra });
  const body = lines.length > 0 ? `\n${lines.join(',\n')}\n` : '';
  return `${top.slice(0, -1)},${JSON.stringify(key)}:[${body}]}`;
}

/** `NoteSearch.fold`: case, diacritics, and full-width forms. */
export function fold(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * `TodoItem.sameWords`: two sayings of a thing are one saying when they differ
 * only in case, accents, and the full stop or space at either end. Folded with
 * `fold`, so full-width forms count as the same here and not on the Mac — a
 * difference only in whether a note repeated by its details is sent twice.
 */
export function sameWords(lhs: string, rhs: string): boolean {
  const trimmed = (value: string) => value.replace(/^[.!?…。！？\s]+|[.!?…。！？\s]+$/gu, '');
  return fold(trimmed(lhs)) === fold(trimmed(rhs));
}

/** The day a moment falls on in a zone, as a sortable string. */
function dayKey(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/** A task with pending reports laid over it, newest last. */
export function overlay(task: TaskUpload, reports: Report[]): TaskUpload {
  if (reports.length === 0) return task;
  const next: TaskUpload = { ...task, trail: [...(task.trail ?? [])], agents: [...(task.agents ?? [])] };
  for (const report of reports) {
    next.status = report.status;
    // `done` ticks the task and any other status re-opens it —
    // `setAgentStatus` — and the app does the same when it applies this.
    next.isDone = report.status === 'done';
    next.completedAt = next.isDone ? report.at : null;
    next.agentStatusAt = report.at;
    (next as Updated).updatedAt = later((next as Updated).updatedAt, report.at);
    if (report.note !== null) next.agentNote = report.note === '' ? null : report.note;
    next.trail!.push({ at: report.at, agent: report.agent, status: report.status, said: report.note ?? '' });
    if (!next.agents!.includes(report.agent)) next.agents!.push(report.agent);
  }
  next.trail = next.trail!.slice(-20);
  return next;
}

/** The same moment, however each side spelled it. */
function sameMoment(a: string, b: string): boolean {
  return Date.parse(a) === Date.parse(b);
}

/**
 * The repeating task a finished day was filed from — `SeriesRuns.series(of:)`:
 * the record keeps its series' `createdAt` and nothing else of it, and the
 * title breaks a tie.
 */
function seriesOf(record: TaskUpload, tasks: TaskUpload[]): TaskUpload | undefined {
  if (!record.isDone || record.repeats) return undefined;
  const candidates = tasks.filter(
    (task) => task.uuid !== record.uuid && !!task.repeats && sameMoment(task.createdAt, record.createdAt),
  );
  return candidates.find((task) => task.title === record.title) ?? (candidates.length === 1 ? candidates[0] : undefined);
}

/**
 * The last day a series ran and filed — `SeriesRuns.lastRun`. Here since
 * 2026-10-05, when listings stopped carrying the trail that said it.
 */
export function lastRun(series: TaskUpload, tasks: TaskUpload[]): TaskUpload | undefined {
  if (!series.repeats) return undefined;
  const at = (task: TaskUpload) => (task.completedAt ? Date.parse(task.completedAt) : -Infinity);
  return tasks
    .filter(
      (task) =>
        task.isDone && !task.repeats && sameMoment(task.createdAt, series.createdAt) && seriesOf(task, tasks)?.uuid === series.uuid,
    )
    .sort((a, b) => at(b) - at(a))[0];
}

export function listTodos(
  tasks: TaskUpload[],
  groups: GroupRow[],
  args: ListArgs,
  now: Date,
  deviceTimeZone: string,
  proposals: Map<string, Proposal | Plan> = new Map(),
  boards: Map<string, Board> = new Map(),
  /** Tasks agents added that no device has written yet (`additionRow`). */
  pending: Set<string> = new Set(),
): JSONObject {
  // Work handed out is followed to its end, and done is its end.
  const status = args.status ?? (args.handedBy ? 'all' : 'open');
  // Every goal, read once — `MCPServer.listTodos`.
  const goals = new Map(tasks.filter(isGoal).map((task) => [task.uuid, task]));
  // Clamped for the reasons the Mac gives: a model picks this argument, and
  // `-1` is a plausible way for one to mean "no limit" — and so is `5000`.
  const limit = Math.min(PAGE_MOST, Math.max(0, Math.floor(args.limit ?? 50)));
  const offset = Math.max(0, Math.floor(args.offset ?? 0));
  const groupNames = new Map(groups.map((group) => [group.uuid, group.name]));

  let rows = tasks.filter((task) => {
    switch (status) {
      case 'done':
        return task.isDone;
      case 'all':
        return true;
      case 'open':
        return !task.isDone;
      default:
        return storedStatus(task.status) === status;
    }
  });
  // The work toward one goal, named the way every write names a task; an id
  // that names no goal, or two, is answered rather than read as "no filter".
  if (args.goal) {
    const named = tasks.filter((task) => isGoal(task) && idMatches(args.goal!, task.uuid));
    if (named.length !== 1) {
      const which = named.map((goal) => `${goal.title} (${goal.uuid})`).join('; ');
      return {
        refusal:
          named.length === 0
            ? `no goal with id ${args.goal}`
            : `goal id ${args.goal} is ambiguous — ${named.length} goals start with it: ${which}`,
      };
    }
    const goalUUID = named[0]!.uuid;
    rows = rows.filter((task) => task.goalID === goalUUID && task.uuid !== goalUUID);
  }
  // One task by its id, whatever `status` says: a task handed on is followed
  // to the end, and `done` is its end.
  if (args.task) {
    const named = tasks.filter((task) => idMatches(args.task!, task.uuid));
    if (named.length !== 1) {
      const which = named.map((task) => `${task.title} (${task.uuid})`).join('; ');
      return {
        refusal:
          named.length === 0
            ? `no task with id ${args.task} — it may have been deleted`
            : `task id ${args.task} is ambiguous — ${named.length} tasks start with it: ${which}`,
      };
    }
    rows = named;
  }
  if (args.assignedTo) {
    const wanted = agentName(args.assignedTo);
    rows = rows.filter((task) =>
      args.assignedTo!.toLowerCase() === 'none' ? !task.assignedTo : task.assignedTo === wanted,
    );
  }
  if (args.handedBy) {
    const wanted = agentName(args.handedBy);
    rows = rows.filter((task) => handedOut(task, wanted));
  }
  if (args.since !== undefined) {
    const since = Date.parse(args.since);
    if (!Number.isFinite(since)) {
      return { refusal: `since is a moment, such as the "cursor" a listing answered with — not ${args.since}` };
    }
    // Work another agent handed a task through its goal's board changes the
    // task too: its row carries it (`handedToYou`).
    const handedAt = new Map<string, string>();
    for (const board of boards.values()) {
      for (const entry of pendingHandoffs(board)) {
        if (entry.to) handedAt.set(entry.to, later(handedAt.get(entry.to), entry.at)!);
      }
    }
    rows = rows.filter(
      (task) => Date.parse(later((task as Updated).updatedAt, handedAt.get(task.uuid)) ?? task.createdAt) >= since,
    );
  }
  if (args.query) {
    const needle = fold(args.query);
    rows = rows.filter((task) => fold(task.title).includes(needle) || fold(task.fromNote ?? '').includes(needle));
  }
  // Overdue first, then dated work by day, then the undated work — the
  // order the app's own Today screen reads in — and finished work after all
  // of it, newest first, the way Completed reads: `MCPServer.listTodos`.
  const finished = (task: TaskUpload) => Date.parse(task.completedAt ?? task.createdAt);
  rows.sort((a, b) => {
    if (a.isDone !== b.isDone) return a.isDone ? 1 : -1;
    if (a.isDone) return finished(b) - finished(a);
    if (a.due && b.due) return Date.parse(a.due) - Date.parse(b.due);
    if (a.due) return -1;
    if (b.due) return 1;
    return Date.parse(a.createdAt) - Date.parse(b.createdAt);
  });

  return page(
    'tasks',
    rowsFrom(rows, offset, (task) => {
      const row: JSONObject = {
        uuid: task.uuid,
        id: shortID(task.uuid),
        title: task.title,
        status: listedStatus(task.status, task.isDone),
        isDone: task.isDone,
        slot: task.slot ?? 'anytime',
      };
      if (task.someday) row.someday = true;
      // Added by an agent here and not yet written by a device: said, so an
      // agent does not read the task's absence elsewhere as a failed add.
      if (pending.has(task.uuid)) row.pending = true;
      if (task.project) row.project = task.project;
      if (task.assignedTo) row.assignedTo = task.assignedTo;
      // Who named the assignee from here, and the line they gave — the work,
      // for an agent that picks up what another added for it (`add_task`'s `assignTo`).
      const assignedBy = (task as { assignedBy?: JSONObject }).assignedBy;
      if (assignedBy) row.assignedBy = assignedBy;
      if (task.agentNote) row.agentNote = task.agentNote;
      if (task.agentStatusAt) row.agentStatusAt = task.agentStatusAt;
      const updatedAt = (task as Updated).updatedAt;
      if (updatedAt) row.updatedAt = updatedAt;
      if (task.due) {
        row.due = task.due;
        row.hasTime = task.hasTime ?? false;
        const zone = task.timeZone ?? deviceTimeZone;
        row.overdue = !task.isDone && dayKey(new Date(task.due), zone) < dayKey(now, zone);
      }
      if (task.repeats) {
        row.repeats = task.repeats;
        if (task.repeatsEvery) row.repeatsEvery = task.repeatsEvery;
      }
      // Who has spoken about it, and not the trail itself, since
      // 2026-10-05 — the Mac's rule (`MCPServer.listTodos`): `agentNote` is
      // the last thing said and `lastRun` what a series' last day found.
      const trail = task.trail ?? [];
      if (trail.length > 0) row.agents = task.agents ?? [...new Set(trail.map((entry) => entry.agent))];
      if (task.repeats && !task.isDone) {
        const last = lastRun(task, tasks);
        if (last) {
          const run: JSONObject = {};
          if (last.completedAt) run.at = last.completedAt;
          if (last.agentNote) run.note = last.agentNote;
          row.lastRun = run;
        }
      }
      if (task.groupID && groupNames.has(task.groupID)) row.group = groupNames.get(task.groupID)!;
      // The Details field, whole, where somebody wrote in it, and the note
      // only where it says something the details do not — the Mac's rule
      // (`MCPServer.listTodos`, `AgentLaunch.noteWorthSending`). An agent
      // connected here is never started by the Mac's runner, so this row is
      // the only place it can read them. Whole: the page's budget bounds the
      // page, never the field (TRADEOFFS, "A listing answers with a page").
      if (task.details) row.details = task.details;
      // Files agents left with it (`files.ts`): name, type, size and a URL to
      // fetch the bytes with, never the bytes — laid on by the store.
      const files = (task as { files?: JSONObject[] }).files;
      if (files?.length) row.files = files;
      if (
        task.fromNote &&
        !sameWords(task.fromNote, task.title) &&
        !(task.details && sameWords(task.fromNote, task.details))
      ) {
        row.fromNote = task.fromNote;
      }
      // The goal, named on every task that is work toward one — named, not
      // described, for the Mac's reason: the whole goal on every task under
      // it was most of a default listing. A goal says it is one, and carries
      // a plan written for it that the Mac has not written in yet;
      // `list_goals` the rest. No milestones: `goalSummary` says why.
      if (goals.has(task.uuid)) {
        row.isGoal = true;
        const proposal = proposals.get(task.uuid) ?? task.proposal;
        if (proposal) row.proposal = proposal as unknown as JSONObject;
      } else if (task.goalID && goals.has(task.goalID)) {
        const goal = goals.get(task.goalID)!;
        row.goal = { id: shortID(goal.uuid), title: goal.title };
        // What another agent on the goal handed this task — its own work, so
        // on its own row; the rest of the board is `list_goals`'s.
        const board = boards.get(task.goalID);
        const handed = board ? pendingHandoffs(board).filter((entry) => entry.to === task.uuid) : [];
        if (handed.length > 0) {
          row.handedToYou = handed.map((entry) => ({ id: entry.id, at: entry.at, agent: entry.agent, text: entry.text }));
        }
      }
      return row;
    }),
    rows.length,
    offset,
    limit,
    'narrow with query, status, assignedTo, since or goal',
  );
}

/**
 * `Goals.order` without its first key: open before finished, the nearest
 * deadline first, the undated after, the oldest first among equals. The Mac
 * reads the order the person dragged the goals into first; an upload carries
 * no rank, so here the deadline is the whole order.
 */
function goalOrder(a: TaskUpload, b: TaskUpload): number {
  if (a.isDone !== b.isDone) return a.isDone ? 1 : -1;
  return byDay(a, b);
}

/** `Goals.work`'s order: work that repeats first, then by day, the undated last, then the oldest. */
function workOrder(a: TaskUpload, b: TaskUpload): number {
  if (!!a.repeats !== !!b.repeats) return a.repeats ? -1 : 1;
  return byDay(a, b);
}

function byDay(a: TaskUpload, b: TaskUpload): number {
  if (a.due && b.due && a.due !== b.due) return Date.parse(a.due) - Date.parse(b.due);
  if (a.due && !b.due) return -1;
  if (!a.due && b.due) return 1;
  return Date.parse(a.createdAt) - Date.parse(b.createdAt);
}

/**
 * `Goals.agents`: every agent that has said anything on a goal or its work,
 * the most recent first, then the ones named on its open work that have not
 * spoken yet.
 */
function goalAgents(rows: TaskUpload[]): string[] {
  const lastSpoke = new Map<string, number>();
  for (const row of rows) {
    for (const entry of row.trail ?? []) {
      lastSpoke.set(entry.agent, Math.max(lastSpoke.get(entry.agent) ?? -Infinity, Date.parse(entry.at)));
    }
  }
  const names = [...lastSpoke]
    .sort(([a, at], [b, bt]) => (at !== bt ? bt - at : a < b ? -1 : a > b ? 1 : 0))
    .map(([name]) => name);
  for (const row of rows) {
    if (!row.isDone && row.assignedTo && !names.includes(row.assignedTo)) names.push(row.assignedTo);
  }
  return names;
}

/**
 * The goals — `MCPServer.listGoals`. **A line per goal, or one goal whole**,
 * since 2026-10-05: the launch goal alone filled a page, so an agent asking
 * which goals there are read one of seven. A line says how much is open and
 * finished, who is on it, its target and newest reading, and `attention`;
 * with `goal`, that goal whole — its details, every open task toward it with
 * where it stands, its project and what it needs before it starts by itself,
 * the board, a plan still on its way to the Mac, and the `version` a plan is
 * written against. Open goals by default, the nearest deadline first
 * (`goalOrder`). `now` and `timeZone` say which day it is, for a deadline gone.
 */
export function listGoals(
  tasks: TaskUpload[],
  args: GoalListArgs,
  proposals: Map<string, Proposal | Plan> = new Map(),
  boards: Map<string, Board> = new Map(),
  now: Date = new Date(),
  timeZone = 'UTC',
): JSONObject {
  const titles = new Map(tasks.map((task) => [task.uuid, task.title]));
  if (args.goal) {
    // Named the way a write names a task (`MCPServer.task(for:)`).
    const ref = args.goal.trim();
    const hits = tasks.filter((task) => idMatches(ref, task.uuid));
    if (hits.length === 0) return { refusal: `no task with uuid ${ref}` };
    if (hits.length > 1) {
      const which = hits.map((task) => `${task.title} (${task.uuid})`).join('; ');
      return { refusal: `uuid ${ref} is ambiguous — ${hits.length} tasks start with it: ${which}` };
    }
    const goal = hits[0]!;
    if (!isGoal(goal)) return { refusal: `${goal.title} is not a goal. list_goals without goal lists them.` };
    return page(
      'goals',
      rowsFrom([goal], 0, (whole) => wholeGoal(whole, tasks, titles, proposals, boards, now, timeZone)),
      1,
      0,
      PAGE_MOST,
      null,
    );
  }
  const status = args.status ?? 'open';
  const offset = Math.max(0, Math.floor(args.offset ?? 0));
  const goals = tasks
    .filter(isGoal)
    .filter((goal) => (status === 'all' ? true : status === 'done' ? goal.isDone : !goal.isDone))
    .sort(goalOrder);
  return page(
    'goals',
    rowsFrom(goals, offset, (goal) => {
      const row = goalSummary(goal);
      const filed = tasks.filter((task) => task.goalID === goal.uuid && task.uuid !== goal.uuid);
      const open = filed.filter((task) => !task.isDone);
      row.open = open.length;
      row.finished = filed.length - open.length;
      const agents = goalAgents([goal, ...filed]);
      if (agents.length > 0) row.agents = agents;
      // The target and its newest reading, and nothing longer.
      const board = boards.get(goal.uuid);
      if (board) {
        const summary = boardSummary(board);
        if (summary.target) row.target = summary.target;
        if (summary.reading) row.reading = summary.reading;
      }
      const attention = goalAttention(goal, open, now, timeZone);
      if (attention.length > 0) row.attention = attention;
      return row;
    }),
    goals.length,
    offset,
    PAGE_MOST,
    null,
  );
}

/** One goal as `list_goals` with `goal` answers it — `MCPServer.wholeGoal`. */
function wholeGoal(
  goal: TaskUpload,
  tasks: TaskUpload[],
  titles: Map<string, string>,
  proposals: Map<string, Proposal | Plan>,
  boards: Map<string, Board>,
  now: Date,
  timeZone: string,
): JSONObject {
  const row = goalSummary(goal);
  if (goal.details) row.details = goal.details;
  if (goal.project) row.project = goal.project;
  // What `propose_plan` hands back — `GoalProposals.version`.
  row.version = goalVersion(goal, tasks);
  const filed = tasks.filter((task) => task.goalID === goal.uuid && task.uuid !== goal.uuid);
  const work = filed.filter((task) => !task.isDone).sort(workOrder);
  // All of it, for the Mac's reason: a plan is the goal's open work whole,
  // and one read from the first twenty-five would remove the rest. And each
  // task's details, because a plan overwrites them and `goalVersion` hashes
  // them: an agent should not replace words it was never shown.
  row.work = work.map((task) => {
    const line: JSONObject = { id: shortID(task.uuid), title: task.title, status: listedStatus(task.status) };
    if (task.details) line.details = task.details;
    if (task.due) line.due = task.due;
    if (task.repeats) line.repeats = task.repeats;
    if (task.assignedTo) line.assignedTo = task.assignedTo;
    if (task.project) line.project = task.project;
    if (task.agentNote) line.agentNote = task.agentNote;
    const wants = wontStart(task);
    if (wants.length > 0) line.wontStart = `needs ${joinList(wants)}`;
    return line;
  });
  row.finished = filed.length - work.length;
  const agents = goalAgents([goal, ...filed]);
  if (agents.length > 0) row.agents = agents;
  const attention = goalAttention(goal, work, now, timeZone);
  if (attention.length > 0) row.attention = attention;
  const proposal = proposals.get(goal.uuid) ?? goal.proposal;
  if (proposal) row.proposal = proposal as unknown as JSONObject;
  const board = boards.get(goal.uuid);
  if (board) Object.assign(row, { ...boardJSON(board, titles), ...row });
  return row;
}

/**
 * What a repeating task an agent is named on still needs before the Mac
 * starts it by itself — `GoalProposals.wontStart`: a time of day, a
 * directory. Nothing for work that does not repeat, or that names no agent.
 */
export function wontStart(task: TaskUpload): string[] {
  if (task.isDone || !task.repeats || !task.assignedTo) return [];
  const wants: string[] = [];
  if (!task.hasTime) wants.push('a time of day');
  if (!task.project) wants.push('a project directory');
  return wants;
}

/** `GoalProposals.attention`: what about a goal wants a look, a line each. */
export function goalAttention(goal: TaskUpload, open: TaskUpload[], now: Date, timeZone: string): string[] {
  if (goal.isDone) return [];
  const out: string[] = [];
  const zone = goal.timeZone ?? timeZone;
  if (goal.due && dayKey(new Date(goal.due), zone) < dayKey(now, zone)) out.push('past its deadline');
  if (open.length === 0) out.push('no open work');
  const stuck = open.filter((task) => wontStart(task).length > 0).length;
  if (stuck === 1) out.push('1 repeating task will not start by itself');
  else if (stuck > 1) out.push(`${stuck} repeating tasks will not start by themselves`);
  return out;
}

/** "a, b and c" — `ListFormatter` in English. */
function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** `TodoItem.isGoal`: a goal's `goalID` names itself. */
export function isGoal(task: TaskUpload): boolean {
  return !!task.goalID && task.goalID === task.uuid;
}

/**
 * `GoalSummary.json`: the goal as `list_goals` describes it. **No
 * milestones** since 2026-10-01: the apps stopped drawing them and the human asked
 * that agents stop reading and writing them too, so they are neither listed
 * here nor taken by `makePlan`. The criteria still arrive with the goal, and
 * still count in its `goalVersion`, as they do on the Mac.
 */
export function goalSummary(goal: TaskUpload): JSONObject {
  const row: JSONObject = {
    id: shortID(goal.uuid),
    uuid: goal.uuid,
    title: goal.title,
    isDone: goal.isDone,
  };
  if (goal.due) row.due = goal.due;
  // No status: an agent writes none on a goal (`report` refuses it), so one
  // on the row is left over from before, and nothing to act on.
  return row;
}

// MARK: - Writing a plan (`GoalProposals.make`)

const WEEK = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;

/**
 * `Recurrence(rawValue:)` and its canonical `rawValue`, without the intervals
 * of hours no surface sets. Null for anything that is not a rule.
 *
 * Monthly since 2026-09-29: `monthly:15` is a day of the month, 1–31, where
 * the 29th to the 31st land on a shorter month's last day. Bare `monthly` is
 * no rule here, as in `Recurrence(rawValue:)` — it names no day to keep —
 * and `makePlan` resolves it against a due day, as `GoalProposals` does.
 */
export function repeatRule(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'daily' || trimmed === 'weekdays' || trimmed === 'weekends') return trimmed;
  if (trimmed.startsWith('monthly:')) {
    // Swift's `Int(_:)`: digits, with one sign allowed in front.
    const number = trimmed.slice('monthly:'.length).trim();
    if (!/^[+-]?\d+$/.test(number)) return null;
    const day = Number(number);
    return day >= 1 && day <= 31 ? `monthly:${day}` : null;
  }
  if (!trimmed.startsWith('weekly:')) return null;
  const codes = trimmed.slice('weekly:'.length).split(',').map((code) => code.trim().toUpperCase());
  if (codes.length === 0 || codes.some((code) => !(WEEK as readonly string[]).includes(code))) return null;
  const days = WEEK.filter((code) => codes.includes(code));
  if (days.length === 7) return 'daily';
  if (days.join(',') === 'MO,TU,WE,TH,FR') return 'weekdays';
  if (days.join(',') === 'SU,SA') return 'weekends';
  return `weekly:${days.join(',')}`;
}

function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isClock(value: string): boolean {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  return !!match && Number(match[1]) < 24 && Number(match[2]) < 60;
}

export interface PlanArgs {
  version?: string;
  details?: string;
  work?: {
    id?: string;
    title: string;
    details?: string;
    due?: string;
    time?: string;
    repeats?: string;
    agent?: string;
    project?: string;
  }[];
  note?: string;
  due?: string;
  project?: string;
  target?: { name?: string; goal?: number | string; start?: number | string; unit?: string };
}

/** The most tasks one plan carries — `GoalProposals.maxWork`. */
export const MAX_PLAN_WORK = 100;

/** `GoalProposals.fnv1a`: FNV-1a over UTF-8, eight hex digits. */
function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (const byte of utf8.encode(value)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** The open work toward a goal — `Goals.work(toward:)`, unsorted. */
function openWork(goal: TaskUpload, tasks: TaskUpload[]): TaskUpload[] {
  return tasks.filter((task) => task.goalID === goal.uuid && task.uuid !== goal.uuid && !task.isDone);
}

/**
 * `GoalProposals.version(of:among:)`, digit for digit from the same fields in
 * the same order: the goal's details, its milestones and their ticks, and each
 * open task's title, details, due moment to the second, time, repeat and
 * agent — never where an agent says it stands. A plan made here is checked
 * against the Mac's own store when it gets there, so the two must agree.
 */
export function goalVersion(goal: TaskUpload, tasks: TaskUpload[]): string {
  const unit = '\u001f';
  const records = [`D${unit}${goal.details ?? ''}`];
  for (const milestone of goal.criteria ?? []) records.push(['M', milestone.met ? '1' : '0', milestone.text].join(unit));
  const work = openWork(goal, tasks).sort((a, b) => (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0));
  for (const task of work) {
    const due = task.due ? String(Math.floor(Date.parse(task.due) / 1000)) : '';
    records.push(
      ['W', task.uuid, task.title, task.details ?? '', due, task.hasTime ? '1' : '0', task.repeats ?? '', task.assignedTo ?? ''].join(
        unit,
      ),
    );
  }
  return fnv1a(records.join('\u001e'));
}

export const VERSION_MISSING =
  'propose_plan writes the goal whole, against the goal you read: read it with list_goals and pass its "version".';

function stale(goal: TaskUpload): string {
  return (
    `${goal.title} has changed since you read it — the human, or another plan. Nothing was written: ` +
    'read it again with list_goals, and write the plan against what it says now.'
  );
}

/** `GoalProposals.folded`: a title as two tasks are compared. */
function folded(title: string): string {
  return oneLine(title).normalize('NFKC').toLowerCase();
}

/**
 * A plan from `propose_plan`'s arguments, or the sentence saying what to
 * change — `GoalProposals.make`, refusal for refusal: refused whole, never
 * trimmed to what parsed, without the goal's version, and against a goal that
 * moved since it was read. Ids resolve to whole uuids among the goal's open
 * work here, so the Mac is handed exactly the tasks the agent named.
 * Documentation/TRADEOFFS.md, "An agent writes a goal's plan once the person
 * has agreed it".
 */
export function makePlan(
  args: PlanArgs,
  goal: TaskUpload,
  tasks: TaskUpload[],
  agent: string,
  at: string,
): { plan: Plan } | { refusal: string } {
  if (!isGoal(goal)) return { refusal: `${goal.title} is not a goal. propose_plan is for goals — list_goals lists them.` };
  if (goal.isDone) return { refusal: `${goal.title} is finished. Ask the human to reopen it before planning more.` };
  const version = args.version?.trim();
  if (!version) return { refusal: VERSION_MISSING };
  if (version !== goalVersion(goal, tasks)) return { refusal: stale(goal) };
  if (
    args.details === undefined &&
    args.work === undefined &&
    args.due === undefined &&
    args.project === undefined &&
    args.target === undefined
  ) {
    return {
      refusal:
        "Nothing to write: give the details or the work — each whole — or the goal's due, project or target. " +
        'list_goals with the goal shows what it has now.',
    };
  }

  // Empty is "leave them", not "clear them" — `GoalProposals.make`.
  const details = args.details?.trim() || undefined;

  // The goal's own deadline, directory and target — since 2026-10-05.
  let due: string | undefined;
  if (args.due !== undefined) {
    due = args.due.trim();
    if (due && !isDay(due)) return { refusal: 'due is the goal\'s deadline, YYYY-MM-DD, or "" to take it off' };
  }
  let project: string | undefined;
  if (args.project !== undefined) {
    const made = directory(args.project, 'project');
    if ('refusal' in made) return made;
    project = made.path;
  }
  let target: Plan['target'];
  if (args.target !== undefined) {
    const made = planTarget(args.target);
    if ('refusal' in made) return made;
    target = made.target;
  }

  let work: PlanWork[] | undefined;
  if (args.work !== undefined) {
    if (args.work.length > MAX_PLAN_WORK) return { refusal: `at most ${MAX_PLAN_WORK} tasks in one plan` };
    const open = openWork(goal, tasks);
    // An empty list takes every open task off at once; leaving work out
    // leaves it — `GoalProposals.make`, Documentation/SECURITY-FINDINGS.md.
    if (args.work.length === 0 && open.length > 0) {
      return {
        refusal:
          `work is empty, which would remove all ${open.length} open tasks toward ${goal.title}. ` +
          'List the tasks that stay, or leave work out to leave the work as it is.',
      };
    }
    const named = new Set<string>();
    work = [];
    for (const [index, raw] of args.work.entries()) {
      const made = planWork(raw, index, open);
      if ('refusal' in made) return made;
      if (made.work.id) {
        if (named.has(made.work.id)) return { refusal: `work[${index}] names a task an earlier line already names: each task once` };
        named.add(made.work.id);
      }
      work.push(made.work);
    }
    // A task restated without its id, under the words of one the plan does
    // not otherwise name, is that task.
    for (const item of work) {
      if (item.id) continue;
      const same = open.find((task) => !named.has(task.uuid) && folded(task.title) === folded(item.title));
      if (same) {
        item.id = same.uuid;
        named.add(same.uuid);
      }
    }
  }

  const note = args.note === undefined ? '' : oneLine(args.note);
  return {
    plan: {
      agent,
      at,
      version,
      ...(note ? { note } : {}),
      ...(details !== undefined ? { details } : {}),
      ...(work !== undefined ? { work } : {}),
      ...(due !== undefined ? { due } : {}),
      ...(project !== undefined ? { project } : {}),
      ...(target !== undefined ? { target } : {}),
    },
  };
}

/** `GoalProposals.maxPath`: the upload's cap on a directory. */
export const MAX_PATH = 1000;

/**
 * A directory as a plan names one — `GoalProposals.directory`: a whole path,
 * or "" to clear it. Not `~`, which would be whichever Mac wrote the plan.
 */
function directory(raw: string, which: string): { path: string } | { refusal: string } {
  const text = raw.trim();
  if (text && !text.startsWith('/')) {
    return {
      refusal:
        `${which} is a directory's whole path, starting with / — not "${text}". ` +
        'list_todos shows the paths the list already uses, on each task\'s "project".',
    };
  }
  if ([...text].length > MAX_PATH) return { refusal: `${which} is longer than ${MAX_PATH} characters` };
  let path = text;
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return { path };
}

/** A number as `report_reading` takes one — `GoalProposals.target`. */
function planNumber(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.replace(/,/g, '')) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/** The goal's target from a plan — `GoalProposals.target`. */
function planTarget(raw: NonNullable<PlanArgs['target']>): { target: NonNullable<Plan['target']> } | { refusal: string } {
  const name = oneLine(raw.name ?? '');
  if (!name) return { target: { name: '' } };
  if ([...name].length > 500) return { refusal: "target's name is longer than 500 characters" };
  const goal = planNumber(raw.goal);
  if (goal === null) return { refusal: 'target needs goal: the number to reach, as a number' };
  const start = raw.start === undefined || raw.start === null ? undefined : planNumber(raw.start);
  if (start === null) return { refusal: "target's start is a number, where it stood when the goal was set" };
  const unit = raw.unit === undefined ? '' : oneLine(raw.unit);
  return { target: { name, goal, ...(start !== undefined ? { start } : {}), ...(unit ? { unit } : {}) } };
}

/**
 * One line of `work` — `GoalProposals.work(_:at:open:named:)`. `label` is
 * what a refusal calls the line: `add_task` reads its task here too, with
 * nothing open to name, so the two tools refuse the same things alike.
 */
function planWork(
  raw: NonNullable<PlanArgs['work']>[number],
  index: number,
  open: TaskUpload[],
  label?: string,
): { work: PlanWork } | { refusal: string } {
  const which = label ?? `work[${index}]`;
  const title = oneLine(raw.title ?? '');
  if (!title) return { refusal: `${which} needs a title` };
  if (title.length > 500) return { refusal: `${which}'s title is longer than 500 characters` };
  const item: PlanWork = { title };
  let task: TaskUpload | undefined;
  const ref = raw.id?.trim();
  if (ref) {
    const hits = [...new Set(open.filter((candidate) => idMatches(ref, candidate.uuid)).map((candidate) => candidate.uuid))];
    if (hits.length !== 1) {
      return {
        refusal:
          `${which}'s id ${ref} is not open work toward this goal. Finished work stays as it is, ` +
          "so leave it out; list_goals lists the open work and each task's id.",
      };
    }
    item.id = hits[0]!;
    task = open.find((candidate) => candidate.uuid === item.id);
  }
  // On a task the goal has, "" clears a field; on a new one it is nothing.
  const given = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    return trimmed === '' && !task ? undefined : trimmed;
  };
  const workDetails = given(raw.details);
  if (workDetails !== undefined) item.details = workDetails;
  const due = given(raw.due);
  if (due !== undefined) {
    if (due && !isDay(due)) return { refusal: `${which}'s due is a day, YYYY-MM-DD — not "${due}"` };
    item.due = due;
  }
  const time = given(raw.time);
  if (time !== undefined) {
    if (time && !isClock(time)) return { refusal: `${which}'s time is HH:MM on a 24-hour clock — not "${time}"` };
    item.time = time;
  }
  const repeats = given(raw.repeats);
  if (repeats !== undefined) {
    if (repeats === '') {
      item.repeats = '';
    } else {
      // Bare `monthly` is the date of the due day given beside it.
      const bareMonthly = repeats.toLowerCase() === 'monthly';
      if (bareMonthly && !item.due) {
        return {
          refusal:
            `${which} repeats monthly with no due day to take the date from: ` +
            `say which day, monthly:15, or give it a due day.`,
        };
      }
      const rule = bareMonthly && item.due ? `monthly:${Number(item.due.slice(8, 10))}` : repeatRule(repeats);
      if (!rule) {
        return {
          refusal:
            `${which}'s repeats is daily, weekdays, weekends, weekly:MO,WE,FR or monthly:15 — ` +
            `the day of the month, and the 29th to the 31st land on a shorter month's last day. Not "${repeats}".`,
        };
      }
      item.repeats = rule;
    }
  }
  // The schedule the task would have: what is given, over what it has.
  const hasDay = item.due !== undefined ? item.due !== '' : !!task?.due;
  const repeating = item.repeats !== undefined ? item.repeats !== '' : !!task?.repeats;
  const hasTime = item.time !== undefined ? item.time !== '' : !!task?.hasTime;
  if (hasTime && !hasDay && !repeating) return { refusal: `${which} has a time and no day: give it a due day or a repeat` };
  // `AgentLog.name`'s spelling, for the Mac's reason: a check-in named for
  // "Claude Code" has to be the `claude-code` the scheduler can start.
  const named = given(raw.agent);
  if (named !== undefined) item.agent = named === '' ? '' : agentName(named);
  // Where it runs; without one, where the goal's work runs (the Mac's write).
  if (raw.project !== undefined) {
    const made = directory(raw.project, `${which}'s project`);
    if ('refusal' in made) return made;
    if (made.path || task) item.project = made.path;
  }
  return { work: item };
}

// MARK: - Adding a task (`AgentAddition` on the devices)

/**
 * A task an agent added here (`add_task`, 2026-10-02), waiting for the first
 * device to sync to write it — `AgentAddition`, key for key. Straight into
 * the list as the person's own: no status, nobody assigned, signed with one
 * `added` line in its trail. The uuid is minted here, so the id the agent is
 * answered with is the task's id on every device, and a delivery that comes
 * round twice finds it already written.
 */
export const Addition = z.object({
  uuid: text(64).min(1),
  title: text(500),
  details: text(10000).optional(),
  /** `yyyy-MM-dd`. */
  due: text(10).optional(),
  /** `HH:mm`, 24-hour. */
  time: text(5).optional(),
  /** `Recurrence.rawValue`, never an interval of hours. */
  repeats: text(40).optional(),
  agent: text(100),
  note: text(2000).optional(),
  at: isoDate,
});
export type Addition = z.infer<typeof Addition>;

/** An addition on its way to the device that writes it, with its queue id. */
export type DeliveredAddition = Addition & { id: number };

export interface AdditionArgs {
  title: string;
  details?: string;
  due?: string;
  time?: string;
  repeats?: string;
  note?: string;
  /** The agent it is for, as the trail spells a name — laid on as an `Assignment`, not part of the addition. */
  assignTo?: string;
}

/** The trail's word for an addition line — `AgentLog.additionWord`. */
export const ADDITION_WORD = 'added';

/**
 * A task from `add_task`'s arguments, or the sentence saying what to change —
 * read the way a plan's new task is (`planWork`), refused whole.
 */
export function makeAddition(
  args: AdditionArgs,
  agent: string,
  at: string,
  uuid: string,
): { addition: Addition } | { refusal: string } {
  const made = planWork(
    { title: args.title, details: args.details, due: args.due, time: args.time, repeats: args.repeats },
    0,
    [],
    'add_task',
  );
  if ('refusal' in made) return made;
  const { work } = made;
  const note = args.note === undefined ? '' : oneLine(args.note);
  return {
    addition: {
      uuid,
      title: work.title,
      ...(work.details ? { details: work.details } : {}),
      ...(work.due ? { due: work.due } : {}),
      ...(work.time ? { time: work.time } : {}),
      ...(work.repeats ? { repeats: work.repeats } : {}),
      agent,
      ...(note ? { note } : {}),
      at,
    },
  };
}

// MARK: - A task for another agent (`add_task`'s `assignTo`)

/**
 * Which agent a task is for, named by the agent that added it — `assignTo`, 2026-10-07:
 * the person tells one agent "do A, and give it to Grok", and Grok, which
 * reads `list_todos` with `assignedTo: "me"` on its own schedule, finds it.
 * Kept here until a device applies it to `assignedAgentRaw`, and laid over
 * the copy for every agent that reads in the meantime (`overlayAssignments`).
 *
 * **Against the assignee the agent saw.** `from` is who the task was for when
 * the call was made, and the assignment holds only while that is still so: a
 * person who names somebody else in the app after it wins, here and on the
 * device that applies it — `propose_plan`'s version, for its reason.
 */
export interface Assignment {
  id: number;
  taskUUID: string;
  /** The agent the task is now for, as the trail spells a name; "" for nobody. */
  to: string;
  /** Who it was for when the call was made; "" for nobody. */
  from: string;
  /** Who assigned it. */
  agent: string;
  /** The one line the assigning agent gave — what the work is, or why. */
  note: string | null;
  at: string;
}

/**
 * How long an agent's `in_progress` keeps a task its own (`workingAgent`):
 * long enough for a run that reports as it goes, short enough that an agent
 * that took a task and died does not hold it for ever.
 */
export const CLAIM_HOLDS_MS = 24 * 60 * 60 * 1000;

/**
 * When this server last saw a task change, by its own clock: the device's
 * row rewritten, or a report, assignment or addition made here. What
 * `list_todos(since:)` compares, and never the devices' clocks.
 */
export type Updated = { updatedAt?: string };

/** The later of two moments; either may be missing. */
export function later(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/** A task with pending assignments laid over it, oldest first — each only while its `from` still holds. */
export function overlayAssignments(task: TaskUpload, assignments: Assignment[]): TaskUpload & Updated & { assignedBy?: JSONObject } {
  let next: TaskUpload & Updated & { assignedBy?: JSONObject } = task;
  for (const assignment of assignments) {
    if ((next.assignedTo ?? '') !== assignment.from) continue;
    next = { ...next };
    if (assignment.to) next.assignedTo = assignment.to;
    else delete next.assignedTo;
    next.updatedAt = later((next as Updated).updatedAt, assignment.at);
    next.assignedBy = {
      agent: assignment.agent,
      at: assignment.at,
      ...(assignment.note ? { note: assignment.note } : {}),
    };
  }
  return next;
}

/**
 * The agent working on a task right now, or nothing: the task is
 * `in_progress`, the newest line of its trail says so and names who, and that
 * was within `CLAIM_HOLDS_MS`. What makes a claim hold — `report` refuses
 * `in_progress` from anybody else while it is so.
 */
export function workingAgent(task: TaskUpload, now: number): string | undefined {
  if (storedStatus(task.status) !== 'in_progress') return undefined;
  const last = [...(task.trail ?? [])].reverse().find((entry) => entry.status !== ADDITION_WORD);
  if (!last || last.status !== 'in_progress') return undefined;
  const since = Date.parse(task.agentStatusAt ?? last.at);
  if (Number.isFinite(since) && now - since > CLAIM_HOLDS_MS) return undefined;
  // **The claim goes with the task** (2026-10-07): an agent that handed it on
  // — "fix the opening", in_progress, to grok — holds it no longer, and the
  // agent it is now for takes it.
  if (task.assignedTo && task.assignedTo !== last.agent) return undefined;
  return last.agent;
}

/** How far `zone` is ahead of UTC at `at`, in milliseconds. */
function zoneOffset(at: number, zone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(at));
    const part = (type: string) => Number(parts.find((piece) => piece.type === type)?.value ?? 0);
    return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second')) - at;
  } catch {
    return 0;
  }
}

/**
 * An addition still on its way, as the task the device will upload once it
 * has written it — so an agent that adds and then lists sees what it added,
 * the way a pending report is laid over its task (`overlay`). Its day is read
 * in the zone of the device that synced last, the one most likely to write it.
 * A repeat with no day names no day until a device has worked out its first.
 */
export function additionRow(addition: Addition, deviceTimeZone: string): TaskUpload & Updated {
  let due: string | undefined;
  if (addition.due) {
    const [year, month, day] = addition.due.split('-').map(Number) as [number, number, number];
    const [hour, minute] = addition.time ? (addition.time.split(':').map(Number) as [number, number]) : [0, 0];
    const wall = Date.UTC(year, month - 1, day, hour, minute);
    due = new Date(wall - zoneOffset(wall, deviceTimeZone)).toISOString();
  }
  return {
    uuid: addition.uuid,
    title: addition.title,
    isDone: false,
    createdAt: addition.at,
    updatedAt: addition.at,
    ...(due ? { due, hasTime: !!addition.time, timeZone: deviceTimeZone } : {}),
    ...(addition.repeats ? { repeats: addition.repeats } : {}),
    // Open: nobody has said anything about it, which is stored as nothing.
    status: '',
    trail: [{ at: addition.at, agent: addition.agent, status: ADDITION_WORD, said: addition.note ?? '' }],
    agents: [addition.agent],
    ...(addition.details ? { details: addition.details } : {}),
  };
}

// MARK: - Merging a board (`GoalBoard.merged`)

/** The most of each kind a board keeps, the newest — `GoalBoard.keep`. */
export const BOARD_KEEP: Record<BoardKind, number> = { finding: 200, reading: 200, handoff: 100 };
/** The most ids a board remembers as taken off, or as given — `GoalBoard.keepMarks`. */
export const BOARD_KEEP_MARKS = 500;

const ms = (at: string) => Date.parse(at);

export function blankBoard(goalUUID: string): Board {
  return { goalUUID, entries: [], removed: {}, taken: {} };
}

/**
 * Two copies of one board as one, **the same answer in either order** —
 * `GoalBoard.merged`, rule for rule, so the Macs and this server converge:
 * entries by id, marks by id with the earlier moment, and the target and the
 * rules the newer of two (on an exact tie, the one already held).
 */
export function mergeBoards(held: Board, incoming: Board): Board {
  const newer = <T extends { at: string }>(a: T | null | undefined, b: T | null | undefined): T | undefined => {
    if (!a) return b ?? undefined;
    if (!b) return a;
    return ms(b.at) > ms(a.at) ? b : a;
  };
  const removed = mergeMarks(held.removed, incoming.removed);
  const taken = mergeMarks(held.taken, incoming.taken);
  const byID = new Map<string, BoardEntry>();
  for (const entry of [...held.entries, ...incoming.entries]) if (!byID.has(entry.id)) byID.set(entry.id, entry);
  const out: Board = {
    goalUUID: held.goalUUID,
    entries: trimEntries([...byID.values()].filter((entry) => removed[entry.id] === undefined)),
    removed,
    taken,
  };
  const target = newer(held.target, incoming.target);
  if (target) out.target = target;
  const rules = newer(held.rules, incoming.rules);
  if (rules) out.rules = rules;
  return out;
}

function mergeMarks(a: Record<string, string>, b: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...a };
  for (const [id, at] of Object.entries(b)) {
    const had = out[id];
    out[id] = had === undefined || ms(at) < ms(had) ? at : had;
  }
  const ids = Object.keys(out);
  if (ids.length <= BOARD_KEEP_MARKS) return out;
  const kept = ids
    .sort((x, y) => (ms(out[x]!) !== ms(out[y]!) ? ms(out[y]!) - ms(out[x]!) : x < y ? 1 : x > y ? -1 : 0))
    .slice(0, BOARD_KEEP_MARKS);
  return Object.fromEntries(kept.map((id) => [id, out[id]!]));
}

/** Oldest first, and no more of each kind than `BOARD_KEEP` — the newest by moment, then by id. */
export function trimEntries(entries: BoardEntry[]): BoardEntry[] {
  const ordered = [...entries].sort((a, b) => (ms(a.at) !== ms(b.at) ? ms(a.at) - ms(b.at) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const left = { ...BOARD_KEEP };
  const kept: BoardEntry[] = [];
  for (const entry of ordered.reverse()) {
    if (left[entry.kind] <= 0) continue;
    left[entry.kind] -= 1;
    kept.push(entry);
  }
  return kept.reverse();
}

/** One board, in one spelling: what is stored, and what two copies are compared by. */
export function canonicalBoard(board: Board): string {
  const sorted = (record: Record<string, string>) =>
    Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]!]));
  return JSON.stringify({
    goalUUID: board.goalUUID,
    ...(board.target ? { target: board.target } : {}),
    ...(board.rules ? { rules: board.rules } : {}),
    entries: board.entries,
    removed: sorted(board.removed),
    taken: sorted(board.taken),
  });
}

// MARK: - Reading a board (`GoalBoard.json`)

function live(board: Board): BoardEntry[] {
  return board.entries.filter((entry) => board.removed[entry.id] === undefined);
}

export function pendingHandoffs(board: Board): BoardEntry[] {
  return live(board).filter((entry) => entry.kind === 'handoff' && board.taken[entry.id] === undefined);
}

/** `GoalBoard.summaryJSON`: the target, its newest reading, and the rules. */
export function boardSummary(board: Board): JSONObject {
  const row: JSONObject = {};
  const target = board.target?.value;
  if (target) {
    const out: JSONObject = { name: target.name, goal: target.goal };
    if (target.start !== undefined && target.start !== null) out.start = target.start;
    if (target.unit) out.unit = target.unit;
    row.target = out;
    const reading = [...live(board)].reverse().find((entry) => entry.kind === 'reading');
    if (reading && typeof reading.value === 'number') {
      const read: JSONObject = { value: reading.value, at: reading.at, agent: reading.agent };
      if (reading.source) read.source = reading.source;
      if (reading.text) read.note = reading.text;
      row.reading = read;
    }
  }
  const rules = board.rules?.value;
  if (rules && (rules.own.trim() || rules.ask.trim() || rules.never.trim())) {
    row.rules = { own: rules.own, ask: rules.ask, never: rules.never };
  }
  return row;
}

/** `GoalBoard.json`: a goal's own row — the summary, the newest findings, and the handoffs no run has taken. */
export function boardJSON(board: Board, titles: Map<string, string>, limit = 10): JSONObject {
  const row = boardSummary(board);
  const findings = live(board)
    .filter((entry) => entry.kind === 'finding')
    .reverse()
    .slice(0, limit);
  if (findings.length > 0) {
    row.findings = findings.map((entry) => {
      const out: JSONObject = { id: entry.id, at: entry.at, agent: entry.agent, text: entry.text };
      if (entry.source) out.source = entry.source;
      return out;
    });
  }
  const handoffs = pendingHandoffs(board);
  if (handoffs.length > 0) {
    row.handoffs = handoffs.map((entry) => {
      const out: JSONObject = { id: entry.id, at: entry.at, agent: entry.agent, text: entry.text };
      if (entry.to) {
        out.to = shortID(entry.to);
        const title = titles.get(entry.to);
        if (title !== undefined) out.toTitle = title;
      }
      return out;
    });
  }
  return row;
}

// MARK: - Writing to a board (`GoalBoards.finding` / `.reading` / `.handoff`)

export const MAX_FINDING = 1000;
export const MAX_HANDOFF = 2000;
export const MAX_SOURCE = 500;

function boardRefusal(goal: TaskUpload, tool: string): string | null {
  if (!isGoal(goal)) {
    return `${goal.title} is under no goal. ${tool} is for a goal and the work toward it — list_todos marks one with isGoal.`;
  }
  if (goal.isDone) return `${goal.title} is finished. Ask the human to reopen it first.`;
  return null;
}

export function makeFinding(
  args: { text?: string; source?: string },
  goal: TaskUpload,
  agent: string,
  at: string,
  id: string,
): { entry: BoardEntry } | { refusal: string } {
  const refused = boardRefusal(goal, 'add_finding');
  if (refused) return { refusal: refused };
  const line = oneLine(args.text ?? '');
  if (!line) return { refusal: 'add_finding needs text: the finding, in one line' };
  if ([...line].length > MAX_FINDING) return { refusal: `The finding is ${[...line].length} characters; keep it under ${MAX_FINDING}.` };
  const source = oneLine(args.source ?? '');
  if ([...source].length > MAX_SOURCE) return { refusal: `source is longer than ${MAX_SOURCE} characters` };
  return { entry: { id, kind: 'finding', agent, at, text: line, ...(source ? { source } : {}) } };
}

export function makeReading(
  args: { value?: number; source?: string; note?: string },
  goal: TaskUpload,
  board: Board,
  agent: string,
  at: string,
  id: string,
): { entry: BoardEntry } | { refusal: string } {
  const refused = boardRefusal(goal, 'report_reading');
  if (refused) return { refusal: refused };
  const target = board.target?.value;
  if (!target) {
    return {
      refusal:
        `${goal.title} has no target to read. The human sets one on the goal's page in Offhand, or agrees ` +
        "one with you for propose_plan's target; " +
        'until then, put the number in add_finding.',
    };
  }
  if (typeof args.value !== 'number' || !Number.isFinite(args.value)) {
    return { refusal: `report_reading needs value: the number of ${target.name} now, as a number` };
  }
  const source = oneLine(args.source ?? '');
  if (!source) return { refusal: 'report_reading needs source: where the number was read — a reading nobody can check is not one' };
  if ([...source].length > MAX_SOURCE) return { refusal: `source is longer than ${MAX_SOURCE} characters` };
  const note = oneLine(args.note ?? '');
  if ([...note].length > MAX_FINDING) return { refusal: `note is longer than ${MAX_FINDING} characters` };
  return { entry: { id, kind: 'reading', agent, at, text: note, value: args.value, source } };
}

export function makeHandoff(
  args: { text?: string },
  task: TaskUpload,
  goal: TaskUpload | undefined,
  agent: string,
  at: string,
  id: string,
): { entry: BoardEntry } | { refusal: string } {
  if (isGoal(task)) return { refusal: `${task.title} is the goal itself. hand_off goes to a task toward it — list_todos shows which.` };
  if (!goal) return { refusal: `${task.title} is under no goal. hand_off is between work toward one goal.` };
  const refused = boardRefusal(goal, 'hand_off');
  if (refused) return { refusal: refused };
  if (task.isDone) return { refusal: `${task.title} is finished. Hand the work to an open task toward ${goal.title}.` };
  const line = oneLine(args.text ?? '');
  if (!line) return { refusal: 'hand_off needs text: the work, in a line or two' };
  if ([...line].length > MAX_HANDOFF) return { refusal: `The handoff is ${[...line].length} characters; keep it under ${MAX_HANDOFF}.` };
  return { entry: { id, kind: 'handoff', agent, at, text: line, to: task.uuid } };
}

// MARK: - Reading the notes

export interface NoteRow {
  uuid: string;
  createdAt: string;
  transcript: string;
  summary: string | null;
}

/** `NoteSearch.excerpt`: the words around the hit, with ellipses where it continues. */
export function excerpt(textValue: string, hit: number, length: number, radius = 60): string {
  const characters = [...textValue];
  const start = Math.max(0, Math.min(hit - radius, Math.max(0, characters.length - 2 * radius)));
  const clipped = characters.slice(start, start + 2 * radius + length).join('');
  const leading = start > 0 ? '…' : '';
  const trailing = start + [...clipped].length < characters.length ? '…' : '';
  return leading + clipped + trailing;
}

export function searchNotes(
  notes: NoteRow[],
  query: string,
  limitArg: number | undefined,
  offsetArg?: number,
): JSONObject {
  // Clamped for the reasons `listTodos` gives: `query: "a"` with
  // `limit: 2000` is how an agent asks for every note.
  const limit = Math.min(PAGE_MOST, Math.max(0, Math.floor(limitArg ?? 20)));
  const offset = Math.max(0, Math.floor(offsetArg ?? 0));
  const needle = fold(query.trim());
  const matches: { note: NoteRow; excerpt: string }[] = [];
  if (needle) {
    for (const note of [...notes].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
      const folded = fold(note.transcript);
      const index = folded.indexOf(needle);
      if (index >= 0) {
        // Offsets measured on the folded text, applied to the original — the
        // app's own approximation, for the reason it gives.
        const hit = [...folded.slice(0, index)].length;
        matches.push({ note, excerpt: excerpt(note.transcript, hit, [...needle].length) });
      } else if (note.summary && fold(note.summary).includes(needle)) {
        matches.push({ note, excerpt: note.summary });
      }
    }
  }
  return page(
    'notes',
    rowsFrom(matches, offset, ({ note, excerpt: words }) => {
      const row: JSONObject = {
        uuid: note.uuid,
        date: note.createdAt,
        excerpt: words,
        note: note.transcript,
      };
      if (note.summary) row.summary = note.summary;
      return row;
    }),
    matches.length,
    offset,
    limit,
    'search for something narrower',
  );
}
