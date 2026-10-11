// Files with a task (`Cloud/AGENT-FILES.md`): an agent names the files it
// hands over in `add_task` or `set_task_status`, uploads each to the URL the
// answer gives, and the agent it is for reads a download URL on the task's
// row in `list_todos`.
//
// **A file never passes through a model.** A tool argument or answer is read
// by the model, and a megabyte of image is about 340 000 tokens in base64; a
// URL is one line. So the bytes go over plain HTTP, by the agent's own `curl`
// or fetch, to `/files/<account>/<id>` — signed here, good for 15 minutes to
// upload once and 10 to download — and the model sees the name, type, size
// and URL.
//
// **A download link is anybody's who holds it**, so it is short, and it stops
// working the moment its task leaves the list, whatever its signature says
// (`UserStore.fileReadable`); the bytes stay a week for an undo. Who left a
// file is the connection that did, never a name an agent passes.
//
// **Off until both halves are bound**: the `FILES` bucket and `FILES_KEY`
// (`filesEnabled`). Keeping files widens what Offhand Cloud keeps, so
// production takes them the day the privacy page says so
// (`Marketing/CLAIMS.md`, "The legal pages stay put"); until then /mcp offers
// no `files` argument and these routes answer 404.
//
// **A file is never shown as a page.** Every download is an attachment with
// its stored type, `nosniff` and a sandboxing CSP, from `FILES_ORIGIN` where
// it is set (`files.offhandapp.com`), so an uploaded HTML or SVG file cannot
// run as offhandapp.com. The server never opens, runs or scans a file.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { listStore, origin, type Env } from './config';
import { apiError, json } from './http';

/** One file: a screenshot, a script, a short clip; not a dataset. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_FILES_PER_TASK = 10;
/** One account's files together: about $0.015 a month at R2's price. */
export const MAX_ACCOUNT_FILE_BYTES = 1024 * 1024 * 1024;
/** How long an upload URL works; it works once. */
export const UPLOAD_URL_MS = 15 * 60 * 1000;
/**
 * How long a download URL works: long enough to fetch it at once, short
 * enough that one pasted into a chat or a log is soon nothing. A listing
 * hands out fresh ones.
 */
export const DOWNLOAD_URL_MS = 10 * 60 * 1000;
/** A file named and never uploaded is forgotten after this. */
export const PENDING_FILE_MS = 60 * 60 * 1000;
/** A file outlives its task by this, so an undo on a device does not lose it. */
export const GONE_TASK_FILE_MS = 7 * 24 * 60 * 60 * 1000;
/** A file on a task finished this long ago is removed; the person keeps it elsewhere. */
export const DONE_TASK_FILE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The types kept, by the extension a name may give instead: images, PDF, and
 * plain text. A script is plain text — data, never run here, and the brief
 * says to ask the human before running one another agent left.
 */
const BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  pdf: 'application/pdf',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  sh: 'text/plain',
  py: 'text/plain',
  js: 'text/plain',
  mjs: 'text/plain',
  ts: 'text/plain',
  swift: 'text/plain',
  rb: 'text/plain',
  go: 'text/plain',
  rs: 'text/plain',
  sql: 'text/plain',
  yaml: 'text/plain',
  yml: 'text/plain',
  toml: 'text/plain',
  diff: 'text/plain',
  patch: 'text/plain',
};
export const FILE_TYPES = new Set(Object.values(BY_EXTENSION));

/** A file as an agent names it in a tool call. */
export interface FileArgs {
  name: string;
  type?: string;
  size: number;
}

/** A file checked and given its id, before it is recorded. */
export interface FileDeclared {
  id: string;
  name: string;
  type: string;
  size: number;
}

/** What the agent naming a file is answered with, per file. */
export interface FileUpload extends FileDeclared {
  uploadUrl: string;
  expires: string;
}

/** Whether this Worker keeps files: the bucket and the signing key, both. */
export function filesEnabled(env: Env): boolean {
  return !!env.FILES && !!env.FILES_KEY;
}

