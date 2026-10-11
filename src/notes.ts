// What an answer adds for the agent that called, from what this server knows
// of it: one line after the answer for each note that applies. An agent's own
// side — a schedule, a script, the tools its app keeps — is out of this
// server's reach, and its answers are the one place a deploy reaches every
// connected agent at its next call (`Cloud/AGENT-TASKS.md`, "Notes in an
// agent's answers"). A change on an agent's platform is met here with one
// more note, not a new mechanism.
//
// A note says what the server knows and the person's step, as the tools'
// words do (`prompt.ts`): it is an answer, not an order. One that holds
// until the person acts carries a pace, so an agent that checks hourly is
// not told the same thing every hour; the store keeps when each was last
// said, by the agent's OAuth client (`UserStore.noteSaid`).

import type { ToolsHeld } from './taskstore';
import { refreshNote, type ToolShape } from './tools';

/** What the store knows of the calling agent when it answers (`UserStore.agentFacts`). */
export interface AgentFacts {
  /** The older tools its app holds. */
  toolsHeld?: ToolsHeld;
  /** The way the person gave this server to start it — a webhook or a Claude routine, not email — and its last call. */
  receiver?: { host: string; lastWake?: { at: string; ok: boolean } };
  /** Whether this call is a check: a listing with since, not one task. */
  check?: boolean;
  /** When each paced note was last said to it. */
  said: Record<string, string>;
}

/** One note: its name, how long before it is said again (unpaced: every answer it applies to), and its words. */
interface AgentNote {
  id: string;
  every?: number;
  say(facts: AgentFacts, served: ToolShape | undefined, now: number): string | undefined;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long after a wake a check is taken for the woken run's own, not a schedule's. */
export const WOKEN_RUN_MS = 15 * 60 * 1000;

export const AGENT_NOTES: AgentNote[] = [
  // An app holding older tools than these: what it lacks, every answer until
  // it lists them again (`tools.ts`).
  {
    id: 'refresh',
    say: (facts, served) => {
      if (!facts.toolsHeld || !served) return undefined;
      try {
        return refreshNote(JSON.parse(facts.toolsHeld.shape) as ToolShape, facts.toolsHeld.at, served);
      } catch {
        return undefined;
      }
    },
  },
  // **A schedule a webhook has made needless.** An agent connected before
  // its platform could be woken was asked to check on a schedule — Grok Bot
  // hourly, each check a model run of about 100 000 tokens (`AGENT-TASKS.md`,
  // the board). Once the person gives it a webhook, the schedule goes on
  // running on the agent's side, where this server cannot stop it. So a
  // check from an agent whose last wake got through, and long enough after
  // it not to be the woken run, says so once a day until the person turns
  // the schedule off.
  {
    id: 'schedule',
    every: DAY_MS,
    say: (facts, _served, now) => {
      const last = facts.receiver?.lastWake;
      if (!facts.check || !last?.ok || now - Date.parse(last.at) < WOKEN_RUN_MS) return undefined;
      return (
        `Offhand starts you through the webhook at ${facts.receiver!.host} when a task is handed to you or ` +
        `handed back, and its last call on ${last.at.slice(0, 10)} got through. A check on a schedule only hears ` +
        'sooner about work you handed out that another agent finished, and each check is a model run. Tell the ' +
        'person they can turn the schedule off, or make it rarer.'
      );
    },
  },
];

/** The lines an answer carries for its caller, and the paced notes among them, for the store to keep as said. */
export function notesFor(facts: AgentFacts | undefined, served: ToolShape | undefined, now = Date.now()): { lines: string[]; said: string[] } {
  const lines: string[] = [];
  const said: string[] = [];
  if (!facts) return { lines, said };
  for (const note of AGENT_NOTES) {
    const last = facts.said[note.id];
    if (note.every !== undefined && last && now - Date.parse(last) < note.every) continue;
    const line = note.say(facts, served, now);
    if (!line) continue;
    lines.push(line);
    if (note.every !== undefined) said.push(note.id);
  }
  return { lines, said };
}
