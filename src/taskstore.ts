// The list agents share, and everything they do with it: tasks, reports,
// hand-overs, goals' boards, the agents' names, the webhooks and MCP Events
// that wake them, and the files they leave — one Durable Object per list.
//
// **The open half of Offhand Cloud.** `UserStore` (store.ts) extends this
// with what only offhandapp.com has — accounts and sign-in, the apps' sync,
// Pro and transcription — and a self-hosted server (selfhost.ts) runs this
// class alone. Nothing here may import from the account half: the boundary
// is checked in the Offhand repository by `scripts/selfhost-check.mjs`.
// `Documentation/TRADEOFFS.md`,
// "Offhand Cloud's list half is open source, and its account half is not".
// One account's data: a Durable Object per person, with its own SQLite.
//
// **One object per account rather than one database for everyone**, so no
// query can ever reach across people — there is no `WHERE user_id = ?` to
// forget, because another person's rows are in another object — and so
// deleting an account is deleting one object's storage.
//
// **One copy per device, read as one list.** An iPhone and a Mac signed in to
// the same account each upload what they hold, into rows of their own. With
// iCloud sync on the two hold the same list a few seconds apart, and each
// device's daily full upload used to delete whatever the other had and it did
// not yet — a task made on the phone vanished from agents until the Mac's
// copy of it arrived through iCloud. Kept apart, a device can only ever
// replace or remove its own rows, and a reading takes each task from whichever
// device last *changed* it: a row is rewritten, and its `changed_at` moved,
// only when its content differs from what that device last sent.

import { DurableObject } from 'cloudflare:workers';
import { timingSafeEqual } from './http';
import type { Env } from './config';
import {
  DONE_TASK_FILE_MS,
  fileKey,
  filesEnabled,
  GONE_TASK_FILE_MS,
  MAX_ACCOUNT_FILE_BYTES,
  MAX_FILES_PER_TASK,
  megabytes,
  PENDING_FILE_MS,
  signedFileURL,
  UPLOAD_URL_MS,
  type FileDeclared,
  type FileUpload,
} from './files';
import {
  checkReceiver,
  MAX_WAKES_PER_HOUR,
  seal,
  unseal,
  WAKE_TIMEOUT_MS,
  wakeRequest,
  type ReceiverArgs,
  type ReceiverKind,
  type ReceiverRow,
} from './wakes';
import { checkAddress, inMailWords, mailDomainAllowed, mailOn, newMailSecret, NOT_RECORDED, replyAddress, sendAgentMail, sendAgentNotice, sendAgentWelcome, type ReplyStatus } from './mail';
import {
  CALLBACK_ENDPOINT_ERROR,
  checkCallback,
  grantedUntil,
  newEventID,
  newSubscriptionID,
  ROTATION_MS,
  secretBytes,
  signedPost,
  TASK_ASSIGNED,
  verifyCallback,
} from './events';
import {
  MAX_DEVICES_PER_ACCOUNT,
  MAX_EVENT_SUBSCRIPTIONS,
  MAX_GROUP_ROWS_PER_DEVICE,
  MAX_NOTE_ROWS_PER_DEVICE,
  MAX_AGENT_TASKS,
  MAX_PENDING_ADDITIONS,
  MAX_TASK_ROWS_PER_DEVICE,
  StoreLimitError,
} from './limits';
import {
  additionRow,
  agentName,
  blankBoard,
  canonicalBoard,
  handedBy,
  idMatches,
  isGoal,
  later,
  listGoals,
  listTodos,
  makeAddition,
  makeFinding,
  makeHandoff,
  makePlan,
  makeReading,
  mayFinish,
  mergeBoards,
  oneLine,
  overlay,
  overlayAssignments,
  pendingHandoffs,
  pageText,
  searchNotes,
  shortID,
  workingAgent,
  type Addition,
  type AdditionArgs,
  type AgentReportable,
  type Assignment,
  type Board,
  type BoardEntry,
  type DeliveredAddition,
  type GoalListArgs,
  type GroupRow,
  type GroupUpload,
  type JSONObject,
  type ListArgs,
  type NoteRow,
  type NoteUpload,
  type Plan,
  type PlanArgs,
  type Proposal,
  type Report,
  type SyncRequest,
  type TaskUpload,
  type Updated,
} from './model';
import type { AgentFacts } from './notes';
import { CHECK_HINT, FINISH_HINT, NOTHING_WAKES } from './prompt';

/**
 * A plan on its way to the Mac that will draw it: its id and its goal — a
 * whole `Plan`, or an adding `Proposal` queued before 2026-09-30.
 */
export type DeliveredProposal = (Proposal | Plan) & {
  id: number;
  goalUUID: string;
};

/** Either the line as it now stands on the goal's board, or why nothing was recorded. */
export interface BoardOutcome {
  goal?: { uuid: string; id: string; title: string };
  to?: { uuid: string; id: string; title: string; assignedTo?: string };
  entry?: BoardEntry;
  refusal?: string;
}

/** Either the task as it will be written, or why nothing was recorded. */
export interface AdditionOutcome {
  addition?: Addition & { assignedTo?: string };
  /** What the store knows of the calling agent, for the notes its answer carries (`UserStore.agentFacts`). */
  facts?: AgentFacts;
  /** Whether a device syncs this account, and so writes the task into its list (`hasDevice`). */
  synced?: boolean;
  /** The files named with it, each with the URL to upload it to (`files.ts`). */
  files?: FileUpload[];
  refusal?: string;
}

/** A file kept with a task, as a listing or the export shows it (`files.ts`). */
export interface FileRow {
  id: string;
  task: string;
  name: string;
  type: string;
  size: number;
  by: string;
  at: string;
  /** Until the bytes are in: the agent that named it has not uploaded it yet. */
  uploading?: true;
  sha256?: string;
  /** A download URL, good for an hour, where the listing is for an agent that may read. */
  url?: string;
}

/** Who to wake once a task's files are all in, and with what (`UserStore.wake`). */
export interface FileWake {
  to: string;
  title: string;
  note?: string;
  by: string;
}

/** Either the plan as it now waits, or why nothing was recorded. */
export interface ProposalOutcome {
  goal?: { uuid: string; id: string; title: string };
  plan?: Plan;
  refusal?: string;
}

/** An MCP Events subscription as it is listed back: never its callback's path or secret. */
export interface EventSubscriptionRow {
  id: string;
  name: string;
  agent: string;
  host: string;
  clientName?: string;
  createdAt: string;
  refreshBefore: string;
}

export interface ReportedTask {
  uuid: string;
  id: string;
  /** Absent for a connection that may not read the list. */
  title?: string;
  status: string;
  isDone: boolean;
  note?: string;
  agent: string;
}

/** Either the task as it now reads, or why nothing was recorded. */
export interface ReportOutcome {
  task?: ReportedTask;
  /** What the store knows of the calling agent, for the notes its answer carries (`UserStore.agentFacts`). */
  facts?: AgentFacts;
  /** Whether a device syncs this account, and so takes the report (`hasDevice`). */
  synced?: boolean;
  /** The agent the task was handed on to with the report (`assignTo`). */
  handedTo?: string;
  refusal?: string;
}

/**
 * Who is writing or asking for "me": a name the agent gave (`agent`, on
 * behalf of something else), or itself — the OAuth client it connected as,
 * and the name its token carries. `UserStore.nameOf` says which name that is.
 */
export type Caller = string | { clientID?: string; token: string };

/** The tools an agent's app last listed, when they are not the ones served now: their shape as JSON (`tools.ts`), and when. */
export interface ToolsHeld {
  shape: string;
  at: string;
}

export type CopyTable = 'tasks' | 'notes' | 'task_groups';

export const iso = (ms: number) => new Date(ms).toISOString();

/** The OAuth client a call came from, to hold a name by — never the handler's stand-in for a missing one. */
export const aliasClient = (caller: Caller): string | undefined => {
  const client = typeof caller === 'object' ? caller.clientID : undefined;
  return client && client !== 'unknown' ? client : undefined;
};
/** An `assignments` row as the `Assignment` it holds. */
export const assignmentFrom = (row: { id: number; task_uuid: string; data: string; at: number }): Assignment => {
  const data = JSON.parse(row.data) as { to: string; from: string; agent: string; note: string | null };
  return { id: row.id, taskUUID: row.task_uuid, to: data.to, from: data.from, agent: data.agent, note: data.note, at: iso(row.at) };
};
/** `JournalEntry.belongsInNotes`, on an uploaded row: a missing `keeps` means keep. */
export const shownInNotes = (data: string) => (JSON.parse(data) as NoteUpload).keeps !== false;
export const SCHEMA = '2';
/** Where `copyCounts` keeps its answer. */
export const COUNTS_KEY = 'list_counts';
/** How long a device has a report to itself before another may take it. */
export const LEASE_MS = 2 * 60 * 1000;
/** The alarm's pace: retention wants a day's grain, not a request's. */
export const RETENTION_TICK_MS = 24 * 60 * 60 * 1000;
/** `last_agent_at` is written at most this often, to spare a write per call. */
export const AGENT_MARK_MS = 60 * 60 * 1000;
/** How long a name just handed to an agent holds against others, whether or not its grant is listed yet — `namesTaken`. */
export const NAME_HELD_MS = 10 * 60 * 1000;
/** How long a grant the consent page just made is read by its id, whether or not it is listed yet — `recentGrants`. */
export const GRANT_RECENT_MS = 10 * 60 * 1000;
/** How long a lapsed MCP Events subscription is kept, for `wake` to say when it ended — `subscribeEvent`. */
export const SUBSCRIPTION_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

/** A grant the consent page made, by its id: `TaskStore.recentGrants`. */
export interface RecentGrant {
  grantID: string;
  clientID: string;
  /** When the consent page made it, in milliseconds. */
  at: number;
}

/**
 * **Rows read are the budget.** Cloudflare counts every row a statement
 * scans. The Workers Free plan allowed five million a day for the whole
 * account, after which every request to every object failed until midnight
 * UTC; Workers Paid, the account's plan since 2026-10-01 (`Cloud/PUBLIC.md`,
 * H6), bills them by the month instead, which a scan per poll would still
 * run up. An open app syncs every minute to collect agents' reports, so what a
 * sync that changes nothing reads is paid 1 440 times a day per device: on
 * 2026-09-30 one account's Mac and phone, at about 5 600 rows a poll — the
 * whole list, several times over — spent the day's allowance by 18:22 UTC.
 * So the everyday calls look rows up by key and never scan the list: a poll
 * reads a handful of rows, an upload reads its own rows, a report the one
 * task it names. Scanning the list is left to what needs all of it — an
 * agent listing, an export, a full upload once a day — and the counts the
 * account page shows are kept until the list changes. `rows-read.test.ts`
 * holds the numbers.
 */