/**
 * The files an agent named, checked whole: a refusal names the first one
 * wrong and what to do. A name keeps its last path part and loses control
 * characters; a type left out is read from the name's extension.
 */
export function checkFiles(files: FileArgs[]): { files: FileDeclared[] } | { refusal: string } {
  if (files.length > MAX_FILES_PER_TASK) {
    return { refusal: `A task takes at most ${MAX_FILES_PER_TASK} files; ${files.length} were named.` };
  }
  const checked: FileDeclared[] = [];
  for (const file of files) {
    const name = file.name
      .split(/[\\/]/)
      .pop()!
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 200);
    if (!name || name === '.' || name === '..') return { refusal: `"${file.name}" is not a file name.` };
    const extension = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
    const type = (file.type?.split(';')[0]?.trim().toLowerCase() || BY_EXTENSION[extension]) ?? '';
    if (!FILE_TYPES.has(type)) {
      return {
        refusal:
          `${name}: Offhand keeps images (PNG, JPEG, WebP, GIF, HEIC), PDF and plain text (scripts, Markdown, ` +
          'JSON, CSV) — give a type it keeps, or put the file where you keep your work and its link in the note.',
      };
    }
    if (!Number.isInteger(file.size) || file.size < 1) return { refusal: `${name}: size is its length in bytes.` };
    if (file.size > MAX_FILE_BYTES) {
      return {
        refusal:
          `${name} is ${megabytes(file.size)}; a file here is at most ${megabytes(MAX_FILE_BYTES)}. Put it ` +
          'where you keep your work and its link in the note.',
      };
    }
    checked.push({ id: crypto.randomUUID().toUpperCase(), name, type, size: file.size });
  }
  return { files: checked };
}

