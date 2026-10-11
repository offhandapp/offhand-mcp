// Agents that take only email — Instinct, 2026-10-09: it is started by an
// email in its own inbox and speaks no MCP, so it has no grant, no
// list_todos and no set_task_status. Such an agent is a receiver of its own
// kind, `email` (`wakes.ts`): the person connects it from its own tile on
// `/account/connect` by its address alone — it goes by `instinct`, and no
// other agent is connected by email (the human, 2026-10-10) — and a
// task handed to it is sent to it whole, in an email (`agentMail`). Its reply
// is its report: the first word says the status and the rest of the line
// says why (`readReply`), recorded as `set_task_status` would record it
// (`UserStore.receiveMail`).
//
// **It hands work out too** (the human, 2026-10-10): a `hand to:` line in
// a reply gives the task to another of the person's agents, as `assignTo`
// does, and an email to the same address with no task's tag, whose first
// lines say `task:`, adds a task as `add_task` does (`readAddition`). It
// learns that address from the one email it is sent when it is connected
// (`sendAgentWelcome`), before any task.
//
// **The task goes in the email**, where a webhook carries only its id: an
// agent with no grant cannot read it any other way. `Documentation/TRADEOFFS.md`,
// "An agent that takes only email is sent the task, and its reply is its report".
//
// **A reply is known by its address, and its task by its subject.** Every
// email's Reply-To is the agent's one address, `reply+<name>-<secret>@<AGENT_MAIL_DOMAIN>`,
// fixed when it is connected, so its inbox allows it once (the human,
// 2026-10-09). A subaddress of one
// `reply@`, because Email Routing takes a catch-all only on a zone's apex,
// and the domain is a subdomain: one literal rule sends every agent's
// replies to this Worker. The secret is the
// agent's, made here, sealed in the account's store like a webhook's key,
// and indexed in ACCOUNTS by its hash so the reply finds its account; the
// name before it is only for a person reading the address. The task is the
// short id in the subject's `[Offhand 7065FE17]`, or in the quoted email's
// last line when a client dropped the subject. The sender's domain must be
// the agent's address's. A stranger is refused with SMTP's own error and
// never mailed; the agent itself, when its reply cannot be recorded, is
// answered by email with why, once a task an hour (`UserStore.receiveMail`),
// so two mailboxes cannot answer each other for long.

import { agentsWithSample, connectedAgents, findAgent } from './agents';
import { list, listStore, type Env } from './config';
import { agentName, shortID } from './model';
import { agentMail, agentNotice, agentWelcome, MAIL_MARK, MAIL_TAG } from './prompt';

/**
 * Whether this server can connect an agent by email: it can send, it knows
 * where from, it can seal the secret, and it knows which mailboxes it may
 * send to (`mailDomains`) — without that last one there is no tile, rather
 * than a form that mails anybody.
 */
export function mailOn(env: Env): boolean {
  return !!env.AGENT_MAIL && !!env.AGENT_MAIL_DOMAIN && !!env.RECEIVER_KEY && mailDomains(env).length > 0;
}

/**
 * **Only Instinct's own mailboxes are mailed** (`AGENT_MAIL_TO_DOMAINS`,
 * production `mail.instinct.com`), matched whole: `mail.instinct.com.evil.test`
 * is not one. Without it any signed-in account could connect "Instinct" to any
 * address and have offhandapp.com send whatever an agent wrote there, twenty an
 * hour an account — phishing in our name and the account's whole Email Sending
 * quota, which every person's Instinct shares (`Cloud/AGENT-TASKS.md`, "Ready
 * for strangers"). Instinct is the one agent connected by email (the human,
 * 2026-10-10), so its domain is the list.
 */
export function mailDomains(env: Env): string[] {
  return list(env.AGENT_MAIL_TO_DOMAINS).map((domain) => domain.toLowerCase());
}