export class TaskStore extends DurableObject<Env> {
  protected sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.createTables();
  }

  /** Idempotent, and cheap enough to run on every wake. */
  protected createTables(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    // The copies were one per account before devices, and nothing of that
    // shape was ever deployed: an object from then — `wrangler dev`'s own —
    // loses its copies and is refilled by the next upload.
    if (this.meta('schema') !== SCHEMA) {
      this.sql.exec(`
        DROP TABLE IF EXISTS tasks;
        DROP TABLE IF EXISTS notes;
        DROP TABLE IF EXISTS task_groups;
        DROP TABLE IF EXISTS reports;
      `);
      this.setMeta('schema', SCHEMA);
      this.copiesChanged();
    }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, label TEXT, time_zone TEXT, last_sync_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (device TEXT NOT NULL, uuid TEXT NOT NULL, data TEXT NOT NULL, changed_at INTEGER NOT NULL, PRIMARY KEY (device, uuid));
      CREATE TABLE IF NOT EXISTS notes (device TEXT NOT NULL, uuid TEXT NOT NULL, data TEXT NOT NULL, changed_at INTEGER NOT NULL, PRIMARY KEY (device, uuid));
      CREATE TABLE IF NOT EXISTS task_groups (device TEXT NOT NULL, uuid TEXT NOT NULL, data TEXT NOT NULL, changed_at INTEGER NOT NULL, PRIMARY KEY (device, uuid));
      CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, task_uuid TEXT NOT NULL, status TEXT NOT NULL, note TEXT, agent TEXT NOT NULL, client_id TEXT, at INTEGER NOT NULL, leased_to TEXT, leased_until INTEGER, handed_by TEXT);
      CREATE TABLE IF NOT EXISTS proposals (id INTEGER PRIMARY KEY AUTOINCREMENT, goal_uuid TEXT NOT NULL, data TEXT NOT NULL, client_id TEXT, at INTEGER NOT NULL, leased_to TEXT, leased_until INTEGER);
      CREATE TABLE IF NOT EXISTS boards (goal_uuid TEXT PRIMARY KEY, data TEXT NOT NULL, version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS additions (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT NOT NULL, data TEXT NOT NULL, client_id TEXT, at INTEGER NOT NULL, leased_to TEXT, leased_until INTEGER);
      CREATE TABLE IF NOT EXISTS receivers (agent TEXT PRIMARY KEY, kind TEXT NOT NULL, url TEXT NOT NULL, sealed TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS wakes (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, task_uuid TEXT NOT NULL, via TEXT NOT NULL DEFAULT 'receiver', at INTEGER NOT NULL, ok INTEGER NOT NULL, status INTEGER, error TEXT);
      CREATE TABLE IF NOT EXISTS agent_names (client_id TEXT PRIMARY KEY, name TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS recent_grants (grant_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_tools (client_id TEXT PRIMARY KEY, hash TEXT NOT NULL, shape TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_aliases (name TEXT PRIMARY KEY, client_id TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_notes (client_id TEXT NOT NULL, note TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (client_id, note));
      CREATE TABLE IF NOT EXISTS event_subscriptions (id TEXT PRIMARY KEY, name TEXT NOT NULL, agent TEXT NOT NULL, url TEXT NOT NULL, sealed TEXT NOT NULL, old_sealed TEXT, old_until INTEGER, grant_id TEXT, client_name TEXT, created_at INTEGER NOT NULL, refresh_before INTEGER NOT NULL, UNIQUE (name, agent, url));
      CREATE TABLE IF NOT EXISTS assignments (id INTEGER PRIMARY KEY AUTOINCREMENT, task_uuid TEXT NOT NULL, data TEXT NOT NULL, client_id TEXT, at INTEGER NOT NULL, leased_to TEXT, leased_until INTEGER);
      CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, task_uuid TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT, agent TEXT NOT NULL, client_id TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL, at INTEGER NOT NULL, claimed_at INTEGER, wake TEXT, gone_at INTEGER);
    `);
    // Reports queued before a `done` carried its hand-over keep their rows,
    // without one: a device reads such a `done` by the task's addition line,
    // as every device did before.
    const reportColumns = this.sql.exec<{ name: string }>('PRAGMA table_info(reports)').toArray().map((row) => row.name);
    if (!reportColumns.includes('handed_by')) {
      this.sql.exec('ALTER TABLE reports ADD COLUMN handed_by TEXT');
    }
    // "Who else holds this row" is asked by uuid alone, once per new row and
    // once per pending report; without these each asking reads every row of
    // every device — the rows-read note on `UserStore`.
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS tasks_by_uuid ON tasks (uuid);
      CREATE INDEX IF NOT EXISTS notes_by_uuid ON notes (uuid);
      CREATE INDEX IF NOT EXISTS task_groups_by_uuid ON task_groups (uuid);
      CREATE INDEX IF NOT EXISTS tasks_by_change ON tasks (changed_at);
      CREATE INDEX IF NOT EXISTS wakes_by_agent ON wakes (agent, at);
      CREATE INDEX IF NOT EXISTS files_by_task ON files (task_uuid);
      CREATE INDEX IF NOT EXISTS files_by_change ON files (at);
    `);
    // The queues by task and by time: on an account no device syncs nothing
    // ever leaves them, and a write, a check and `lastChange` each read them
    // (`Cloud/AGENT-TASKS.md`, "Ready for strangers").
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS reports_by_task ON reports (task_uuid, id);
      CREATE INDEX IF NOT EXISTS reports_by_time ON reports (at);
      CREATE INDEX IF NOT EXISTS assignments_by_task ON assignments (task_uuid, id);
      CREATE INDEX IF NOT EXISTS assignments_by_time ON assignments (at);
      CREATE INDEX IF NOT EXISTS additions_by_uuid ON additions (uuid);
      CREATE INDEX IF NOT EXISTS additions_by_time ON additions (at);
    `);
  }

  /** A copy changed what it counts: `copyCounts` counts again when next asked. */
  protected copiesChanged(): void {
    this.sql.exec('DELETE FROM meta WHERE key = ?', COUNTS_KEY);
  }

  // MARK: - The account's own clock

  /** The list's own clock: once a day, `retentionCheck`. */
  override async alarm(): Promise<void> {
    await this.retentionCheck(Date.now());
  }

  /**
   * The day's housekeeping, with the day handed in so a test picks it: the
   * files kept past their time go (`fileRetention`), and the clock re-arms.
   * `UserStore` adds what an account needs — forgetting silent devices, and
   * deleting an account a year idle (D13).
   */
  async retentionCheck(now: number): Promise<void> {
    await this.ctx.storage.setAlarm(now + RETENTION_TICK_MS);
    await this.fileRetention(now);
  }

  /** Use arms the clock, once; `alarm()` re-arming does the rest. */
  protected async armAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + RETENTION_TICK_MS);
    }
  }

  /**
   * An agent's call marks the account used too — written at most once an
   * hour, so a talkative connection does not pay a write per request.
   */
  async noteAgentUse(now = Date.now()): Promise<void> {
    const last = Number(this.meta('last_agent_at') ?? 0);
    if (now - last >= AGENT_MARK_MS) this.setMeta('last_agent_at', String(now));
    await this.armAlarm();
  }

  /**
   * The reviewer account's sample put back (`review.ts`): its tasks dated
   * from today, with what agents reported or reassigned on them undone —
   * unless the last restore was under `keepMs` ago. The sample's ids never
   * change, and what a reviewer's agents added stays, with its own ids and
   * statuses, so a reviewer who comes back finds the tasks they wrote down
   * (Grok Bot, reviewing the plan on 2026-10-09). Who is signed in and which
   * agents are connected stay as they are. Returns whether it ran.
   */
  /** Whether this account is a directory reviewer's, holding the sample (`review.ts`). */
  holdsSample(): boolean {
    return this.meta('sample_restored_at') !== null;
  }

  // MARK: - Goals' boards

  /** Every goal's board the account holds, by goal. */
  protected boards(): Map<string, Board> {
    const out = new Map<string, Board>();
    for (const row of this.sql.exec<{ goal_uuid: string; data: string }>('SELECT goal_uuid, data FROM boards ORDER BY goal_uuid').toArray()) {
      out.set(row.goal_uuid, JSON.parse(row.data) as Board);
    }
    return out;
  }

  protected board(goalUUID: string): Board {
    const row = this.sql.exec<{ data: string }>('SELECT data FROM boards WHERE goal_uuid = ?', goalUUID).toArray()[0];
    return row ? (JSON.parse(row.data) as Board) : blankBoard(goalUUID);
  }

  /**
   * Merge a copy of one board into the account's, and give it a new version
   * only when the merge changed something — so a Mac uploading back what it
   * was just handed costs a read and no write, and the other Macs are not
   * handed it again.
   */
  protected mergeBoard(incoming: Board): void {
    const held = this.board(incoming.goalUUID);
    const merged = mergeBoards(held, incoming);
    const before = canonicalBoard(held);
    const after = canonicalBoard(merged);
    if (before === after) return;
    const version = Number(this.meta('board_version') ?? 0) + 1;
    this.setMeta('board_version', String(version));
    this.sql.exec(
      'INSERT OR REPLACE INTO boards (goal_uuid, data, version) VALUES (?, ?, ?)',
      incoming.goalUUID,
      after,
      version,
    );
  }

  /** The boards changed after a device's version, and the newest version. */
  protected boardsSince(through: number): { boards: Board[]; version: number } {
    const version = Number(this.meta('board_version') ?? 0);
    // A device ahead of this object — one whose account was deleted and made
    // again — is handed everything, rather than nothing until it catches up.
    const since = through > version ? 0 : through;
    const boards = this.sql
      .exec<{ data: string }>('SELECT data FROM boards WHERE version > ? ORDER BY version', since)
      .toArray()
      .map((row) => JSON.parse(row.data) as Board);
    return { boards, version };
  }

  /**
   * An agent's line on a goal's board — `add_finding`, `report_reading`,
   * `hand_off`, and `GoalBoards` on the Mac. **Nothing waits on the person**
   * (the human's call of 2026-09-29): the line is on the board as this
   * answers, reaches the Macs on their next sync, and the person can take it
   * off on the goal's page. Resolved the way `report` resolves a task.
   */
  addToBoard(
    tool: 'add_finding' | 'report_reading' | 'hand_off',
    ref: string,
    args: { text?: string; source?: string; value?: number; note?: string },
    agent: Caller,
    now = Date.now(),
  ): BoardOutcome {
    const tasks = this.merged<TaskUpload>('tasks');
    const hits = tasks.filter((task) => idMatches(ref, task.uuid));
    if (hits.length === 0) return { refusal: `no task with uuid ${ref}` };
    if (hits.length > 1) {
      const titles = hits.map((task) => `${task.title} (${task.uuid})`).join('; ');
      return { refusal: `uuid ${ref} is ambiguous — ${hits.length} tasks start with it: ${titles}` };
    }
    const task = hits[0]!;
    const goalOf = (row: TaskUpload) =>
      isGoal(row) ? row : tasks.find((other) => other.uuid === row.goalID && isGoal(other));
    const at = iso(now);
    const id = crypto.randomUUID().toUpperCase();
    const name = this.nameOf(agent);
    let goal: TaskUpload | undefined;
    let made: { entry: BoardEntry } | { refusal: string };
    switch (tool) {
      case 'add_finding':
        goal = goalOf(task) ?? task;
        made = makeFinding(args, goal, name, at, id);
        break;
      case 'report_reading':
        goal = goalOf(task) ?? task;
        made = makeReading(args, goal, this.board(goal.uuid), name, at, id);
        break;
      case 'hand_off':
        goal = isGoal(task) ? undefined : goalOf(task);
        made = makeHandoff(args, task, goal, name, at, id);
        break;
    }
    if ('refusal' in made) return { refusal: made.refusal };
    const target = goal!;
    this.ctx.storage.transactionSync(() => {
      this.mergeBoard({ ...blankBoard(target.uuid), entries: [made.entry] });
    });
    return {
      goal: { uuid: target.uuid, id: shortID(target.uuid), title: target.title },
      ...(tool === 'hand_off'
        ? { to: { uuid: task.uuid, id: shortID(task.uuid), title: task.title, ...(task.assignedTo ? { assignedTo: task.assignedTo } : {}) } }
        : {}),
      entry: made.entry,
    };
  }

  /** The devices whose copies hold this row, found through its uuid index. */
  protected holders(table: CopyTable, uuid: string): string[] {
    return this.sql
      .exec<{ device: string }>(`SELECT device FROM ${table} WHERE uuid = ?`, uuid)
      .toArray()
      .map((row) => row.device);
  }

  /**
   * How many assignments wait, after dropping those whose task is gone — no
   * device holds it and it is not on its way — since none will ever apply.
   */
  protected assignmentsWaiting(): number {
    // One statement, by the uuid indexes, rather than a lookup per row.
    this.sql.exec(
      'DELETE FROM assignments WHERE task_uuid NOT IN (SELECT uuid FROM additions) AND task_uuid NOT IN (SELECT uuid FROM tasks)',
    );
    return this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM assignments').one().n;
  }

  /**
   * Whether a hand-over of this task would add a row to the queue, or take
   * the place of one `handOn` drops first (one not leased to a device) —
   * so a task passed back and forth is never refused for the queue's size.
   */
  protected assignmentAdds(uuid: string): boolean {
    return this.sql.exec('SELECT 1 FROM assignments WHERE task_uuid = ? AND leased_to IS NULL LIMIT 1', uuid).toArray().length === 0;
  }

  /**
   * How many assignments an account keeps. **The agent-only account's cap,
   * whether or not a device syncs**: no app applies an assignee yet (none
   * says `assignsTasks`), so a device never takes one off, and the queue's
   * 200 was in truth how many tasks an account could ever hand between
   * agents while they stayed on its list — then every hand-over was refused
   * with "open Offhand", which could not help (`Cloud/AGENT-TASKS.md`, "Ready
   * for strangers"). `MAX_PENDING_ASSIGNMENTS` returns with the first app
   * that applies them.
   */
  protected assignmentCap(): number {
    return MAX_AGENT_TASKS;
  }

  /** Every assignment agents made that no device has applied yet, oldest first. */
  protected pendingAssignments(): Assignment[] {
    return this.sql
      .exec<{ id: number; task_uuid: string; data: string; at: number }>('SELECT id, task_uuid, data, at FROM assignments ORDER BY id')
      .toArray()
      .map(assignmentFrom);
  }

  /** The reports and the assignments still on their way, each task's in the order made — one reading of each table. */
  protected queuedByTask(): { reports: Map<string, Report[]>; assignments: Map<string, Assignment[]> } {
    const reports = new Map<string, Report[]>();
    for (const report of this.pendingReports()) {
      const kept = reports.get(report.taskUUID);
      if (kept) kept.push(report);
      else reports.set(report.taskUUID, [report]);
    }
    const assignments = new Map<string, Assignment[]>();
    for (const assignment of this.pendingAssignments()) {
      const kept = assignments.get(assignment.taskUUID);
      if (kept) kept.push(assignment);
      else assignments.set(assignment.taskUUID, [assignment]);
    }
    return { reports, assignments };
  }

  /** Every task agents added that no device has written yet, oldest first. */
  protected pendingAdditions(): Addition[] {
    return this.sql
      .exec<{ data: string }>('SELECT data FROM additions ORDER BY id')
      .toArray()
      .map((row) => JSON.parse(row.data) as Addition);
  }

  /**
   * Whether some device holds this task and this one does not — `deliver`'s
   * reason to leave a report for another device. One lookup per report
   * rather than two readings of the whole list per poll.
   */
  protected heldOnlyElsewhere(uuid: string, device: string): boolean {
    const holders = this.holders('tasks', uuid);
    return holders.length > 0 && !holders.includes(device);
  }

  /** The newest plan still on its way to a Mac, per goal. */
  protected pendingProposals(): Map<string, Proposal | Plan> {
    const out = new Map<string, Proposal | Plan>();
    for (const row of this.sql
      .exec<{ goal_uuid: string; data: string }>('SELECT goal_uuid, data FROM proposals ORDER BY id')
      .toArray()) {
      out.set(row.goal_uuid, JSON.parse(row.data) as Proposal | Plan);
    }
    return out;
  }

  protected pendingReports(): Report[] {
    return this.sql
      .exec<{ id: number; task_uuid: string; status: string; note: string | null; agent: string; at: number }>(
        'SELECT id, task_uuid, status, note, agent, at FROM reports ORDER BY id',
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        taskUUID: row.task_uuid,
        status: row.status as AgentReportable,
        note: row.note,
        agent: row.agent,
        at: iso(row.at),
      }));
  }

  // MARK: - What agents read

  /**
   * The tasks, each from the device that changed it last, with when this
   * server saw that change (`Updated`) — what `list_todos(since:)` reads.
   */
  protected mergedTasks(): (TaskUpload & Updated)[] {
    const byUUID = new Map<string, TaskUpload & Updated>();
    for (const row of this.sql
      .exec<{ data: string; changed_at: number }>('SELECT data, changed_at FROM tasks ORDER BY changed_at, device')
      .toArray()) {
      const value = JSON.parse(row.data) as TaskUpload;
      byUUID.set(value.uuid, { ...value, updatedAt: iso(row.changed_at) });
    }
    return [...byUUID.values()];
  }

  /** Each row from the device that changed it last. */
  protected merged<Row extends { uuid: string }>(table: CopyTable): Row[] {
    const byUUID = new Map<string, Row>();
    for (const row of this.sql.exec<{ data: string }>(`SELECT data FROM ${table} ORDER BY changed_at, device`).toArray()) {
      const value = JSON.parse(row.data) as Row;
      byUUID.set(value.uuid, value);
    }
    return [...byUUID.values()];
  }

  /**
   * The list as agents read it: the copy, the tasks agents added that no
   * device has written yet (`additionRow`), and the reports not yet applied
   * laid over both.
   */
  protected tasksWithReports(): TaskUpload[] {
    // Each queue read once and grouped by task, in the order made: a filter
    // of every report for every task grew with the list times its history
    // (`Cloud/AGENT-TASKS.md`, "Ready for strangers").
    const { reports, assignments } = this.queuedByTask();
    return [...this.mergedTasks(), ...this.pendingTaskRows()].map((task) =>
      overlay(overlayAssignments(task, assignments.get(task.uuid) ?? []), reports.get(task.uuid) ?? []),
    );
  }

  /**
   * One task as agents read it — `tasksWithReports` for one row, by key: the
   * copy of the device that changed it last (`merged`), or else the addition
   * no device has written yet, with its own assignments and reports laid
   * over in the order made. What a write reads, rather than the whole list.
   */
  protected taskWithReports(uuid: string): TaskUpload | undefined {
    const base = this.baseTask(uuid);
    if (!base) return undefined;
    const assignments = this.sql
      .exec<{ id: number; task_uuid: string; data: string; at: number }>(
        'SELECT id, task_uuid, data, at FROM assignments WHERE task_uuid = ? ORDER BY id',
        uuid,
      )
      .toArray()
      .map(assignmentFrom);
    const reports = this.sql
      .exec<{ id: number; task_uuid: string; status: string; note: string | null; agent: string; at: number }>(
        'SELECT id, task_uuid, status, note, agent, at FROM reports WHERE task_uuid = ? ORDER BY id',
        uuid,
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        taskUUID: row.task_uuid,
        status: row.status as AgentReportable,
        note: row.note,
        agent: row.agent,
        at: iso(row.at),
      }));
    return overlay(overlayAssignments(base, assignments), reports);
  }

  /** One task before anything queued is laid over it: the newest device copy, or the addition none holds. */
  protected baseTask(uuid: string): (TaskUpload & Updated) | undefined {
    const copy = this.sql
      .exec<{ data: string; changed_at: number }>(
        'SELECT data, changed_at FROM tasks WHERE uuid = ? ORDER BY changed_at DESC, device DESC LIMIT 1',
        uuid,
      )
      .toArray()[0];
    if (copy) return { ...(JSON.parse(copy.data) as TaskUpload), updatedAt: iso(copy.changed_at) };
    const added = this.sql.exec<{ data: string }>('SELECT data FROM additions WHERE uuid = ? ORDER BY id LIMIT 1', uuid).toArray()[0];
    return added ? additionRow(JSON.parse(added.data) as Addition, this.latestSync()?.time_zone ?? 'UTC') : undefined;
  }

  /**
   * The newest moment anything an agent lists could have changed — a device's
   * row (by its index), a report, an assignment or an addition waiting here,
   * a handoff on a goal's board — in milliseconds. A few rows: the queues
   * hold only what is on its way.
   */
  protected lastChange(): number {
    const newest = (query: string) => this.sql.exec<{ at: number | null }>(query).one().at ?? 0;
    let last = Math.max(
      newest('SELECT MAX(changed_at) AS at FROM tasks'),
      newest('SELECT MAX(at) AS at FROM reports'),
      newest('SELECT MAX(at) AS at FROM assignments'),
      newest('SELECT MAX(at) AS at FROM additions'),
      newest('SELECT MAX(at) AS at FROM files'),
    );
    for (const board of this.boards().values()) {
      for (const entry of pendingHandoffs(board)) last = Math.max(last, Date.parse(entry.at) || 0);
    }
    return last;
  }

  /**
   * Only the tasks that changed at or after `since`, read by key — with the
   * goals they are work toward, which their rows name — or undefined when the
   * listing needs the whole list: a changed task that repeats reads its last
   * run from the finished days filed from it (`lastRun`), which only a scan
   * finds. What `listTodos(since:)` hands `listTodos` in place of
   * `tasksWithReports`, and the same rows it would keep.
   */
  protected tasksChangedSince(since: number): TaskUpload[] | undefined {
    const changed = new Set<string>();
    const add = (query: string) => {
      for (const row of this.sql.exec<{ uuid: string }>(query, since).toArray()) changed.add(row.uuid);
    };
    add('SELECT uuid FROM tasks INDEXED BY tasks_by_change WHERE changed_at >= ?');
    add('SELECT DISTINCT task_uuid AS uuid FROM reports WHERE at >= ?');
    add('SELECT DISTINCT task_uuid AS uuid FROM assignments WHERE at >= ?');
    add('SELECT uuid FROM additions WHERE at >= ?');
    add('SELECT DISTINCT task_uuid AS uuid FROM files INDEXED BY files_by_change WHERE at >= ?');
    for (const board of this.boards().values()) {
      for (const entry of pendingHandoffs(board)) {
        if (entry.to && Date.parse(entry.at) >= since) changed.add(entry.to);
      }
    }
    // Each changed task by key, with only its own queued rows.
    const read = (uuid: string): TaskUpload | undefined => this.taskWithReports(uuid);
    const tasks = new Map<string, TaskUpload>();
    for (const uuid of changed) {
      const task = read(uuid);
      if (!task) continue;
      if (task.repeats) return undefined;
      tasks.set(uuid, task);
    }
    for (const task of [...tasks.values()]) {
      if (task.goalID && !tasks.has(task.goalID)) {
        const goal = read(task.goalID);
        if (goal) tasks.set(goal.uuid, goal);
      }
    }
    return [...tasks.values()];
  }

  /** Pending additions as rows, unless a device's copy already holds one. */
  protected pendingTaskRows(): TaskUpload[] {
    const zone = this.latestSync()?.time_zone ?? 'UTC';
    // One statement, by the uuid index, rather than a lookup per addition.
    return this.sql
      .exec<{ data: string }>('SELECT data FROM additions WHERE uuid NOT IN (SELECT uuid FROM tasks) ORDER BY id')
      .toArray()
      .map((row) => additionRow(JSON.parse(row.data) as Addition, zone));
  }

  /** The device that uploaded last: its zone, and when. */
  /**
   * Whether any device syncs this account. Without one — agents handing each
   * other tasks, and no app (2026-10-07) — what agents add is the list, not a
   * queue for a device: nothing is `pending`, and `MAX_AGENT_TASKS` caps it.
   * **The sample list is not an app** (`restoreSample`): it is uploaded once
   * and never syncs again, so a review account is one with no app — else every
   * agent told the reviewer its work "reaches the list the next time their
   * Offhand app syncs", of an app the reviewer does not have (2026-10-09).
   */
  protected hasDevice(): boolean {
    return this.sql.exec('SELECT 1 FROM devices WHERE id != ? LIMIT 1', this.sampleDevice()).toArray().length > 0;
  }

  /** The device a directory reviewer's sample list is uploaded as, which is no app (`review.ts`); none here. */
  protected sampleDevice(): string {
    return '';
  }

  /** A directory reviewer's sample agents, on an account holding the sample (`review.ts`); none here. */
  sampleAgents(): readonly { goesBy: string; name: string }[] {
    return [];
  }

  /** How many waiting assignments, or added tasks, an account keeps (`hasDevice`). */
  protected waitingCap(withDevice: number): number {
    return this.hasDevice() ? withDevice : MAX_AGENT_TASKS;
  }

  protected latestSync(): { time_zone: string | null; last_sync_at: number } | undefined {
    return this.sql
      .exec<{ time_zone: string | null; last_sync_at: number }>(
        'SELECT time_zone, last_sync_at FROM devices ORDER BY last_sync_at DESC LIMIT 1',
      )
      .toArray()[0];
  }

  /**
   * One page of the listing, as the text the tool answers with — a row a
   * line, `pageText` — or the sentence that refuses it. Strings rather than
   * an object because a nested JSON type across a Durable Object's RPC
   * boundary is more than the type checker will follow.
   */
  listTodos(
    listing: ListArgs,
    now = Date.now(),
    caller?: Caller,
    account?: string,
    /** The hash of the tools served now (`mcpApiHandler`), to say whether the caller's app holds older ones. */
    served?: string,
    /** The caller's teammates, each by the name assignTo takes and its label, for a listing without `since` (`teammatesFor`). */
    team?: { name: string; label: string }[],
  ): { text: string; isError: boolean; facts?: AgentFacts } {
    const latest = this.latestSync();
    const facts = this.agentFacts(
      typeof caller === 'object' ? caller.clientID : undefined,
      served,
      caller,
      listing.since !== undefined && !listing.task,
    );
    // **A check with nothing new reads a handful of rows**, not the list: an
    // agent checking every five minutes runs this 288 times a day, and the
    // whole list each time was most of what the account read
    // (`agent-loop.test.ts`). Nothing at or after `since` anywhere a row can
    // change from, and the answer is the empty page the full reading would give.
    if (listing.since !== undefined && !listing.goal) {
      const since = Date.parse(listing.since);
      if (Number.isFinite(since) && this.lastChange() < since) {
        return {
          text: pageText(
            { count: 0, returned: 0, tasks: [] },
            'tasks',
            { syncedAt: latest ? iso(latest.last_sync_at) : null, cursor: iso(now) },
          ),
          isError: false,
          ...(facts ? { facts } : {}),
        };
      }
    }
    // "me" is the caller's name now (`nameOf`), for its work and for the work it handed out.
    const isMe = (name: string | undefined) => caller !== undefined && name?.trim().toLowerCase() === 'me';
    const args = {
      ...listing,
      ...(isMe(listing.assignedTo) ? { assignedTo: this.nameOf(caller!) } : {}),
      ...(isMe(listing.handedBy) ? { handedBy: this.nameOf(caller!) } : {}),
    };
    const groups = this.merged<GroupRow>('task_groups');
    const sinceMs = args.since === undefined || args.goal ? NaN : Date.parse(args.since);
    const result = listTodos(
      this.withFiles((Number.isFinite(sinceMs) && this.tasksChangedSince(sinceMs)) || this.tasksWithReports(), account, now),
      groups,
      args,
      new Date(now),
      latest?.time_zone ?? 'UTC',
      this.pendingProposals(),
      this.boards(),
      // `pending` only where a device will write it: without one, a task an
      // agent added is on the list as it stands.
      this.hasDevice() ? new Set(this.pendingTaskRows().map((row) => row.uuid)) : new Set(),
    );
    if (typeof result.refusal === 'string') return { text: result.refusal, isError: true };
    // The moment to pass back as `since` next time: everything that changes
    // from now on is at or after it.
    const extra: JSONObject = { syncedAt: latest ? iso(latest.last_sync_at) : null, cursor: iso(now) };
    // An agent reading without `since` hears how to check, next to the
    // cursor it would pass: one task followed by its id is not a check.
    if (caller !== undefined && args.since === undefined && !args.task) extra.check = CHECK_HINT;
    // A task handed to the caller and not yet finished carries how it ends,
    // where a worker reading only answers sees it (`FINISH_HINT`).
    if (caller !== undefined) {
      const mine = this.nameOf(caller).toLowerCase();
      const open = ((result.tasks ?? []) as JSONObject[]).some(
        (row) => String(row.assignedTo ?? '').toLowerCase() === mine && row.assignedBy && !row.isDone && !['blocked', 'need_review'].includes(String(row.status)),
      );
      if (open) extra.finish = FINISH_HINT;
    }
    // The same listing names the caller's teammates, empty when it has none:
    // no tool's words name them (`ADD_TASK_DESCRIPTION`, version 5).
    if (team) extra.agents = team.map(({ name, label }) => ({ name, label }));
    return { text: pageText(result, 'tasks', extra), isError: false, ...(facts ? { facts } : {}) };
  }

  listGoals(args: GoalListArgs, now = Date.now()): { text: string; isError: boolean } {
    const latest = this.latestSync();
    const result = listGoals(
      this.tasksWithReports(),
      args,
      this.pendingProposals(),
      this.boards(),
      new Date(now),
      latest?.time_zone ?? 'UTC',
    );
    if (typeof result.refusal === 'string') return { text: result.refusal, isError: true };
    return { text: pageText(result, 'goals', { syncedAt: latest ? iso(latest.last_sync_at) : null }), isError: false };
  }

  searchNotes(query: string, limit?: number, offset?: number): string {
    const notes = this.merged<NoteUpload>('notes').map(
      (note): NoteRow => ({ uuid: note.uuid, createdAt: note.createdAt, transcript: note.transcript, summary: note.summary ?? null }),
    );
    return pageText(searchNotes(notes, query, limit, offset), 'notes');
  }

  // MARK: - The one thing agents write

  /**
   * Record an agent's report against one task.
   *
   * The id resolves the way `TaskID` does on the Mac — the whole uuid, or any
   * unique prefix of it — and an ambiguous prefix is answered rather than
   * guessed, because a report filed against the wrong card is the failure the
   * lookup exists to prevent.
   *
   * **A connection that may not read gets no reading out of this either.**
   * Without `canRead` only the whole uuid resolves, and neither an answer nor
   * a refusal names a task: otherwise a report-only grant could walk prefixes
   * and list every title through the ambiguity message.
   */
  report(
    ref: string,
    status: AgentReportable,
    note: string | undefined,
    agent: Caller,
    clientID: string | undefined,
    canRead: boolean,
    now = Date.now(),
    assignTo?: string,
    /** The hash of the tools served now, as `listTodos` takes it. */
    served?: string,
    /**
     * The connection making the call, where `agent` is a name it passed:
     * checked (`borrowedName`), written and held (`claimAlias`) in this one
     * call, with nothing awaited between, so two connections can never both
     * write under one free name.
     */
    under?: Caller,
  ): ReportOutcome {
    if (under && typeof agent === 'string') {
      const borrowed = this.borrowedName(agent, under, ref);
      if (borrowed) return { refusal: borrowed };
    }
    const name = this.nameOf(agent);
    // A task an agent added here is reported on before any device has
    // written it — `add_task` says to take one on this way — and `deliver`
    // holds the report until a device has. Matched on the uuids alone, and
    // only the matches read whole: a write no longer parses the whole list.
    const flat = (id: string) => id.toUpperCase().replace(/-/g, '');
    const hits = this.knownUUIDs()
      .filter((uuid) => (canRead ? idMatches(ref, uuid) : flat(uuid) === flat(ref)))
      .map((uuid) => this.baseTask(uuid))
      .filter((task): task is TaskUpload & Updated => task !== undefined);
    if (hits.length === 0) {
      return {
        refusal: canRead
          ? `no task with uuid ${ref}`
          : `no task with uuid ${ref} — this connection may only report, so it needs a task's whole uuid`,
      };
    }
    if (hits.length > 1) {
      const titles = hits.map((task) => `${task.title} (${task.uuid})`).join('; ');
      return { refusal: `uuid ${ref} is ambiguous — ${hits.length} tasks start with it: ${titles}` };
    }
    // **An agent reports nothing on a goal** — the Mac's `offhand-mcp` refuses
    // it the same way. It used to say "a milestone is reached" there and the
    // person answered it in Offhand; the human, 2026-09-29: agent communication
    // never happens in Offhand. TRADEOFFS, "An agent reports nothing on a goal".
    if (isGoal(hits[0]!)) {
      return {
        refusal: canRead
          ? `${hits[0]!.title} is a goal, and a goal takes no status from an agent. Report your progress on ` +
            'the task you are running. To change its plan, call propose_plan.'
          : 'That is a goal, and a goal takes no status from an agent. Report on the task you are running.',
      };
    }
    const uuid = hits[0]!.uuid;
    // **Taking a task is saying in_progress**, and of two agents taking one
    // the second is refused: this object runs one call at a time, so it
    // finds the first already working (`workingAgent`). Read over what is
    // still on its way, which is where the first agent's line is.
    // `Documentation/TRADEOFFS.md`, "One agent hands a task to another, and taking it is saying in_progress".
    if (status === 'in_progress') {
      const current = this.taskWithReports(uuid)!;
      const working = workingAgent(current, now);
      if (working && working !== name) {
        return {
          refusal: canRead
            ? `${working} is working on ${current.title} (in_progress since ${current.agentStatusAt ?? 'recently'}). ` +
              `Leave it to ${working}, or ask the human.`
            : `${working} is working on that task. Leave it, or ask the human.`,
        };
      }
      // **A task named for another agent is that agent's to take** (the human,
      // 2026-10-08; Linear's "respect requests to disengage"): once the
      // person, or an agent handing it on, names someone else, the agent it
      // was taken from does not take it back. A task nobody is named on, or
      // named for this agent, is free to take. `Cloud/DIRECTORIES.md`,
      // "Neighbours in the directories".
      const holder = current.assignedTo ? agentName(current.assignedTo) : '';
      if (holder && holder !== name) {
        return {
          refusal: canRead
            ? `${current.title} is assigned to ${holder}, so it is ${holder}'s to take. Leave it, or ask the human ` +
              'to assign it to you.'
            : 'That task is assigned to another agent. Leave it, or ask the human.',
        };
      }
    }
    // **Handed on with the report** (2026-10-07): back to the agent that gave
    // it — for review, or because it cannot be done here — or on to another.
    // Only a task another agent handed this one, so an agent never moves the
    // person's own task or one somebody else holds; the person moves those in
    // the app. `Documentation/TRADEOFFS.md`, "One agent hands a task to
    // another, and taking it is saying in_progress".
    //
    // **need_review on such a task always goes back** (the human,
    // 2026-10-09): left with the agent that did it, the
    // agent that asked could not close it, and it waited in the person's
    // list for a tick that was never theirs to give. `Documentation/TRADEOFFS.md`,
    // "One agent hands a task to another, and taking it is saying in_progress".
    let named = assignTo?.trim() ?? '';
    if (!named && status === 'need_review') {
      named = handedBy(this.taskWithReports(uuid)!, name) ?? '';
    }
    const to = named ? agentName(named) : '';
    if (named) {
      const current = this.taskWithReports(uuid)!;
      const title = canRead ? `${current.title}: ` : '';
      if (named.toLowerCase() === 'me' || to === name) {
        return { refusal: `${title}assignTo names the agent you hand it to. To keep it, leave assignTo out.` };
      }
      if (status === 'done') {
        return { refusal: `${title}done finishes the task, so there is nothing to hand on. Leave assignTo out.` };
      }
      if (!handedBy(current, name)) {
        const holder = current.assignedTo ? `${current.assignedTo}'s` : 'the person’s';
        return {
          refusal:
            `${title}only a task another agent handed you can be handed on, and this one is ${canRead ? holder : 'not'}. ` +
            `Ask the human to give it to ${to}.`,
        };
      }
      // A hand-over that takes the place of a waiting row adds nothing, so
      // the queue's size never refuses a task passed back and forth.
      const cap = this.assignmentCap();
      if (this.assignmentAdds(uuid) && this.assignmentsWaiting() >= cap) {
        return {
          refusal: `This account already holds ${cap} tasks handed between agents, the most it keeps, so nothing was recorded.`,
        };
      }
    }
    // **A handed task ends with its answer** (2026-10-10, version 6): the
    // agent that asked reads only this line. Muse's worker, and a smaller
    // model in `agent-eval.mjs` `relay-cli`, set done with no line and told
    // their answer to a chat instead.
    if (status === 'done' || status === 'need_review' || status === 'blocked') {
      const current = this.taskWithReports(uuid)!;
      if (!note?.trim() && handedBy(current, name)) {
        return {
          refusal:
            (canRead ? `${current.title}: ` : '') +
            `${status} on a task another agent handed you takes a note: the answer, or what is needed. That agent ` +
            'reads only this line, so nothing was recorded.',
        };
      }
    }
    // **`done` only on a task another agent handed this one** (`mayFinish`):
    // the person's own tasks stop at need_review, and they tick them. The
    // agent that handed it goes with the report, for the device that applies it.
    let handing: string | undefined;
    if (status === 'done') {
      const current = this.taskWithReports(uuid)!;
      handing = mayFinish(current, name, this.hasDevice());
      if (!handing) {
        const why = handedBy(current, name)
          ? 'its trail no longer shows that an agent added it'
          : 'this one was not';
        return {
          refusal:
            (canRead ? `${current.title}: ` : '') +
            `done is only for a task another agent handed you, and ${why} — the person ticks it ` +
            'off. Say need_review if the work is finished.',
        };
      }
    }
    this.sql.exec(
      'INSERT INTO reports (task_uuid, status, note, agent, client_id, at, handed_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      uuid,
      status,
      note === undefined ? null : oneLine(note),
      name,
      clientID ?? null,
      now,
      handing ?? null,
    );
    if (to) this.handOn(hits[0]!, to, name, note === undefined ? null : oneLine(note), clientID, now);
    if (under && typeof agent === 'string') this.claimAlias(agent, under, now);
    const task = this.taskWithReports(uuid)!;
    const facts = this.agentFacts(clientID, served);
    return {
      synced: this.hasDevice(),
      ...(to ? { handedTo: to } : {}),
      ...(facts ? { facts } : {}),
      task: {
        uuid,
        id: shortID(uuid),
        ...(canRead ? { title: task.title, note: task.agentNote ?? '' } : {}),
        status: task.status,
        isDone: task.isDone,
        agent: name,
      },
    };
  }

  /**
   * Hand a task on to `to`, as one assignment from the task as its device
   * copy names it. The ones still waiting for it are folded into this one,
   * so a task passed back and forth keeps one row in the queue rather than a
   * row a turn (`MAX_PENDING_ASSIGNMENTS`); the newest hand-over is what
   * every reading needs (`assignedBy`), and each turn's line is in the trail.
   * A row a device is applying right now is left, and this one follows it.
   */
  protected handOn(copy: TaskUpload, to: string, by: string, note: string | null, clientID: string | undefined, now: number) {
    this.sql.exec('DELETE FROM assignments WHERE task_uuid = ? AND leased_to IS NULL', copy.uuid);
    const kept = this.pendingAssignments().filter((assignment) => assignment.taskUUID === copy.uuid);
    const from = overlayAssignments(copy, kept).assignedTo ?? '';
    this.sql.exec(
      'INSERT INTO assignments (task_uuid, data, client_id, at) VALUES (?, ?, ?, ?)',
      copy.uuid,
      JSON.stringify({ to, from, agent: by, note }),
      clientID ?? null,
      now,
    );
  }

  /**
   * Record an agent's plan for a goal, for the Mac to write into it —
   * `propose_plan`, and `GoalProposals` on the Mac. The person agreed it in
   * the conversation that made this call; there is no Accept on the Mac any
   * more (the human, 2026-09-29).
   *
   * **The goal whole, against the version the agent read** (2026-09-30):
   * refused here when this copy already shows the goal moved, and checked
   * again by the Mac against its own store when the plan gets there, since
   * the person may have changed the goal on the phone in between. Queued in
   * the order made; a second plan made against the same version as the first
   * finds the goal moved when it arrives, and the goal's Activity says so.
   * This copy of the list still never holds it — the Mac writes it, and the
   * goal comes back up as it reads. Resolved the way `report` resolves a task,
   * for its reasons.
   */
  proposePlan(
    ref: string,
    args: PlanArgs,
    agent: Caller,
    clientID: string | undefined,
    canRead: boolean,
    now = Date.now(),
  ): ProposalOutcome {
    const tasks = this.merged<TaskUpload>('tasks');
    const flat = (id: string) => id.toUpperCase().replace(/-/g, '');
    const hits = tasks.filter((task) => (canRead ? idMatches(ref, task.uuid) : flat(task.uuid) === flat(ref)));
    if (hits.length === 0) {
      return {
        refusal: canRead
          ? `no goal with uuid ${ref}`
          : `no goal with uuid ${ref} — this connection may only report, so it needs the goal's whole uuid`,
      };
    }
    if (hits.length > 1) {
      const titles = hits.map((task) => `${task.title} (${task.uuid})`).join('; ');
      return { refusal: `uuid ${ref} is ambiguous — ${hits.length} tasks start with it: ${titles}` };
    }
    const goal = hits[0]!;
    const made = makePlan(args, goal, tasks, this.nameOf(agent), iso(now));
    if ('refusal' in made) return { refusal: made.refusal };
    this.sql.exec(
      'INSERT INTO proposals (goal_uuid, data, client_id, at) VALUES (?, ?, ?, ?)',
      goal.uuid,
      JSON.stringify(made.plan),
      clientID ?? null,
      now,
    );
    return { goal: { uuid: goal.uuid, id: shortID(goal.uuid), title: goal.title }, plan: made.plan };
  }

  /**
   * Record a task an agent added, for the first device to sync to write —
   * `add_task`, and `AgentAddition` on the devices. Straight in, the human's
   * call of 2026-10-02: the person asked for it in the agent's own
   * conversation, and removes it like any task. The uuid is minted here and
   * answered with, so the agent can report on it at once; until a device has
   * written it, `list_todos` lists it as `pending`. Refused whole, the way a
   * plan's new task is (`makeAddition`), and refused when this many are
   * already waiting (`MAX_PENDING_ADDITIONS`). Files named with it are
   * recorded with it, or the whole addition is refused (`attachFiles`).
   */
  addTask(
    args: AdditionArgs,
    agent: Caller,
    clientID: string | undefined,
    now = Date.now(),
    /** Named by `uploader`, the connection making the call — never the `agent` it passed. */
    files?: { declared: FileDeclared[]; account: string; uploader: Caller },
    /** The hash of the tools served now, as `listTodos` takes it. */
    served?: string,
    /** The connection making the call, where `agent` is a name it passed — `report`'s `under`. */
    under?: Caller,
  ): AdditionOutcome {
    if (under && typeof agent === 'string') {
      const borrowed = this.borrowedName(agent, under);
      if (borrowed) return { refusal: borrowed };
    }
    const by = this.nameOf(agent);
    const made = makeAddition(args, by, iso(now), crypto.randomUUID().toUpperCase());
    if ('refusal' in made) return { refusal: made.refusal };
    const waiting = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM additions').one().n;
    const synced = this.hasDevice();
    if (waiting >= this.waitingCap(MAX_PENDING_ADDITIONS)) {
      return {
        refusal: synced
          ? `${waiting} tasks agents added are already waiting for the human's Offhand to sync, so nothing more ` +
            'was added. Tell them to open Offhand on their iPhone or Mac.'
          : `This account already holds ${waiting} tasks agents added, the most it keeps, so nothing more was added.`,
      };
    }
    const named = args.assignTo?.trim() ?? '';
    const to = !named ? '' : named.toLowerCase() === 'me' ? by : agentName(named);
    const assignCap = this.assignmentCap();
    if (to && this.assignmentsWaiting() >= assignCap) {
      return {
        refusal:
          `This account already holds ${assignCap} tasks handed between agents, the most it keeps, so nothing ` +
          'was added. Add it without assignTo.',
      };
    }
    const full = files ? this.fileRoom(made.addition.uuid, files.declared) : undefined;
    if (full) return { refusal: full };
    this.sql.exec(
      'INSERT INTO additions (uuid, data, client_id, at) VALUES (?, ?, ?, ?)',
      made.addition.uuid,
      JSON.stringify(made.addition),
      clientID ?? null,
      now,
    );
    // **For another agent** (2026-10-07): the person said who should do it.
    // The assignee rides apart from the addition, as an `Assignment` from
    // nobody, because no device writes one into the task yet — and one made
    // for the agent adding it is that agent taking it on.
    if (to) {
      this.sql.exec(
        'INSERT INTO assignments (task_uuid, data, client_id, at) VALUES (?, ?, ?, ?)',
        made.addition.uuid,
        JSON.stringify({ to, from: '', agent: made.addition.agent, note: made.addition.note ?? null }),
        clientID ?? null,
        now,
      );
      if (to === made.addition.agent) {
        this.sql.exec(
          'INSERT INTO reports (task_uuid, status, note, agent, client_id, at) VALUES (?, ?, ?, ?, ?, ?)',
          made.addition.uuid,
          'in_progress',
          null,
          to,
          clientID ?? null,
          now,
        );
      }
    }
    // Handed to another agent with files: it is woken by the last upload,
    // not now, so it does not open the task before what it needs is there.
    const uploads = files
      ? this.recordFiles(
          made.addition.uuid,
          files.declared,
          files.account,
          this.nameOf(files.uploader),
          clientID,
          to && to !== by
            ? { to, title: made.addition.title, ...(made.addition.note ? { note: made.addition.note } : {}), by }
            : undefined,
          now,
        )
      : undefined;
    if (under && typeof agent === 'string') this.claimAlias(agent, under, now);
    const facts = this.agentFacts(clientID, served);
    return {
      addition: { ...made.addition, ...(to ? { assignedTo: to } : {}) },
      synced,
      ...(uploads ? { files: uploads } : {}),
      ...(facts ? { facts } : {}),
    };
  }

  // MARK: - Files with a task (`files.ts`)

  /**
   * Record files an agent will upload for a task it just reported on, and
   * answer each with its upload URL — `set_task_status(files:)`. `add_task`
   * records its files inside `addTask`, whole with the task. `wake` is the
   * agent the task was handed to with this report: woken by the last upload
   * rather than now. `uploader` is the connection making the call, never
   * the `agent` it named: who left a file is what the person can trust.
   */
  attachFiles(
    taskUUID: string,
    files: FileDeclared[],
    account: string,
    uploader: Caller,
    clientID: string | undefined,
    wake?: FileWake,
    now = Date.now(),
  ): { files?: FileUpload[]; refusal?: string } {
    const by = this.nameOf(uploader);
    const named = this.namedAgain(taskUUID, files, by, now);
    const full = this.fileRoom(taskUUID, named);
    if (full) return { refusal: full };
    return { files: this.recordFiles(taskUUID, named, account, by, clientID, wake, now) };
  }

  /**
   * An agent naming a file it already named on this task, whose bytes never
   * arrived — the same name, by the same connection — is trying again: it
   * gets the waiting record back with a new link, not a second record
   * beside it, and the size and type it names now replace the old ones.
   * A ChatGPT test on 2026-10-09 left two `uploading` rows for one file
   * when Muse declared it twice, and the e2e run that evening another when
   * Muse named 101 bytes and corrected it to 89. An upload under way
   * (`claimFileUpload`) is not taken over; that one is new. `was` is the
   * size the record held, for the account's room.
   */
  protected namedAgain(
    taskUUID: string,
    files: FileDeclared[],
    by: string,
    now: number,
  ): (FileDeclared & { was?: number })[] {
    const waiting = this.sql
      .exec<{ id: string; name: string; type: string; size: number; status: string; claimed_at: number | null }>(
        "SELECT id, name, type, size, status, claimed_at FROM files WHERE task_uuid = ? AND agent = ? AND status != 'ready' ORDER BY created_at, id",
        taskUUID,
        by,
      )
      .toArray()
      .filter((row) => row.status === 'pending' || now - (row.claimed_at ?? 0) >= UPLOAD_URL_MS);
    return files.map((file) => {
      const index = waiting.findIndex((row) => row.name === file.name);
      if (index < 0) return file;
      const [row] = waiting.splice(index, 1);
      return { ...file, id: row!.id, was: row!.size };
    });
  }

  /**
   * Why these files do not fit — on the task, or in the account — or
   * undefined. A file named again (`was`) is no new one, and counts only
   * by how much its size grew.
   */
  protected fileRoom(taskUUID: string, files: (FileDeclared & { was?: number })[]): string | undefined {
    const onTask = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM files WHERE task_uuid = ?', taskUUID).one().n;
    if (onTask + files.filter((file) => file.was === undefined).length > MAX_FILES_PER_TASK) {
      return `A task keeps at most ${MAX_FILES_PER_TASK} files, and this one has ${onTask}; nothing was recorded.`;
    }
    const held = this.sql.exec<{ bytes: number | null }>('SELECT SUM(size) AS bytes FROM files').one().bytes ?? 0;
    const adding = files.reduce((sum, file) => sum + file.size - (file.was ?? 0), 0);
    if (held + adding > MAX_ACCOUNT_FILE_BYTES) {
      return (
        `This account keeps ${megabytes(held)} of files of its ${megabytes(MAX_ACCOUNT_FILE_BYTES)}, so these ` +
        `${megabytes(adding)} were not recorded. Put them where you keep your work and their links in the note.`
      );
    }
    return undefined;
  }

  protected recordFiles(
    taskUUID: string,
    files: (FileDeclared & { was?: number })[],
    account: string,
    by: string,
    clientID: string | undefined,
    wake: FileWake | undefined,
    now: number,
  ): FileUpload[] {
    for (const { was, ...file } of files) {
      if (was !== undefined) {
        // Its hour to arrive starts again, and a wake this report carries joins it.
        this.sql.exec(
          `UPDATE files SET type = ?, size = ?, status = 'pending', claimed_at = NULL, client_id = ?, created_at = ?, at = ?,
           wake = COALESCE(?, wake) WHERE id = ?`,
          file.type,
          file.size,
          clientID ?? null,
          now,
          now,
          wake ? JSON.stringify(wake) : null,
          file.id,
        );
        continue;
      }
      this.sql.exec(
        `INSERT INTO files (id, task_uuid, key, name, type, size, agent, client_id, status, created_at, at, wake)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        file.id,
        taskUUID,
        fileKey(account, file.id),
        file.name,
        file.type,
        file.size,
        by,
        clientID ?? null,
        now,
        now,
        wake ? JSON.stringify(wake) : null,
      );
    }
    return files.map(({ was: _was, ...file }) => {
      const { url, expires } = signedFileURL(this.env, 'PUT', account, file.id, now);
      return { ...file, uploadUrl: url, expires };
    });
  }

  /**
   * An upload begins: the file it is for, if it is still waiting for its
   * bytes. One upload at a time, so two PUTs to one link cannot both land.
   */
  claimFileUpload(
    id: string,
    now = Date.now(),
  ): { name: string; type: string; size: number } | { refusal: string; status: number; code: string } {
    const row = this.sql
      .exec<{ name: string; type: string; size: number; status: string; claimed_at: number | null }>(
        'SELECT name, type, size, status, claimed_at FROM files WHERE id = ?',
        id,
      )
      .toArray()[0];
    if (!row) return { refusal: 'There is no file here: its task may be gone.', status: 404, code: 'not_found' };
    if (row.status === 'ready') return { refusal: 'This file is uploaded already.', status: 409, code: 'uploaded' };
    if (row.status === 'uploading' && now - (row.claimed_at ?? 0) < UPLOAD_URL_MS) {
      return { refusal: 'This file is being uploaded already.', status: 409, code: 'uploading' };
    }
    this.sql.exec("UPDATE files SET status = 'uploading', claimed_at = ? WHERE id = ?", now, id);
    return { name: row.name, type: row.type, size: row.size };
  }

  /** An upload that failed: the file waits for its bytes again. */
  releaseFileUpload(id: string): void {
    this.sql.exec("UPDATE files SET status = 'pending', claimed_at = NULL WHERE id = ? AND status = 'uploading'", id);
  }

  /**
   * The bytes are in: the file is ready, and listed with a download URL from
   * now. The last of a task's files hands back who to wake, once.
   */
  fileUploaded(
    id: string,
    sha256: string,
    now = Date.now(),
  ): { file?: { task: string; name: string; type: string; size: number }; wake?: FileWake } {
    const row = this.sql
      .exec<{ task_uuid: string; name: string; type: string; size: number }>(
        "SELECT task_uuid, name, type, size FROM files WHERE id = ? AND status = 'uploading'",
        id,
      )
      .toArray()[0];
    if (!row) return {};
    this.sql.exec("UPDATE files SET status = 'ready', sha256 = ?, at = ?, claimed_at = NULL WHERE id = ?", sha256, now, id);
    const file = { task: row.task_uuid, name: row.name, type: row.type, size: row.size };
    const wake = this.takeFileWake(row.task_uuid);
    return wake ? { file, wake } : { file };
  }

  /**
   * Whether a file may be downloaded now: its bytes are in, and its task is
   * still on the list — a device's copy or an agent's addition. A task the
   * person deleted takes its files' links with it at once; the bytes wait
   * a week (`fileRetention`), and come back with the task.
   */
  fileReadable(id: string): boolean {
    const row = this.sql
      .exec<{ task_uuid: string; status: string }>('SELECT task_uuid, status FROM files WHERE id = ?', id)
      .toArray()[0];
    return row?.status === 'ready' && this.taskHeld(row.task_uuid);
  }

  /** Whether a task is on the list: by key, a row or two. */
  protected taskHeld(uuid: string): boolean {
    return (
      this.sql.exec('SELECT 1 FROM tasks INDEXED BY tasks_by_uuid WHERE uuid = ? LIMIT 1', uuid).toArray().length > 0 ||
      this.sql.exec('SELECT 1 FROM additions WHERE uuid = ? LIMIT 1', uuid).toArray().length > 0
    );
  }

  /** Who to wake for a task whose files are all in, taken off its rows — or nobody yet. */
  protected takeFileWake(taskUUID: string): FileWake | undefined {
    const waiting = this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM files WHERE task_uuid = ? AND status != 'ready'", taskUUID)
      .one().n;
    if (waiting > 0) return undefined;
    const held = this.sql
      .exec<{ wake: string }>('SELECT wake FROM files WHERE task_uuid = ? AND wake IS NOT NULL LIMIT 1', taskUUID)
      .toArray()[0];
    if (!held) return undefined;
    this.sql.exec('UPDATE files SET wake = NULL WHERE task_uuid = ?', taskUUID);
    return JSON.parse(held.wake) as FileWake;
  }

  /**
   * Every file's record, oldest first, with a download URL where the bytes
   * are in and `account` is given — an agent that may read, or the export.
   * `held`, for the export: a URL only where the task is still on the list,
   * since no other would work. A listing reads only tasks on the list.
   */
  protected fileRows(account: string | undefined, now: number, held = false): FileRow[] {
    const sign = account !== undefined && filesEnabled(this.env);
    return this.sql
      .exec<{ id: string; task_uuid: string; name: string; type: string; size: number; sha256: string | null; agent: string; status: string; at: number }>(
        'SELECT id, task_uuid, name, type, size, sha256, agent, status, at FROM files ORDER BY created_at, id',
      )
      .toArray()
      .map((row): FileRow => ({
        id: row.id,
        task: row.task_uuid,
        name: row.name,
        type: row.type,
        size: row.size,
        by: row.agent,
        at: iso(row.at),
        ...(row.status === 'ready'
          ? {
              sha256: row.sha256 ?? '',
              ...(sign && (!held || this.taskHeld(row.task_uuid)) ? { url: signedFileURL(this.env, 'GET', account, row.id, now).url } : {}),
            }
          : { uploading: true as const }),
      }));
  }

  /**
   * The tasks, each carrying its files — and changed when one of them last
   * did, so `since` finds a task whose file just arrived. One read of the
   * files table, and none of it when the account keeps no files.
   */
  protected withFiles<T extends TaskUpload>(tasks: T[], account: string | undefined, now: number): T[] {
    if (this.sql.exec('SELECT 1 FROM files LIMIT 1').toArray().length === 0) return tasks;
    const byTask = new Map<string, FileRow[]>();
    for (const row of this.fileRows(account, now)) byTask.set(row.task, [...(byTask.get(row.task) ?? []), row]);
    return tasks.map((task) => {
      const files = byTask.get(task.uuid);
      if (!files) return task;
      const changed = files.reduce<string | undefined>((last, file) => later(last, file.at), undefined);
      return {
        ...task,
        files: files.map(({ task: _task, ...file }) => file),
        updatedAt: later((task as T & Updated).updatedAt, changed),
      };
    });
  }

  /**
   * Once a day with the account's clock: a file never uploaded goes after
   * an hour, a file whose task left every copy a week after it went, and a
   * file on a task finished 30 days ago. The bytes go first, then the row,
   * so a run that dies between them leaves a row the next run finishes.
   */
  protected async fileRetention(now: number): Promise<void> {
    if (this.sql.exec('SELECT 1 FROM files LIMIT 1').toArray().length === 0) return;
    const tasks = new Map(this.tasksWithReports().map((task) => [task.uuid, task]));
    const rows = this.sql
      .exec<{ id: string; key: string; task_uuid: string; status: string; created_at: number; gone_at: number | null }>(
        'SELECT id, key, task_uuid, status, created_at, gone_at FROM files',
      )
      .toArray();
    const removed: { id: string; key: string; task: string }[] = [];
    for (const row of rows) {
      const task = tasks.get(row.task_uuid);
      const stale = row.status !== 'ready' && now - row.created_at >= PENDING_FILE_MS;
      const gone = !task && row.gone_at !== null && now - row.gone_at >= GONE_TASK_FILE_MS;
      const finished = !!task?.isDone && !!task.completedAt && now - Date.parse(task.completedAt) >= DONE_TASK_FILE_MS;
      if (stale || gone || finished) {
        removed.push({ id: row.id, key: row.key, task: row.task_uuid });
      } else if (!task && row.gone_at === null) {
        this.sql.exec('UPDATE files SET gone_at = ? WHERE id = ?', now, row.id);
      } else if (task && row.gone_at !== null) {
        this.sql.exec('UPDATE files SET gone_at = NULL WHERE id = ?', row.id);
      }
    }
    if (removed.length === 0) return;
    for (let start = 0; start < removed.length; start += 1000) {
      await this.env.FILES?.delete(removed.slice(start, start + 1000).map((file) => file.key));
    }
    // A task handed on with files that never all arrived: its agent is woken
    // with what did, rather than never. Read before the rows that carry it go.
    const wakes = new Map<string, FileWake>();
    for (const file of removed) {
      const held = this.sql.exec<{ wake: string | null }>('SELECT wake FROM files WHERE id = ?', file.id).one().wake;
      if (held && tasks.has(file.task)) wakes.set(file.task, JSON.parse(held) as FileWake);
    }
    for (const file of removed) this.sql.exec('DELETE FROM files WHERE id = ?', file.id);
    for (const [task, wake] of wakes) {
      const still = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM files WHERE task_uuid = ? AND status != 'ready'", task).one().n;
      if (still > 0) continue;
      this.sql.exec('UPDATE files SET wake = NULL WHERE task_uuid = ?', task);
      await this.wake(task, wake.to, now, wake);
    }
  }

  // MARK: - Waking an agent (`wakes.ts`)

  /**
   * Keep where an agent is woken, replacing what it had — the person's own
   * call, from their session, never an agent's. The key is sealed before it
   * is stored and never read back out.
   */
  async setReceiver(agent: string, args: ReceiverArgs, now = Date.now()): Promise<{ receiver?: ReceiverRow; refusal?: string }> {
    const name = agentName(agent);
    const checked = checkReceiver(args, this.env);
    if ('refusal' in checked) return { refusal: checked.refusal };
    const sealed = await seal(this.env, name, checked.receiver.token);
    if (!sealed) return { refusal: 'This server cannot keep a receiver’s key yet (RECEIVER_KEY is not set).' };
    this.sql.exec(
      'INSERT OR REPLACE INTO receivers (agent, kind, url, sealed, created_at) VALUES (?, ?, ?, ?, ?)',
      name,
      checked.receiver.kind,
      checked.receiver.url,
      sealed,
      now,
    );
    return { receiver: this.listReceivers().find((row) => row.agent === name)! };
  }

  listReceivers(): ReceiverRow[] {
    return this.sql
      .exec<{ agent: string; kind: string; url: string; created_at: number }>('SELECT agent, kind, url, created_at FROM receivers ORDER BY agent')
      .toArray()
      .map((row) => {
        const last = this.sql
          .exec<{ at: number; ok: number; status: number | null }>(
            'SELECT at, ok, status FROM wakes WHERE agent = ? ORDER BY at DESC LIMIT 1',
            row.agent,
          )
          .toArray()[0];
        const address = row.kind === 'email' ? row.url.slice('mailto:'.length) : undefined;
        return {
          agent: row.agent,
          kind: row.kind as ReceiverKind,
          host: address ? address.split('@')[1]! : new URL(row.url).host,
          ...(address ? { address } : {}),
          createdAt: iso(row.created_at),
          ...(last ? { lastWake: { at: iso(last.at), ok: last.ok === 1, ...(last.status !== null ? { status: last.status } : {}) } } : {}),
        };
      });
  }

  /**
   * Connect an agent that takes only email (`mail.ts`) — the person's own
   * call, from their session, as a webhook is. Its name is one no connected
   * agent goes by, held as a connected agent's is (`namesTaken`), and its
   * reply secret is made here and sealed; the caller indexes it, since this
   * object does not know its own account. The same name again replaces the
   * address and the secret, so a reply to an older email finds nothing.
   */
  async setEmailAgent(
    wanted: string,
    rawAddress: string,
    active: { clientID: string; name: string }[],
    now = Date.now(),
  ): Promise<{ agent?: string; secret?: string; refusal?: string }> {
    if (!mailOn(this.env)) return { refusal: 'This server cannot email agents yet.' };
    const name = agentName(wanted);
    if (!wanted.trim() || name.length > 40 || !/^[\p{L}\p{N}._-]+$/u.test(name)) {
      return { refusal: 'A name is up to 40 letters, digits, dots or dashes.' };
    }
    if (name === 'me' || name === 'none') return { refusal: `“${name}” means something else to agents; pick another.` };
    // The same name again is this agent, connected anew; any other holder refuses it.
    const held = this.sql.exec<{ kind: string }>('SELECT kind FROM receivers WHERE agent = ?', name).toArray()[0];
    if (held ? held.kind !== 'email' : this.namesTaken('', active, now).has(name)) {
      return { refusal: `Another connected agent is already called ${name}.` };
    }
    const address = checkAddress(rawAddress, this.env);
    if (!address) return { refusal: 'That is not a full email address. Check it, then choose Connect.' };
    const secret = newMailSecret();
    const sealed = await seal(this.env, name, secret);
    if (!sealed) return { refusal: 'This server cannot email agents yet.' };
    this.sql.exec(
      'INSERT OR REPLACE INTO receivers (agent, kind, url, sealed, created_at) VALUES (?, ?, ?, ?, ?)',
      name,
      'email',
      `mailto:${address}`,
      sealed,
      now,
    );
    return { agent: name, secret };
  }

  /**
   * A reply from an agent connected by email (`receiveAgentMail`), recorded
   * as its `set_task_status` would be (`report`), and woken on to whoever a
   * need_review or its `hand to:` line hands it to, as /mcp wakes them; or,
   * with no task's tag, a task it adds, as `add_task` adds one. Only to its own
   * secret and from its own address's domain — anything else is refused, and
   * `gone` says the secret is no longer this agent's. **A reply that is the
   * agent's own but cannot be recorded is answered** (the human, 2026-10-10):
   * no task tag, no status, a task no longer its own, or a status `report`
   * refuses. An email says why (`sendAgentNotice`), at most one a task an
   * hour and inside the agent's wakes, since SMTP's refusal reached Instinct
   * as a bare 5.7.1 and the task waited. A stranger is never answered: that
   * would mail whoever a forged sender names.
   */
  async receiveMail(
    agent: string,
    secret: string,
    from: string,
    content: {
      task?: string | undefined;
      reply?: { status: ReplyStatus; note: string } | undefined;
      /** A new task, from an email with no task's tag (`readAddition`). */
      addition?: { title: string; details?: string } | undefined;
      /** The agent a `hand to:` line names, found by `mail.ts`, or why it is not recorded. */
      assign?: { to?: string; refusal?: string } | undefined;
      subject: string;
    },
    now = Date.now(),
  ): Promise<{ recorded?: boolean; refusal?: string; gone?: boolean; noticed?: string; added?: string }> {
    const nobody = { refusal: 'There is no such address at Offhand.', gone: true };
    const name = agentName(agent);
    const receiver = this.sql
      .exec<{ kind: string; url: string; sealed: string }>('SELECT kind, url, sealed FROM receivers WHERE agent = ?', name)
      .toArray()[0];
    if (!receiver || receiver.kind !== 'email') return nobody;
    const kept = await unseal(this.env, name, receiver.sealed);
    if (!kept || !timingSafeEqual(kept, secret)) return nobody;
    const domain = receiver.url.split('@')[1]!.toLowerCase();
    if (from.split('@')[1]?.toLowerCase() !== domain) return { refusal: `This address takes replies only from ${domain}.` };
    const notice = async (reason: string, uuid?: string) => {
      const why = reason.trim().replace(/\.+$/, '');
      await this.wakeOnce(name, uuid ?? '', 'notice', now, now - 60 * 60 * 1000, async () => {
        if (!mailDomainAllowed(receiver.url, this.env)) return { error: 'refused', reason: 'its address is not one Offhand sends to' };
        await sendAgentNotice(this.env, {
          address: receiver.url.slice('mailto:'.length),
          secret: kept,
          agent: name,
          subject: content.subject,
          reason: why,
          ...(uuid ? { taskID: shortID(uuid) } : {}),
        });
        return { response: new Response(null, { status: 202 }) };
      });
      return { noticed: why };
    };
    const { task, reply, addition, assign } = content;
    // **A new task**, as `add_task` adds one — for the person, or handed to the agent its `hand to:` line names,
    // who is woken as add_task wakes it. Refused whole, and answered, as a reply is.
    if (!task) {
      if (!addition) return notice(NOT_RECORDED.noTask);
      if (assign?.refusal) return notice(assign.refusal);
      const made = this.addTask(
        { title: addition.title, ...(addition.details ? { details: addition.details } : {}), ...(assign?.to ? { assignTo: assign.to } : {}) },
        name,
        undefined,
        now,
      );
      if (!made.addition) return notice(inMailWords(made.refusal ?? 'Offhand could not add it'));
      const { uuid, title, assignedTo } = made.addition;
      if (assignedTo && assignedTo !== name) await this.wake(uuid, assignedTo, now, { title, by: name }, now);
      return { recorded: true, added: uuid };
    }
    const current = this.tasksWithReports().find((row) => shortID(row.uuid) === task);
    if (!current || (current.assignedTo ? agentName(current.assignedTo) : '') !== name) return notice(NOT_RECORDED.notYours, current?.uuid);
    if (!reply) return notice(NOT_RECORDED.noStatus, current.uuid);
    const { status, note } = reply;
    // **Handed on with the reply**, as `set_task_status(assignTo:)` hands it, and by its rules (`report`).
    if (assign?.refusal) return notice(assign.refusal, current.uuid);
    if (assign?.to && status === 'done') return notice(NOT_RECORDED.handDone, current.uuid);
    const outcome = this.report(current.uuid, status, note || undefined, name, undefined, true, now, assign?.to);
    if (!outcome.task) return notice(inMailWords(outcome.refusal ?? 'Offhand could not record it'), current.uuid);
    if (outcome.handedTo) {
      await this.wake(current.uuid, outcome.handedTo, now, { title: current.title, ...(note ? { note } : {}), by: name }, now);
    }
    return { recorded: true };
  }

  /**
   * Email an agent just connected by email the address its own emails go to
   * (`sendAgentWelcome`): before its first task it has no other way to learn
   * it. Once a connection — a new one has a new address, and is told it — and
   * recorded as a wake, so the account page says whether the address took it.
   */
  async welcomeMail(agent: string, now = Date.now()): Promise<{ woken: boolean; reason?: string }> {
    const name = agentName(agent);
    const row = this.sql
      .exec<{ kind: string; url: string; sealed: string; created_at: number }>('SELECT kind, url, sealed, created_at FROM receivers WHERE agent = ?', name)
      .toArray()[0];
    if (row?.kind !== 'email') return { woken: false, reason: 'not connected by email' };
    const secret = await unseal(this.env, name, row.sealed);
    if (!secret) return { woken: false, reason: 'its address could not be read' };
    return this.wakeOnce(name, '', 'welcome', now, row.created_at, async () => {
      // As every send: only Instinct's own mailboxes (`mailDomains`).
      if (!mailDomainAllowed(row.url, this.env)) return { error: 'refused', reason: 'its address is not one Offhand sends to' };
      await sendAgentWelcome(this.env, { address: row.url.slice('mailto:'.length), secret, agent: name });
      return { response: new Response(null, { status: 202 }) };
    });
  }

  /** The one address an agent connected by email replies to (`replyAddress`), for the person's own account page. */
  async mailReplyAddress(agent: string): Promise<string | undefined> {
    const name = agentName(agent);
    const row = this.sql.exec<{ kind: string; sealed: string }>('SELECT kind, sealed FROM receivers WHERE agent = ?', name).toArray()[0];
    if (row?.kind !== 'email' || !this.env.AGENT_MAIL_DOMAIN) return undefined;
    const secret = await unseal(this.env, name, row.sealed);
    return secret ? replyAddress(name, secret, this.env.AGENT_MAIL_DOMAIN) : undefined;
  }

  deleteReceiver(agent: string): boolean {
    return this.sql.exec('DELETE FROM receivers WHERE agent = ?', agentName(agent)).rowsWritten > 0;
  }

  /**
   * A renamed agent keeps its receiver. It is kept by name and its key is
   * sealed with the name, so it is opened under the old one and sealed again
   * under the new; left behind, a later agent given the old name would be
   * woken at this one's platform. Its wakes go with it too: the account
   * page's "last call refused the key" read "not called yet" after a rename,
   * hiding a webhook that still fails.
   */
  async moveReceiver(from: string, to: string): Promise<boolean> {
    const [old, name] = [agentName(from), agentName(to)];
    if (old === name) return false;
    this.sql.exec('UPDATE wakes SET agent = ? WHERE agent = ?', name, old);
    const row = this.sql
      .exec<{ kind: string; url: string; sealed: string; created_at: number }>('SELECT kind, url, sealed, created_at FROM receivers WHERE agent = ?', old)
      .toArray()[0];
    if (!row) return false;
    const token = await unseal(this.env, old, row.sealed);
    const sealed = token ? await seal(this.env, name, token) : undefined;
    this.sql.exec('DELETE FROM receivers WHERE agent = ?', old);
    if (!sealed) return false;
    this.sql.exec(
      'INSERT OR REPLACE INTO receivers (agent, kind, url, sealed, created_at) VALUES (?, ?, ?, ?, ?)',
      name,
      row.kind,
      row.url,
      sealed,
      row.created_at,
    );
    return true;
  }

  /**
   * Wake the agent a task was handed to, every way it can be: the receiver
   * the person gave it (`wakes.ts`), and each MCP Events subscription its
   * client made (`events.ts`). Once a task through each, and at most
   * `MAX_WAKES_PER_HOUR` an hour across all of them, so a loop of agents
   * handing each other work cannot run up the person's runs. Recorded either
   * way, for the account page and the export. A wake that fails is not
   * retried past one quick second try: the agent still finds the task the
   * next time it reads.
   */
  async wake(
    taskUUID: string,
    agent: string,
    now = Date.now(),
    task?: { title: string; note?: string; by: string },
    /** When the task was handed to `agent`: a wake before it was for an earlier turn. */
    handedAt = 0,
  ): Promise<{ woken: boolean; reason?: string; status?: number }> {
    const name = agentName(agent);
    const receiver = this.sql
      .exec<{ kind: string; url: string; sealed: string }>('SELECT kind, url, sealed FROM receivers WHERE agent = ?', name)
      .toArray()[0];
    const subscriptions = this.sql
      .exec<{ id: string; url: string; sealed: string; old_sealed: string | null; old_until: number | null }>(
        'SELECT id, url, sealed, old_sealed, old_until FROM event_subscriptions WHERE name = ? AND agent = ? AND refresh_before > ?',
        TASK_ASSIGNED,
        name,
        now,
      )
      .toArray();
    if (!receiver && subscriptions.length === 0) {
      // A subscription its client let lapse — granted for a day at most, so a
      // dot that stops renewing stops being told — is said with when, for the
      // person to have it subscribe again. The row outlives its day, so this
      // needs no record of its own.
      const lapsed = this.sql
        .exec<{ at: number | null }>('SELECT MAX(refresh_before) AS at FROM event_subscriptions WHERE name = ? AND agent = ?', TASK_ASSIGNED, name)
        .one().at;
      return { woken: false, reason: lapsed ? `its task.assigned subscription ended at ${iso(lapsed)}` : NOTHING_WAKES };
    }
    const outcomes: { woken: boolean; reason?: string; status?: number }[] = [];
    if (receiver?.kind === 'email') {
      // The task whole, in an email (`mail.ts`): an agent with no grant cannot read it any other way.
      outcomes.push(
        await this.wakeOnce(name, taskUUID, 'receiver', now, handedAt, async () => {
          const secret = await unseal(this.env, name, receiver.sealed);
          if (!secret) return { error: 'key', reason: 'its reply address could not be opened; the human connects it again' };
          if (!mailOn(this.env)) return { error: 'refused', reason: 'this server cannot send email' };
          // Checked again here, not only when it was connected: an address
          // kept before the list existed is mailed nothing (`mailDomains`).
          if (!mailDomainAllowed(receiver.url, this.env)) {
            return { error: 'refused', reason: 'its address is not one Offhand sends tasks to; the human connects it again' };
          }
          const current = this.taskWithReports(taskUUID);
          if (!current) return { error: 'refused', reason: 'the task is gone' };
          await sendAgentMail(this.env, {
            address: receiver.url.slice('mailto:'.length),
            secret,
            agent: name,
            by: task?.by || 'Another agent',
            task: current,
            ...(task?.note ? { note: task.note } : {}),
          });
          return { response: new Response(null, { status: 202 }) };
        }),
      );
    } else if (receiver) {
      outcomes.push(
        await this.wakeOnce(name, taskUUID, 'receiver', now, handedAt, async () => {
          const token = await unseal(this.env, name, receiver.sealed);
          if (!token) return { error: 'key', reason: 'its receiver’s key could not be opened; the human sets it again' };
          const request = wakeRequest(receiver.kind as ReceiverKind, receiver.url, token, shortID(taskUUID), name);
          return { response: await fetch(request, { signal: AbortSignal.timeout(WAKE_TIMEOUT_MS), redirect: 'manual' }) };
        }),
      );
    }
    for (const subscription of subscriptions) {
      outcomes.push(
        await this.wakeOnce(name, taskUUID, subscription.id, now, handedAt, async () => {
          const secrets = [await unseal(this.env, subscription.id, subscription.sealed)];
          if (subscription.old_sealed && (subscription.old_until ?? 0) > now) {
            secrets.push(await unseal(this.env, subscription.id, subscription.old_sealed));
          }
          const kept = secrets.filter((one): one is string => !!one);
          if (kept.length === 0) return { error: 'key', reason: 'its subscription’s secret could not be opened' };
          const eventID = newEventID();
          const body = JSON.stringify({
            eventId: eventID,
            name: TASK_ASSIGNED,
            timestamp: new Date(now).toISOString(),
            data: {
              uuid: taskUUID,
              id: shortID(taskUUID),
              title: task?.title ?? '',
              ...(task?.note ? { note: task.note } : {}),
              assignedTo: name,
              assignedBy: task?.by ?? '',
            },
            cursor: null,
          });
          const send = () => signedPost(subscription.url, subscription.id, kept, eventID, body, WAKE_TIMEOUT_MS);
          let response: Response | undefined;
          try {
            response = await send();
          } catch {
            response = undefined;
          }
          // One second try, for a callback that was briefly away — never for
          // 410 (the subscription is gone) or 413 (too big to ever take).
          if (!response || response.status === 429 || response.status >= 500) {
            await new Promise((done) => setTimeout(done, 1000));
            response = await send();
          }
          if (response.status === 410) this.sql.exec('DELETE FROM event_subscriptions WHERE id = ?', subscription.id);
          return { response };
        }),
      );
    }
    const woken = outcomes.find((one) => one.woken);
    return woken ?? outcomes[0]!;
  }

  /** One way of waking an agent for one task, at most once and inside the hour's allowance, recorded. */
  protected async wakeOnce(
    name: string,
    taskUUID: string,
    via: string,
    now: number,
    handedAt: number,
    send: () => Promise<{ response?: Response; error?: string; reason?: string }>,
  ): Promise<{ woken: boolean; reason?: string; status?: number }> {
    // Once a hand-over: a task handed back to an agent a second time — the
    // second round of a review — wakes it again.
    const already = this.sql
      .exec<{ n: number }>(
        'SELECT COUNT(*) AS n FROM wakes WHERE agent = ? AND task_uuid = ? AND via = ? AND ok = 1 AND at >= ?',
        name,
        taskUUID,
        via,
        handedAt,
      )
      .one().n;
    if (already > 0) return { woken: false, reason: 'already woken for this task' };
    const lastHour = this.sql
      .exec<{ n: number }>('SELECT COUNT(*) AS n FROM wakes WHERE agent = ? AND at > ?', name, now - 60 * 60 * 1000)
      .one().n;
    const record = (ok: boolean, status: number | null, error: string | null) => {
      this.sql.exec(
        'INSERT INTO wakes (agent, task_uuid, via, at, ok, status, error) VALUES (?, ?, ?, ?, ?, ?, ?)',
        name,
        taskUUID,
        via,
        now,
        ok ? 1 : 0,
        status,
        error,
      );
      // The newest few hundred are the record; the rest say nothing new.
      this.sql.exec('DELETE FROM wakes WHERE id <= (SELECT MAX(id) - 500 FROM wakes)');
    };
    if (lastHour >= MAX_WAKES_PER_HOUR) {
      record(false, null, 'rate');
      return { woken: false, reason: `${name} was already woken ${lastHour} times this hour` };
    }
    try {
      const sent = await send();
      if (!sent.response) {
        record(false, null, sent.error ?? 'refused');
        return { woken: false, reason: sent.reason ?? 'it could not be sent' };
      }
      const { response } = sent;
      record(response.ok, response.status, response.ok ? null : 'refused');
      return response.ok
        ? { woken: true, status: response.status }
        : { woken: false, reason: `its receiver answered ${response.status}`, status: response.status };
    } catch (error) {
      record(false, null, 'unreachable');
      return { woken: false, reason: `its receiver could not be reached (${(error as Error).name})` };
    }
  }

  // MARK: - MCP Events (`events.ts`)

  /**
   * Keep a subscription an agent's client asked for, once its callback has
   * echoed the challenge: the same event, agent and callback update the one
   * there (the spec's idempotence), a new secret is signed alongside the old
   * for `ROTATION_MS`, and a callback already verified is not challenged
   * again. Granted for at most a day, so a client that stops refreshing —
   * or whose grant was revoked and missed — stops being told.
   */
  async subscribeEvent(
    args: { name: string; agent: string; url: string; secret: string; ttlMs?: number | null; grantID?: string; clientName?: string },
    now = Date.now(),
  ): Promise<{ id: string; refreshBefore: string } | { refusal: string; code?: number; reason?: string }> {
    if (args.name !== TASK_ASSIGNED) return { refusal: `There is no event ${args.name}; events/list says which there are.` };
    if (!secretBytes(args.secret)) return { refusal: 'delivery.secret is whsec_ and 24 to 64 bytes in base64' };
    const checked = checkCallback(args.url, this.env);
    if ('refusal' in checked) return { refusal: checked.refusal };
    const name = agentName(args.agent);
    // **Lapsed rows give their place back first**: one lapsed a week is
    // deleted, and lapsed rows are kept to a few times the cap, oldest gone
    // first. A lapse younger than that is kept, for `wake` to say when it
    // ended. Done before the lookup, so a row about to be renewed is either
    // still here or gone, never removed between reading and writing it.
    this.sql.exec('DELETE FROM event_subscriptions WHERE refresh_before <= ?', now - SUBSCRIPTION_KEPT_MS);
    this.sql.exec(
      `DELETE FROM event_subscriptions WHERE id IN (
         SELECT id FROM event_subscriptions WHERE refresh_before <= ? ORDER BY refresh_before DESC LIMIT -1 OFFSET ?
       )`,
      now,
      MAX_EVENT_SUBSCRIPTIONS * 4,
    );
    const existing = this.sql
      .exec<{ id: string; sealed: string; grant_id: string | null; refresh_before: number }>(
        'SELECT id, sealed, grant_id, refresh_before FROM event_subscriptions WHERE name = ? AND agent = ? AND url = ?',
        args.name,
        name,
        checked.url,
      )
      .toArray()[0];
    // **A subscription is its grant's.** Another connection naming the same
    // event, agent and callback renews nothing and takes nothing over: it
    // would otherwise become the subscription's owner, and the one that made
    // it could no longer end it. A row from before grants were kept has no
    // owner and is taken by the first that renews it.
    if (existing?.grant_id && existing.grant_id !== args.grantID) {
      return { refusal: 'Another connection already holds this subscription; it can renew or end it.' };
    }
    const id = existing?.id ?? newSubscriptionID();
    const sameSecret = existing ? (await unseal(this.env, id, existing.sealed)) === args.secret : false;
    // **Only live subscriptions count against the cap**, and every one that
    // becomes live is counted: a new one, and a lapsed one renewed. A live
    // one renewing takes no new place. Counting new rows alone let a client
    // keep 20 live, renew lapsed ones and pass the cap (ChatGPT's review,
    // round 3, 2026-10-11). The other subscriptions are counted, not this
    // one, so a live renewal at the cap goes through.
    const full = (at: number) => {
      const others = this.sql
        .exec<{ n: number }>('SELECT COUNT(*) AS n FROM event_subscriptions WHERE refresh_before > ? AND id != ?', at, id)
        .one().n;
      return others >= MAX_EVENT_SUBSCRIPTIONS
        ? { refusal: `This account already has ${others} subscriptions; unsubscribe one first.` }
        : undefined;
    };
    const early = full(now);
    if (early) return early;
    if (!existing || !sameSecret) {
      const verified = await verifyCallback(checked.url, id, args.secret, WAKE_TIMEOUT_MS);
      if (!verified.ok) {
        return { refusal: 'The callback did not echo the challenge.', code: CALLBACK_ENDPOINT_ERROR, reason: verified.reason };
      }
    }
    const sealed = await seal(this.env, id, args.secret);
    if (!sealed) return { refusal: 'This server cannot keep a subscription’s secret yet (RECEIVER_KEY is not set).' };
    // **And again just before the write, for every write, at the time it
    // is written.** The callback's challenge is awaited above, and other
    // requests run meanwhile: a slot can be taken, and this row — live when
    // the call began — can lapse and come back as a 21st (ChatGPT's review,
    // round 4). Nothing is awaited between this count and the write.
    const late = full(Math.max(now, Date.now()));
    if (late) return late;
    const refreshBefore = grantedUntil(args.ttlMs, now);
    if (existing) {
      this.sql.exec(
        `UPDATE event_subscriptions SET sealed = ?, refresh_before = ?, grant_id = ?, client_name = ?,
           old_sealed = CASE WHEN ? THEN old_sealed ELSE sealed END,
           old_until = CASE WHEN ? THEN old_until ELSE ? END
         WHERE id = ?`,
        sealed,
        refreshBefore,
        args.grantID ?? null,
        args.clientName ?? null,
        sameSecret ? 1 : 0,
        sameSecret ? 1 : 0,
        now + ROTATION_MS,
        id,
      );
    } else {
      this.sql.exec(
        `INSERT INTO event_subscriptions (id, name, agent, url, sealed, grant_id, client_name, created_at, refresh_before)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        args.name,
        name,
        checked.url,
        sealed,
        args.grantID ?? null,
        args.clientName ?? null,
        now,
        refreshBefore,
      );
    }
    return { id, refreshBefore: iso(refreshBefore) };
  }

  /**
   * End a subscription — only the grant's own (`subscribeEvent`). Before
   * 2026-10-11 any connection to the list that knew a callback URL could end
   * another's, and stop its agent being told (ChatGPT's review of the
   * self-hosted server). Whether one was ended.
   */
  unsubscribeEvent(args: { name: string; agent: string; url: string; grantID: string }): boolean {
    const checked = checkCallback(args.url, this.env);
    if ('refusal' in checked) return false;
    return (
      this.sql.exec(
        'DELETE FROM event_subscriptions WHERE name = ? AND agent = ? AND url = ? AND grant_id = ?',
        args.name,
        agentName(args.agent),
        checked.url,
        args.grantID,
      ).rowsWritten > 0
    );
  }

  // MARK: - Agents' names

  /**
   * The name each connected agent goes by — its "me", and what another
   * agent's `assignTo` says — keyed by its OAuth client. Without a row it is
   * the name the client registered with, which is the client's own choice:
   * Grok Bot registers as "Cursor" (2026-10-07), and two of ChatGPT's dots
   * would both be "ChatGPT". So the person may rename it, and no two
   * connected agents share one. `active` is the clients connected now: a
   * disconnected one keeps its row, for when it comes back, and holds no
   * name against anyone. A row's `at` is when its name was last claimed —
   * handed out, confirmed at the consent page, or chosen by the person —
   * and 0 once its agent is disconnected (`releaseName`).
   */
  agentNames(): Map<string, string> {
    return new Map(
      this.sql
        .exec<{ client_id: string; name: string }>('SELECT client_id, name FROM agent_names')
        .toArray()
        .map((row) => [row.client_id, row.name]),
    );
  }

  /**
   * Why a call may not write under the name it passed as `agent`, or nothing
   * when it may. **Another of the account's agents is not a name to borrow**:
   * the in_progress claim, done on a task handed to you and handing a task on
   * all compare the writer's name, so a connection writing as `grok-bot`
   * could take, finish or pass on grok-bot's work — and a note that talked an
   * agent into it would have its way (ChatGPT's review, 2026-10-09;
   * `Cloud/AGENT-TASKS.md`, "Ready for strangers"). So the names any
   * connected or disconnected agent goes by, the agents connected by email
   * and the sample's agents in a reviewer's account are the caller's only
   * when they are its own.
   *
   * **Any other name belongs to the connection that first writes under it**
   * (`agent_aliases`, kept by `claimAlias` once the write is done), as the
   * tool says ("another name reports on behalf of something else"): that
   * connection may go on using it — a task it added as `nightly-script` and
   * took on as `nightly-script` is still its own — and no other may, nor may
   * an agent connected or renamed later go by it (`namesTaken`). A name
   * another connection already wrote under, or one already on the task, is
   * nobody's to claim; and a call with no OAuth client of its own claims none.
   */
  borrowedName(asked: string, caller: Caller, taskRef?: string): string | undefined {
    const name = agentName(asked);
    if (name === this.nameOf(caller)) return undefined;
    const client = aliasClient(caller);
    const refusal = `${name} is another of the person's agents, so this connection cannot write as it. Leave agent out to write as yourself.`;
    if (!client) return refusal;
    const registered = new Set<string>(this.agentNames().values());
    for (const row of this.sql.exec<{ agent: string }>('SELECT agent FROM receivers').toArray()) registered.add(row.agent);
    for (const one of this.sampleAgents()) registered.add(one.goesBy);
    if (registered.has(name)) return refusal;
    const held = this.sql.exec<{ client_id: string }>('SELECT client_id FROM agent_aliases WHERE name = ?', name).toArray()[0];
    if (held) return held.client_id === client ? undefined : refusal;
    if (this.writtenByAnother(name, client) || (taskRef !== undefined && this.namesOnTask(taskRef).has(name))) return refusal;
    return undefined;
  }

  /**
   * The name a write just went out under is that connection's from now on
   * (`borrowedName`) — kept only after the write, so a refused call holds no
   * name, and in the same call as the check and the write (`report`'s and
   * `addTask`'s `under`), so no second connection can slip in between.
   */
  claimAlias(asked: string, caller: Caller, now = Date.now()): void {
    const name = agentName(asked);
    const client = aliasClient(caller);
    if (!client || name === this.nameOf(caller)) return;
    this.sql.exec('INSERT OR IGNORE INTO agent_aliases (name, client_id, at) VALUES (?, ?, ?)', name, client, now);
  }

  /** Whether a connection other than `client` has written under `name`: a report, a task it added, or a hand-over. */
  protected writtenByAnother(name: string, client: string): boolean {
    const any = (query: string, ...bindings: (string | number)[]) => this.sql.exec(query, ...bindings).toArray().length > 0;
    return (
      any('SELECT 1 FROM reports WHERE agent = ? AND (client_id IS NULL OR client_id != ?) LIMIT 1', name, client) ||
      any("SELECT 1 FROM additions WHERE json_extract(data, '$.agent') = ? AND (client_id IS NULL OR client_id != ?) LIMIT 1", name, client) ||
      any(
        "SELECT 1 FROM assignments WHERE (json_extract(data, '$.agent') = ? OR json_extract(data, '$.to') = ?) AND (client_id IS NULL OR client_id != ?) LIMIT 1",
        name,
        name,
        client,
      )
    );
  }

  /** Every name on the tasks a reference resolves to: who holds it, who handed it, who reported on it. */
  protected namesOnTask(taskRef: string): Set<string> {
    const names = new Set<string>();
    const flat = (id: string) => id.toUpperCase().replace(/-/g, '');
    for (const uuid of this.knownUUIDs().filter((one) => idMatches(taskRef, one) || flat(one) === flat(taskRef))) {
      const task = this.taskWithReports(uuid) as (TaskUpload & { assignedBy?: { agent?: unknown } }) | undefined;
      if (!task) continue;
      if (task.assignedTo) names.add(agentName(task.assignedTo));
      if (typeof task.assignedBy?.agent === 'string') names.add(agentName(task.assignedBy.agent));
      for (const one of task.agents ?? []) names.add(agentName(one));
      for (const line of task.trail ?? []) if (line.agent) names.add(agentName(line.agent));
    }
    return names;
  }

  /** Every task's uuid an agent can name: the copies', and the additions no copy holds. */
  protected knownUUIDs(): string[] {
    return this.sql
      .exec<{ uuid: string }>('SELECT DISTINCT uuid FROM tasks UNION SELECT uuid FROM additions')
      .toArray()
      .map((row) => row.uuid);
  }

  /**
   * The name a caller goes by now. **Read here, by its OAuth client, on every
   * call**: the name its token carries is the one it had when the token was
   * made, up to an hour old, so an agent renamed `grok-bot` from "Cursor"
   * would check for `"me"` as `cursor` and miss work handed to `grok-bot`
   * (`renamed-agent.test.ts`). The token's name is only for a client this
   * account has never named. `Documentation/TRADEOFFS.md`, "One agent hands a task to another,
   * and taking it is saying in_progress".
   */
  protected nameOf(caller: Caller): string {
    if (typeof caller === 'string') return agentName(caller);
    const kept = caller.clientID
      ? this.sql.exec<{ name: string }>('SELECT name FROM agent_names WHERE client_id = ?', caller.clientID).toArray()[0]?.name
      : undefined;
    return kept ?? agentName(caller.token);
  }

  /**
   * The name a client goes by, kept the first time it is asked: the one it
   * registered with, made unique. A client that connects again keeps its
   * name unless another agent took it while it was away; then it is made
   * unique again, and the work handed to the old name stays with the agent
   * that goes by it now.
   */
  nameForAgent(clientID: string, registered: string, active: { clientID: string; name: string }[], now = Date.now()): string {
    const kept = this.agentNames().get(clientID);
    const taken = this.namesTaken(clientID, active, now);
    let name = kept && !taken.has(kept) ? kept : undefined;
    if (!name) {
      const base = agentName(registered).slice(0, 40);
      name = base;
      for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    }
    this.sql.exec('INSERT OR REPLACE INTO agent_names (client_id, name, at) VALUES (?, ?, ?)', clientID, name, now);
    return name;
  }

  /** A disconnected agent's name holds against nobody from now on; its row stays, for when it comes back. */
  releaseName(clientID: string): void {
    this.sql.exec('UPDATE agent_names SET at = 0 WHERE client_id = ?', clientID);
  }

  /** The person's own name for an agent, or why not. */
  renameAgent(clientID: string, wanted: string, active: { clientID: string; name: string }[], now = Date.now()): { name?: string; refusal?: string } {
    const name = agentName(wanted);
    if (!wanted.trim() || name.length > 40 || !/^[\p{L}\p{N}._-]+$/u.test(name)) {
      return { refusal: 'A name is up to 40 letters, digits, dots or dashes.' };
    }
    if (name === 'me' || name === 'none') return { refusal: `“${name}” means something else to agents; pick another.` };
    if (this.namesTaken(clientID, active, now).has(name)) return { refusal: `Another connected agent is already called ${name}.` };
    const before = this.agentNames().get(clientID);
    this.sql.exec('INSERT OR REPLACE INTO agent_names (client_id, name, at) VALUES (?, ?, ?)', clientID, name, now);
    // **The work handed to it goes with it.** A task is handed to a name, and
    // "me" is the new one, so work still under the old name was found by
    // nobody. Moved now, as a change, so its next `since` check lists it; its
    // MCP Events subscriptions follow too. Its webhook moves in `renameAgent`
    // (`agents.ts`). No device holds an assignee yet (`assignsTasks`), so
    // these rows are every hand-over there is.
    if (before && before !== name) {
      this.sql.exec(
        "UPDATE assignments SET data = json_set(data, '$.to', ?), at = ? WHERE json_extract(data, '$.to') = ?",
        name,
        now,
        before,
      );
      // **And the work it handed out.** `need_review` goes back to the agent
      // that handed the task (`handedBy`), read from the hand-over and, for a
      // task no device has written, the addition's author; left under the
      // old name, the answer went to nobody — or, once another agent took
      // the old name, to it (ChatGPT's review, 2026-10-11). A device's own
      // trail keeps the name it was written with; the hand-over is read first.
      this.sql.exec(
        "UPDATE assignments SET data = json_set(data, '$.agent', ?) WHERE json_extract(data, '$.agent') = ?",
        name,
        before,
      );
      this.sql.exec("UPDATE additions SET data = json_set(data, '$.agent', ?) WHERE json_extract(data, '$.agent') = ?", name, before);
      this.sql.exec('UPDATE reports SET handed_by = ? WHERE handed_by = ?', name, before);
      this.sql.exec('UPDATE OR IGNORE event_subscriptions SET agent = ? WHERE agent = ?', name, before);
    }
    return { name };
  }

  /**
   * The names the account's other agents hold: those of the clients
   * connected now, and **every name claimed here in the last
   * `NAME_HELD_MS`**. `active` is the OAuth provider's list of grants, a
   * Workers KV list, which shows a new grant up to a minute late: on
   * 2026-10-09 two clients registered as "Offhand directory probe"
   * connected a minute apart, the second was named before the first's grant
   * was listed, and both went by `offhand-directory-probe-2`. These rows are
   * written one at a time in this object, so they cannot lag. A disconnect
   * releases its name at once (`releaseName`), and a name nobody reclaims
   * holds for the window only, so an agent gone without a disconnect here —
   * a grant that lapsed, a consent never finished — blocks nobody for good.
   */
  protected namesTaken(clientID: string, active: { clientID: string; name: string }[], now: number): Set<string> {
    const rows = this.sql.exec<{ client_id: string; name: string; at: number }>('SELECT client_id, name, at FROM agent_names').toArray();
    const kept = new Map(rows.map((row) => [row.client_id, row.name]));
    const taken = new Set(active.filter((one) => one.clientID !== clientID).map((one) => kept.get(one.clientID) ?? agentName(one.name)));
    for (const row of rows) if (row.client_id !== clientID && row.at > now - NAME_HELD_MS) taken.add(row.name);
    // An agent connected by email has no client, and its name is held as long as it is connected (`setEmailAgent`).
    for (const row of this.sql.exec<{ agent: string }>("SELECT agent FROM receivers WHERE kind = 'email'")) taken.add(row.agent);
    // And a name another connection writes under (`borrowedName`): an agent
    // that came to go by it would be writing as that connection.
    for (const row of this.sql.exec<{ name: string; client_id: string }>('SELECT name, client_id FROM agent_aliases')) {
      if (row.client_id !== clientID) taken.add(row.name);
    }
    return taken;
  }

  // MARK: - Grants just made (`agents.ts`)

  /**
   * The grants the consent page made in the last `GRANT_RECENT_MS`, by id.
   * The provider's list of grants is a Workers KV list, which showed a grant
   * about two minutes late on 2026-10-10 while a read of the grant's own key
   * was fresh; `connectedGrants` reads the ones it misses by key. These rows
   * are written in this object, so they cannot lag. A disconnect forgets its
   * row at once (`forgetGrant`); the rest outlive the list's lag by minutes
   * and are dropped at the next grant.
   */
  recentGrants(now = Date.now()): RecentGrant[] {
    return this.sql
      .exec<{ grant_id: string; client_id: string; at: number }>(
        'SELECT grant_id, client_id, at FROM recent_grants WHERE at > ? ORDER BY at',
        now - GRANT_RECENT_MS,
      )
      .toArray()
      .map((row) => ({ grantID: row.grant_id, clientID: row.client_id, at: row.at }));
  }

  noteGrant(grantID: string, clientID: string, now = Date.now()): void {
    this.sql.exec('DELETE FROM recent_grants WHERE at <= ?', now - GRANT_RECENT_MS);
    this.sql.exec('INSERT OR REPLACE INTO recent_grants (grant_id, client_id, at) VALUES (?, ?, ?)', grantID, clientID, now);
  }

  /** A revoked grant is not read back by its id, whatever a read of KV still answers. */
  forgetGrant(grantID: string): void {
    this.sql.exec('DELETE FROM recent_grants WHERE grant_id = ?', grantID);
  }

  // MARK: - The tools each agent's app holds (`tools.ts`)

  /**
   * The tools an agent's app listed, kept by its OAuth client when the shape
   * differs from the one kept; `at` is when the app first read this shape.
   * One row an agent, written at most once a `tools/list`, and read in the
   * request each call makes anyway (`agentFacts`) — a check stays one store
   * request. `Documentation/TRADEOFFS.md`, "An agent's app that keeps old
   * tools is told so in its answers".
   */
  noteTools(clientID: string, hash: string, shape: string, now = Date.now()): void {
    const kept = this.sql.exec<{ hash: string }>('SELECT hash FROM agent_tools WHERE client_id = ?', clientID).toArray()[0];
    if (kept?.hash === hash) return;
    this.sql.exec('INSERT OR REPLACE INTO agent_tools (client_id, hash, shape, at) VALUES (?, ?, ?, ?)', clientID, hash, shape, now);
  }

  /**
   * What the store knows of the calling agent, for the notes its answer
   * carries (`notes.ts`), read in the request each call makes anyway: the
   * tools its app holds, when they are not `served` — nothing for an app
   * that has not listed them since this was kept, which may hold the right
   * ones — when each paced note was last said to it, and, for a check, the
   * receiver the person gave it and its last call. Nothing for a caller with
   * no client: no note is said to an agent this server cannot tell apart.
   */
  protected agentFacts(clientID: string | undefined, served: string | undefined, caller?: Caller, check = false): AgentFacts | undefined {
    if (!clientID) return undefined;
    const kept = served
      ? this.sql
          .exec<{ hash: string; shape: string; at: number }>('SELECT hash, shape, at FROM agent_tools WHERE client_id = ?', clientID)
          .toArray()[0]
      : undefined;
    const said = Object.fromEntries(
      this.sql
        .exec<{ note: string; at: number }>('SELECT note, at FROM agent_notes WHERE client_id = ?', clientID)
        .toArray()
        .map((row) => [row.note, iso(row.at)]),
    );
    const name = check && caller !== undefined ? this.nameOf(caller) : undefined;
    const receiver = name
      ? this.sql
          .exec<{ url: string }>("SELECT url FROM receivers WHERE agent = ? AND kind != 'email'", name)
          .toArray()[0]
      : undefined;
    const last = receiver
      ? this.sql.exec<{ at: number; ok: number }>('SELECT at, ok FROM wakes WHERE agent = ? ORDER BY at DESC LIMIT 1', name!).toArray()[0]
      : undefined;
    return {
      ...(kept && kept.hash !== served ? { toolsHeld: { shape: kept.shape, at: iso(kept.at) } } : {}),
      ...(receiver
        ? { receiver: { host: new URL(receiver.url).host, ...(last ? { lastWake: { at: iso(last.at), ok: last.ok === 1 } } : {}) } }
        : {}),
      ...(check ? { check } : {}),
      said,
    };
  }

  /** The paced notes an answer just said to an agent (`notes.ts`), so they wait their pace before the next. */
  noteSaid(clientID: string, notes: string[], now = Date.now()): void {
    for (const note of notes) {
      this.sql.exec('INSERT OR REPLACE INTO agent_notes (client_id, note, at) VALUES (?, ?, ?)', clientID, note, now);
    }
  }

  /** When each agent's app last read a new shape of the tools, by its OAuth client — for the export. */
  toolsReadAt(): Map<string, string> {
    return new Map(
      this.sql
        .exec<{ client_id: string; at: number }>('SELECT client_id, at FROM agent_tools')
        .toArray()
        .map((row) => [row.client_id, iso(row.at)]),
    );
  }

  /** A disconnected agent's copy of the tools goes with it, and the notes said to it. */
  dropTools(clientID: string): void {
    this.sql.exec('DELETE FROM agent_tools WHERE client_id = ?', clientID);
    this.sql.exec('DELETE FROM agent_notes WHERE client_id = ?', clientID);
  }

  /** A disconnected agent's subscriptions go with its grant. */
  dropEventSubscriptions(grantID: string): number {
    return this.sql.exec('DELETE FROM event_subscriptions WHERE grant_id = ?', grantID).rowsWritten;
  }

  listEventSubscriptions(): EventSubscriptionRow[] {
    return this.sql
      .exec<{ id: string; name: string; agent: string; url: string; client_name: string | null; created_at: number; refresh_before: number }>(
        'SELECT id, name, agent, url, client_name, created_at, refresh_before FROM event_subscriptions ORDER BY created_at',
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        name: row.name,
        agent: row.agent,
        host: new URL(row.url).host,
        ...(row.client_name ? { clientName: row.client_name } : {}),
        createdAt: iso(row.created_at),
        refreshBefore: iso(row.refresh_before),
      }));
  }

  // MARK: -

  protected meta(key: string): string | null {
    return this.sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', key).toArray()[0]?.value ?? null;
  }

  protected setMeta(key: string, value: string): void {
    this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, value);
  }
}