export function megabytes(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/** Where the bytes live in the bucket: one prefix per account, which deletion empties. */
export function fileKey(account: string, id: string): string {
  return `${account}/${id}`;
}

function filesOrigin(env: Env): string {
  return (env.FILES_ORIGIN || origin(env)).replace(/\/+$/, '');
}

function signature(env: Env, method: 'PUT' | 'GET', account: string, id: string, expires: number): string {
  return createHmac('sha256', env.FILES_KEY!).update(`${method}\n${account}/${id}\n${expires}`).digest('base64url');
}

/**
 * A URL that does one thing to one file until `expires`: PUT its bytes, or
 * GET them. Signed rather than kept, so a listing mints them without a write.
 */
export function signedFileURL(env: Env, method: 'PUT' | 'GET', account: string, id: string, now: number): { url: string; expires: string } {
  const expires = now + (method === 'PUT' ? UPLOAD_URL_MS : DOWNLOAD_URL_MS);
  const sig = signature(env, method, account, id, expires);
  return {
    url: `${filesOrigin(env)}/files/${encodeURIComponent(account)}/${encodeURIComponent(id)}?exp=${expires}&sig=${sig}`,
    expires: new Date(expires).toISOString(),
  };
}

function signedFor(env: Env, method: 'PUT' | 'GET', account: string, id: string, url: URL, now: number): boolean {
  const expires = Number(url.searchParams.get('exp'));
  const given = url.searchParams.get('sig') ?? '';
  if (!Number.isFinite(expires) || expires < now) return false;
  const wanted = Buffer.from(signature(env, method, account, id, expires));
  const offered = Buffer.from(given);
  return offered.length === wanted.length && timingSafeEqual(offered, wanted);
}

/** `attachment`, with the name in ASCII for old clients and whole in `filename*`. */
export function attachment(name: string): string {
  const plain = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** `/files/<account>/<id>`: the upload and the download. Anything else is not ours. */
export async function handleFiles(request: Request, env: Env, now = Date.now()): Promise<Response | null> {
  const url = new URL(request.url);
  const match = /^\/files\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (!url.pathname.startsWith('/files/')) return null;
  if (!match || !filesEnabled(env)) return apiError(404, 'not_found', 'There is no file here.');
  const account = decodeURIComponent(match[1]!);
  const id = decodeURIComponent(match[2]!);
  if (request.method === 'PUT') {
    if (!signedFor(env, 'PUT', account, id, url, now)) {
      return apiError(403, 'expired', 'This upload link has expired or is not one this server gave. Name the file again for a new one.');
    }
    return upload(request, env, account, id, now);
  }
  if (request.method === 'GET' || request.method === 'HEAD') {
    if (!signedFor(env, 'GET', account, id, url, now)) {
      return apiError(403, 'expired', 'This link has expired. list_todos gives a new one.');
    }
    return download(request, env, account, id);
  }
  return apiError(405, 'method_not_allowed', 'PUT a file to its upload link; GET it from its download link.');
}

/**
 * Streamed to the bucket through a `FixedLengthStream` of the size the agent
 * named, so a body longer or shorter than that fails rather than being kept,
 * and hashed on the way. The record goes `ready` only after the bytes are in.
 */
async function upload(request: Request, env: Env, account: string, id: string, now: number): Promise<Response> {
  const store = listStore(env, account);
  const claim = await store.claimFileUpload(id, now);
  if ('refusal' in claim) return apiError(claim.status, claim.code, claim.refusal);
  const release = () => store.releaseFileUpload(id);
  const declared = request.headers.get('Content-Length');
  if ((declared !== null && Number(declared) !== claim.size) || !request.body) {
    await release();
    return apiError(400, 'wrong_size', `This upload is ${claim.size} bytes, the size it was named with; send exactly those.`);
  }
  const fixed = new FixedLengthStream(claim.size);
  const digest = new crypto.DigestStream('SHA-256');
  const body = request.body;
  // Read by hand into the bucket's stream and the hash, so every failure —
  // a body too long, too short, or cut off — lands here and nowhere unhandled.
  const pump = async () => {
    const reader = body.getReader();
    const into = fixed.writable.getWriter();
    const hashing = digest.getWriter();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await hashing.write(value);
        await into.write(value);
      }
      await hashing.close();
      await into.close();
    } catch (error) {
      await into.abort(error).catch(() => {});
      await reader.cancel().catch(() => {});
      throw error;
    }
  };
  // Settled both, so the half that fails second is not left unhandled.
  const [piped, kept] = await Promise.allSettled([
    pump(),
    env.FILES!.put(fileKey(account, id), fixed.readable, {
      httpMetadata: { contentType: claim.type, contentDisposition: attachment(claim.name) },
    }),
  ]);
  if (piped.status === 'rejected' || kept.status === 'rejected') {
    await release();
    return apiError(400, 'wrong_size', `This upload is ${claim.size} bytes, the size it was named with; send exactly those.`);
  }
  const sha256 = [...new Uint8Array(await digest.digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const done = await store.fileUploaded(id, sha256, now);
  if (!done.file) {
    // Its task or the account went while the bytes were on their way.
    await env.FILES!.delete(fileKey(account, id));
    return apiError(404, 'gone', 'The task this file was for is gone, so it was not kept.');
  }
  // The agent the task is for was not woken while its files were on their
  // way (`add_task`); the last of them wakes it.
  if (done.wake) await store.wake(done.file.task, done.wake.to, now, done.wake);
  return json({ id, name: done.file.name, type: done.file.type, size: done.file.size, sha256 });
}

async function download(request: Request, env: Env, account: string, id: string): Promise<Response> {
  if (!(await listStore(env, account).fileReadable(id))) return apiError(404, 'gone', 'This file is no longer kept.');
  const object = request.method === 'HEAD' ? await env.FILES!.head(fileKey(account, id)) : await env.FILES!.get(fileKey(account, id));
  if (!object) return apiError(404, 'gone', 'This file is no longer kept.');
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('Content-Type', object.httpMetadata?.contentType ?? 'application/octet-stream');
  headers.set('Content-Disposition', object.httpMetadata?.contentDisposition ?? 'attachment');
  headers.set('Content-Length', String(object.size));
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "sandbox; default-src 'none'");
  headers.set('Cache-Control', 'private, no-store');
  headers.set('ETag', object.httpEtag);
  return new Response('body' in object ? (object as R2ObjectBody).body : null, { headers });
}