/** Whether an address is at one of `mailDomains`, the whole domain after its last @. */
export function mailDomainAllowed(address: string, env: Env): boolean {
  return mailDomains(env).includes(address.slice(address.lastIndexOf('@') + 1).trim().toLowerCase());
}

/** Where every agent's tasks are sent from: one sender, so an inbox allows it once. */
export function mailFrom(env: Env): string {
  return `tasks@${env.AGENT_MAIL_DOMAIN}`;
}

/** The longest reply read. A status and a line are a few hundred bytes; a long thread quoted is still well under this. */
export const MAX_REPLY_BYTES = 512 * 1024;
/** The longest note kept from a reply, as `set_task_status` keeps one line. */
const MAX_NOTE = 1000;

/**
 * The address, lowercased, or undefined when it is not one, is one of this
 * server's own (which would mail itself), or is not at one of `mailDomains`.
 */
export function checkAddress(raw: string, env: Env): string | undefined {
  const address = raw.trim().toLowerCase();
  if (address.length > 254 || !/^[^\s@<>()",;:\\[\]]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(address)) return undefined;
  const domain = address.split('@')[1]!;
  const own = env.AGENT_MAIL_DOMAIN?.toLowerCase();
  if (own && (domain === own || domain.endsWith(`.${own}`))) return undefined;
  if (!mailDomainAllowed(address, env)) return undefined;
  return address;
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** A new secret for an agent's reply address: 160 random bits, 32 lowercase letters and digits, as an address keeps them. */
export function newMailSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

/** The ACCOUNTS key a secret is found by: its hash, so the index holds nothing a reply could be forged from. */
export async function secretKey(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return `mailin:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** An agent's one reply address: `reply+`, its name where an address can carry it as it is, then its secret. */
export function replyAddress(agent: string, secret: string, domain: string): string {
  const name = /^[a-z0-9]([a-z0-9._-]{0,38}[a-z0-9])?$/.test(agent) && !agent.includes('..') ? agent : 'agent';
  return `reply+${name}-${secret}@${domain}`;
}

/** The secret a reply was sent to, or undefined for any other address. */
export function readAddress(to: string, domain: string): string | undefined {
  const at = to.lastIndexOf('@');
  if (at < 0 || to.slice(at + 1).toLowerCase() !== domain.toLowerCase()) return undefined;
  return /^reply\+[a-z0-9._-]{1,40}-([a-z2-7]{32})$/i.exec(to.slice(0, at))?.[1]?.toLowerCase();
}

/** The task a reply is about: the subject's tag, or the quoted email's last line. */
export function readTaskID(subject: string, body: string): string | undefined {
  const tagged = new RegExp(`\\[${MAIL_TAG} ([0-9A-F]{8})\\]`, 'i').exec(decodeWords(subject));
  const quoted = new RegExp(`${MAIL_MARK} ([0-9A-F]{8})\\b`, 'i').exec(body);
  return (tagged ?? quoted)?.[1]?.toUpperCase();
}

/** A header's RFC 2047 encoded words, decoded: a subject with a word outside ASCII arrives as `=?UTF-8?B?…?=`. */
export function decodeWords(header: string): string {
  return header.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=\s*(?==\?)?/gi, (_, charset: string, kind: string, text: string) => {
    let bytes: string;
    try {
      bytes = kind.toLowerCase() === 'b'
        ? atob(text)
        : text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (__, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    } catch {
      return text;
    }
    try {
      return new TextDecoder(charset).decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0) & 0xff));
    } catch {
      return bytes;
    }
  });
}

/**
 * Connect an agent by email for this account: kept in its store, and its
 * reply secret indexed here, by hash, so a reply finds the account.
 */
export async function connectEmailAgent(env: Env, userId: string, name: string, address: string): Promise<{ agent?: string; address?: string; refusal?: string }> {
  // A whole address at another domain is told which domain, where
  // `setEmailAgent` would only say it is not a full address.
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address.trim()) && !mailDomainAllowed(address, env)) {
    return { refusal: `Instinct's address ends in @${mailDomains(env).join(' or @')}. Ask Instinct for it in Messages, then choose Connect.` };
  }
  const active =(await connectedAgents(env, userId)).map((agent) => ({ clientID: agent.clientId, name: agent.goesBy }));
  const kept = await listStore(env, userId).setEmailAgent(name, address, active);
  if (!kept.agent || !kept.secret) return { refusal: kept.refusal ?? 'It was not connected.' };
  await env.ACCOUNTS.put(await secretKey(kept.secret), JSON.stringify({ userId, agent: kept.agent }));
  // Its address for new tasks, before any task is handed to it; a failed send is recorded, not a failed connection.
  await listStore(env, userId).welcomeMail(kept.agent).catch(() => undefined);
  return { agent: kept.agent, address: checkAddress(address, env)! };
}

/** Send one task to an agent that takes email. Throws as the binding throws; `UserStore.wakeOnce` records it. */
export async function sendAgentMail(
  env: Env,
  args: { address: string; secret: string; agent: string; by: string; task: { uuid: string; title: string; due?: string | null; details?: string | null }; note?: string },
): Promise<void> {
  const replyTo = replyAddress(args.agent, args.secret, env.AGENT_MAIL_DOMAIN!);
  const { subject, text } = agentMail({
    agent: args.agent,
    by: args.by,
    title: args.task.title,
    taskID: shortID(args.task.uuid),
    replyTo,
    ...(args.task.due ? { due: args.task.due } : {}),
    ...(args.task.details ? { details: args.task.details } : {}),
    ...(args.note ? { note: args.note } : {}),
  });
  await env.AGENT_MAIL!.send({
    to: args.address,
    from: { email: mailFrom(env), name: 'Offhand' },
    replyTo,
    subject,
    text,
    // No `Auto-Submitted`: RFC 3834 has an automatic responder never answer a message that carries it, and the agent
    // is one — Instinct's mailbox refused to reply to `auto-generated` (2026-10-10). The answers to its replies are
    // held to one a task an hour instead (`UserStore.receiveMail`).
  });
}

/**
 * A reply that came to `AGENT_MAIL_DOMAIN` (the Worker's `email` handler).
 * Recorded, or refused with SMTP's permanent error, which says why to
 * whoever sent it; the bounce that makes has no sender, so nothing answers
 * it. An out-of-office reply (`Auto-Submitted: auto-replied`, RFC 3834) or
 * a bounce is dropped unread: it is never a status. An agent's own mail may
 * say `auto-generated`, and is read — it is the agent answering.
 */
export async function receiveAgentMail(message: ForwardableEmailMessage, env: Env, now = Date.now()): Promise<void> {
  const nobody = 'There is no such address at Offhand.';
  if (!mailOn(env)) return message.setReject(nobody);
  const auto = (message.headers.get('auto-submitted') ?? 'no').trim().toLowerCase();
  if (auto.startsWith('auto-replied') || !message.from || /^(mailer-daemon|postmaster)@/i.test(message.from)) return;
  // What Cloudflare found checking the sender, logged as its verdicts and nothing else of the mail: whether a
  // Worker sees them decides if a reply could be known by its sender alone (TRADEOFFS, "An agent that takes only
  // email is sent the task, and its reply is its report").
  console.log(
    JSON.stringify({
      agentMail: 'reply',
      ...senderChecks(message.headers),
      envelopeDomain: message.from.split('@')[1],
      fromDomain: headerAddress(message.headers.get('from') ?? '')?.split('@')[1],
    }),
  );
  const secret = readAddress(message.to, env.AGENT_MAIL_DOMAIN!);
  if (!secret) return message.setReject(nobody);
  const key = await secretKey(secret);
  const held = await env.ACCOUNTS.get<{ userId: string; agent: string }>(key, 'json');
  if (!held) return message.setReject(nobody);
  if (message.rawSize > MAX_REPLY_BYTES) return message.setReject('That reply is too long. Answer in a few lines, without attachments.');
  // **The sender is the From a person reads, as DMARC checks it** — never the envelope's, which a service like
  // Amazon SES sets to a bounce domain of its own (Instinct's replies come from `…@bounce.mail.instinct.com`,
  // 2026-10-10). Where Cloudflare's verdict is there, DMARC must have passed for that From.
  const checks = senderChecks(message.headers);
  if (checks.dmarc && checks.dmarc !== 'pass') {
    return message.setReject("Nothing was recorded: this reply did not pass its sender's DMARC check.");
  }
  // A From that names no one address — two, or none — is no sender at all; only a message without one falls back.
  const from = message.headers.get('from');
  const sender = from === null ? message.from : headerAddress(from);
  if (!sender) return message.setReject('Nothing was recorded: send the reply from one address.');
  // What it says is read only now, and a reply the store finds is the agent's own but cannot record is answered
  // by email, not refused (`UserStore.receiveMail`).
  const body = readMime(new Uint8Array(await new Response(message.raw).arrayBuffer()));
  const text = body.text || htmlText(body.html);
  const subject = decodeWords(message.headers.get('subject') ?? '');
  const task = readTaskID(subject, `${text}\n${body.html}`);
  // With a task's tag it answers that task; without one it may add a task (`readAddition`).
  const reply = task ? readReply(text) : undefined;
  const addition = task ? undefined : readAddition(text);
  const named = reply?.handTo ?? addition?.handTo;
  const assign = named ? await handTo(env, held.userId, held.agent, named) : undefined;
  const outcome = await listStore(env, held.userId).receiveMail(held.agent, secret, sender, { task, reply, addition, assign, subject }, now);
  // A secret its agent no longer has: the index forgets it, so the next try is a plain "no such address".
  if (outcome.gone) await env.ACCOUNTS.delete(key);
  if (outcome.refusal) message.setReject(outcome.refusal);
}

/**
 * Why a reply from the agent itself was not recorded, as the email that
 * answers it says (`UserStore.receiveMail`): SMTP's refusal never reached
 * Instinct's mailbox with its reason (2026-10-10), so it learned only that
 * it had bounced, and the task waited.
 */
export const NOT_RECORDED = {
  noTask:
    `its subject has no task's [${MAIL_TAG} …] tag, so it answers no task, and none of its first lines begins ` +
    'with task:, so it adds none',
  noStatus: 'none of its first lines begins with done, need_review, blocked or in_progress',
  notYours: 'that task is no longer yours: the person, or the agent that gave it to you, has it now',
  handToSelf: 'its hand to: line names you. Name another agent, or leave the line out',
  handDone: 'done finishes the task, so there is nothing to hand on. Leave out the hand to: line, or say blocked',
  noAgent: (name: string) => `none of the person's agents on Offhand goes by "${name}". Ask the person which name to use`,
};

/**
 * The agent a `hand to:` line names, by the name it goes by, or why it is
 * not recorded — as `assignee` finds one for `assignTo`, but **never with the
 * names of the person's other agents**: an email agent is sent a task and
 * nothing more of the account (offhandapp.com/privacy), and the person's own
 * word for an agent finds it. A failed read of the agents passes the name
 * through, as `assignee` does.
 */
async function handTo(env: Env, userId: string, agent: string, named: string): Promise<{ to?: string; refusal?: string }> {
  if (named.toLowerCase() === 'me' || agentName(named) === agent) return { refusal: NOT_RECORDED.handToSelf };
  const connected = await agentsWithSample(env, userId).catch(() => undefined);
  if (!connected) return { to: named };
  const found = findAgent(connected, named);
  return found ? { to: found.goesBy } : { refusal: NOT_RECORDED.noAgent(named) };
}

/** A refusal `report` or `addTask` words for an agent on /mcp, in the words of the line an email agent writes. */
export function inMailWords(refusal: string): string {
  return refusal.replace(/\bassignTo\b/g, 'the hand to: line');
}

/** Tell an agent its reply was not recorded, and why. Throws as the binding throws; `UserStore.wakeOnce` records it. */
export async function sendAgentNotice(
  env: Env,
  args: { address: string; secret: string; agent: string; subject: string; taskID?: string; reason: string },
): Promise<void> {
  const replyTo = replyAddress(args.agent, args.secret, env.AGENT_MAIL_DOMAIN!);
  const { subject, text } = agentNotice({
    subject: args.subject,
    reason: args.reason,
    replyTo,
    ...(args.taskID ? { taskID: args.taskID } : {}),
  });
  await env.AGENT_MAIL!.send({
    to: args.address,
    from: { email: mailFrom(env), name: 'Offhand' },
    replyTo,
    subject,
    text,
  });
}

/** Send an agent just connected the address its own emails go to. Throws as the binding throws; `UserStore.wakeOnce` records it. */
export async function sendAgentWelcome(env: Env, args: { address: string; secret: string; agent: string }): Promise<void> {
  const replyTo = replyAddress(args.agent, args.secret, env.AGENT_MAIL_DOMAIN!);
  const { subject, text } = agentWelcome({ agent: args.agent, replyTo, from: mailFrom(env) });
  await env.AGENT_MAIL!.send({ to: args.address, from: { email: mailFrom(env), name: 'Offhand' }, replyTo, subject, text });
}

/** The address in a From header — `Name <a@b.c>` or a bare one — or undefined. */
export function headerAddress(header: string): string | undefined {
  const value = decodeWords(header).trim();
  const address = /<([^<>\s]+@[^<>\s]+)>/.exec(value)?.[1] ?? /^[^\s<>@]+@[^\s<>@]+$/.exec(value)?.[0];
  return address?.toLowerCase();
}

/** The verdicts of the sender checks a header records — `dmarc=pass` and the like — and which header said them. */
export function senderChecks(headers: Headers): { from?: string; dmarc?: string; spf?: string; dkim?: string } {
  for (const name of ['authentication-results', 'arc-authentication-results']) {
    const value = headers.get(name);
    if (!value) continue;
    const verdict = (check: string) => new RegExp(`\\b${check}=([a-z]+)`, 'i').exec(value)?.[1]?.toLowerCase();
    const found = { dmarc: verdict('dmarc'), spf: verdict('spf'), dkim: verdict('dkim') };
    return { from: name, ...Object.fromEntries(Object.entries(found).filter(([, v]) => v)) };
  }
  return {};
}

// MARK: - Reading a reply

export type ReplyStatus = 'done' | 'blocked' | 'in_progress' | 'need_review';

/** How many of a reply's first lines may carry its status: a greeting, a draft, then the word. */
const STATUS_LINES = 4;
/** The longest details kept from a new task, as `add_task` takes them. */
const MAX_DETAILS = 10000;

/**
 * A line that gives the task to another agent — `hand to: muse` — and the
 * name it gives, as `assignTo` takes one. **Never a bare `to:`** (2026-10-10):
 * an email draft, the work an email agent most often hands back, begins with
 * one.
 */
const HAND_TO = /^(?:hand|assign|pass)(?:\s+it)?(?:\s+(?:on|over|off))?\s+to[*_`]*\s*[:：][*_`]*\s*@?(.+?)[\s.]*$/i;
/** The line a new task's email begins with: `task: <the task>`. */
const TASK_LINE = /^(?:new\s+)?task[*_`]*\s*[:：][*_`]*\s*(.+)$/i;

/** A line without the markdown an agent puts before a word: bullets, bold, headings. */
const bare = (line: string) => line.trim().replace(/^[*_#`\s-]+/, '');

/** The name a `hand to:` line gives, or undefined for any other line. */
function handToIn(line: string): string | undefined {
  const named = HAND_TO.exec(bare(line))?.[1]?.replace(/^["'`*_]+|["'`*_]+$/g, '').trim();
  return named && named.length <= 100 ? named : undefined;
}

/**
 * An email's own lines, above anything it quotes: below them are Offhand's
 * own words, which say every status there is and every line form. Offhand's
 * emails begin with `MAIL_MARK`, so one quoted without `>` stops here too.
 */
function unquoted(text: string): string[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const next = lines[i + 1] ?? '';
    if (/^\s*>/.test(line)) break;
    if (/^\s*On\b.*\bwrote:\s*$/.test(line) || (/^\s*On\b/.test(line) && /\bwrote:\s*$/.test(next))) break;
    if (/^\s*-{2,}\s*(Original Message|Forwarded message)/i.test(line) || /^\s*_{10,}\s*$/.test(line) || line === '-- ') break;
    if (/^\s*From:\s/i.test(line) && kept.some((one) => one.trim())) break;
    if (line.trim() === MAIL_MARK || line.trim().startsWith(`${MAIL_MARK} `)) break;
    // Offhand's own email, quoted without `>` from its first line: it names every status there is.
    if (/ a task on the person's Offhand to-do list\./.test(line)) break;
    kept.push(line);
  }
  return kept;
}

/** An email's own lines with its `hand to:` line taken out, and the name that line gives. */
function withoutHandTo(text: string): { lines: string[]; handTo?: string } {
  let handTo: string | undefined;
  const lines: string[] = [];
  for (const line of unquoted(text)) {
    const named = handToIn(line);
    if (named) handTo ??= named;
    else lines.push(line);
  }
  return { lines, ...(handTo ? { handTo } : {}) };
}

/**
 * The status and note a reply gives, or undefined when none of its first
 * lines begins with a status. Read above the quoted email only: below it are
 * Offhand's own words, which say every status there is. **Not only the first
 * line** (2026-10-10): Instinct put its draft first and the status after it,
 * and an agent may open with a greeting, so the first `STATUS_LINES` lines are
 * looked at, a `Status:` before the word is allowed, and the note is the
 * whole reply but the status word and a greeting line. A `hand to:` line
 * anywhere in it gives the task on, as `set_task_status(assignTo:)` does, and
 * is no part of the note.
 */
export function readReply(text: string): { status: ReplyStatus; note: string; handTo?: string } | undefined {
  const { lines, handTo } = withoutHandTo(text);
  const words = lines.map((line) => line.trim()).filter(Boolean);
  let at = -1;
  let match: RegExpExecArray | null = null;
  for (let index = 0; index < Math.min(words.length, STATUS_LINES) && !match; index++) {
    const line = bare(words[index]!).replace(/^status\s*[:—–-]\s*/i, '').replace(/^[*_`\s]+/, '');
    match = /^(done|blocked|needs?[\s_-]?review|in[\s_-]?progress)(?![\w-])[\s:.,;!*_`—–-]*(.*)$/i.exec(line);
    at = index;
  }
  if (!match) return undefined;
  const said = match[1]!.toLowerCase();
  const status: ReplyStatus = said.startsWith('need') ? 'need_review' : said.startsWith('in') ? 'in_progress' : (said as ReplyStatus);
  const greeting = (line: string) => /^(hi|hello|hey|dear)\b[^.!?]{0,40}[,.!]?$/i.test(line);
  const before = words.slice(0, at).filter((line) => !greeting(line));
  let note = [...before, match[2]!, ...words.slice(at + 1)].join(' ').replace(/\s+/g, ' ').trim();
  if (note.length > MAX_NOTE) {
    const cut = note.lastIndexOf(' ', MAX_NOTE - 1);
    note = `${note.slice(0, cut > 0 ? cut : MAX_NOTE - 1)}…`;
  }
  return { status, note, ...(handTo ? { handTo } : {}) };
}

/**
 * The task an email with no task's tag adds, as `add_task` would (the human,
 * 2026-10-10), or undefined when none of its first lines begins
 * `task:`. The title is that line's; the details are the lines after it,
 * paragraphs kept; a `hand to:` line anywhere names the agent it is for.
 * **The line is asked for, never guessed**: an untagged "thanks" is not a
 * task, and a reply whose subject lost its tag is answered, not added.
 */
export function readAddition(text: string): { title: string; details?: string; handTo?: string } | undefined {
  const { lines, handTo } = withoutHandTo(text);
  let seen = 0;
  for (let index = 0; index < lines.length && seen < STATUS_LINES; index++) {
    const line = bare(lines[index]!);
    if (!line) continue;
    seen++;
    const title = TASK_LINE.exec(line)?.[1]?.replace(/[*_`\s]+$/, '').trim();
    if (!title) continue;
    const details = lines.slice(index + 1).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_DETAILS);
    return { title, ...(details ? { details } : {}), ...(handTo ? { handTo } : {}) };
  }
  return undefined;
}

/** An HTML body as text: quoted blocks out, lines where the markup breaks them. */
export function htmlText(html: string): string {
  if (!html) return '';
  let text = html.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '');
  // Quoted mail is a blockquote, or Gmail's div around one; nested ones go innermost first.
  for (let pass = 0; pass < 10 && /<blockquote/i.test(text); pass++) {
    text = text.replace(/<blockquote\b[^>]*>(?:(?!<blockquote)[\s\S])*?<\/blockquote>/gi, '\n');
  }
  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&');
  return text;
}

// MARK: - MIME, as much of it as a reply needs

/**
 * The first plain-text and the first HTML part of a message, decoded. No
 * library: a reply is a handful of headers and one or two text parts, and
 * the rule is no dependency without the human's yes. Attachments are
 * skipped, and so is anything nested deeper than any mail client nests.
 */
export function readMime(raw: Uint8Array): { text: string; html: string } {
  const found = { text: '', html: '' };
  walk(binary(raw), found, 0);
  return found;
}

function binary(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
}

function walk(part: string, found: { text: string; html: string }, depth: number): void {
  if (depth > 8 || (found.text && found.html)) return;
  const split = /\r?\n\r?\n/.exec(part);
  const head = split ? part.slice(0, split.index) : part;
  const body = split ? part.slice(split.index + split[0].length) : '';
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  const type = headers.get('content-type') ?? 'text/plain';
  const mime = type.split(';')[0]!.trim().toLowerCase();
  const params = new Map<string, string>();
  for (const match of type.matchAll(/;\s*([\w-]+)\s*=\s*(?:"([^"]*)"|([^;\s]*))/g)) {
    params.set(match[1]!.toLowerCase(), match[2] ?? match[3] ?? '');
  }
  if (mime.startsWith('multipart/')) {
    const boundary = params.get('boundary');
    if (!boundary) return;
    const pieces = body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*\\r?\\n?`));
    for (const piece of pieces.slice(1)) if (piece.trim()) walk(piece, found, depth + 1);
    return;
  }
  if (/^attachment/i.test(headers.get('content-disposition') ?? '')) return;
  if (mime !== 'text/plain' && mime !== 'text/html') return;
  const key = mime === 'text/plain' ? 'text' : 'html';
  if (found[key]) return;
  const encoding = (headers.get('content-transfer-encoding') ?? '').toLowerCase();
  let bytes = body;
  if (encoding === 'base64') {
    try {
      bytes = atob(body.replace(/[^A-Za-z0-9+/=]/g, ''));
    } catch {
      return;
    }
  } else if (encoding === 'quoted-printable') {
    bytes = body.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  const array = Uint8Array.from(bytes, (c) => c.charCodeAt(0) & 0xff);
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(params.get('charset') || 'utf-8');
  } catch {
    decoder = new TextDecoder('utf-8');
  }
  found[key] = decoder.decode(array);
}
