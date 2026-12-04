// Self-service feedback automation: testers start "Generate suggestions" and
// "Build" from /feedback; this backend submits fixed jobs to the private agent
// platform and writes the validated result back to the feedback entry.
//
// Build: the chosen option is claimed first (New -> In progress, interpretation
// recorded, `build` bound to the job key, option and dev revision), then sent to
// the platform's isolated worker one at a time. A finished build becomes a
// static preview on a separate origin (FEEDBACK_PREVIEW_ORIGIN/<run>/, files in
// FEEDBACK_PREVIEW_DIR, no feedback routes or cookies) and a candidate commit on
// a local branch `feedback/<item>-<run>` in AUTOMATION_SOURCE_REPO; the patch and
// check output stay beside the job store. Nothing is pushed by a build: the item
// stays In progress until the tester accepts it.
//
// Merge (FEEDBACK_MERGE_REMOTE set): a tester merges a built item into `dev`. When
// dev has not moved since the build, the checked candidate commit itself is pushed;
// otherwise the change is combined with the newer dev (git merge-tree, no checkout)
// and a conflict is refused. Only `dev` is ever pushed, never forced, one merge at a
// time; the commit is recorded as `interpretation.commit`. Repeating a merge finds
// the change already on dev and only records it.
//
// The browser only names item IDs. Everything sent to the platform (the bounded
// snapshot of the entry, VISION.md and relevant source at a pinned dev revision,
// the screenshot's digest) is built here, and the platform fixes prompts, models
// and budgets per workflow. Screenshots never travel in a job: the platform's
// model host fetches them by digest from GET /__feedback/internal/media/<sha256>
// (bearer token, nginx allows only the model host), which serves only images of
// jobs still running.
//
// Jobs are durable and shared by the production and development servers (both
// run on this host, with separate clones of the same feedback repo): one JSON
// file, FEEDBACK_AUTOMATION_FILE, changed only under a lock file. A second click
// in either view returns the job that is already active. Writeback is retried
// until it is committed and pushed, and is skipped (state "stale") when the
// entry changed while the job ran.
//
// Env: AGENT_PLATFORM_URL (unset = automation off), AGENT_PLATFORM_TOKEN_FILE,
//      AGENT_PLATFORM_CA, FEEDBACK_MEDIA_TOKEN_FILE, AUTOMATION_SOURCE_REPO (the dev
//      checkout whose HEAD is the pinned revision), FEEDBACK_AUTOMATION_FILE
//      (default ~/.local/state/irie-vibes/automation.json),
//      FEEDBACK_ALLOWED_ORIGINS (extra origins, comma separated, for local testing),
//      AUTOMATION_SERVICE (name recorded as writer), AUTOMATION_DAILY_RUNS (default 50),
//      FEEDBACK_PREVIEW_DIR and FEEDBACK_PREVIEW_ORIGIN (both set = Build is on),
//      FEEDBACK_MERGE_REMOTE (git URL of the site repository; set = Merge is on).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { dirname, extname, join, posix, resolve } from 'node:path';
import { promisify } from 'node:util';

export const SUGGEST_WORKFLOW = 'irie-feedback-suggestions';
export const BUILD_WORKFLOW = 'irie-feedback-build';
export const MAX_SUGGEST_BATCH = 5;
export const MAX_BUILD_BATCH = 3;
export const MAX_MERGE_BATCH = 3;
const MAX_ACTIVE_SUGGEST = 5;
const MAX_SENT_BUILDS = 1; // builds on the platform at a time; the rest wait here ("queued")
const PREVIEW_KEEP = 30;
// waiting: a build not yet sent; collecting: a finished build being unpacked.
const ACTIVE = new Set(['waiting', 'submitting', 'running', 'collecting', 'writing']);
const SENT = new Set(['submitting', 'running', 'collecting', 'writing']);
const WORKFLOWS = { suggest: SUGGEST_WORKFLOW, build: BUILD_WORKFLOW };
const EDIT_PATH = /^(?:src|content)\/[A-Za-z0-9_.[\]/-]{1,180}\.(?:astro|ts|js|mjs|css|json|md|yml|yaml|svg)$/;
const WRITE_CLAIM_MS = 2 * 60 * 1000;
// A build sends the site's own source; the platform picks the files the change needs from it.
const BUILD_FILES_CAP = 300000;
const BUILD_FILE_CAP = 60000;
const BUILD_SOURCE_CAP = 390000;
// Not part of the site: the feedback tool itself and generated data.
const SITE_SKIP = /^(?:src\/feedback\/|src\/integrations\/feedback\.ts$|src\/pages\/feedback(?:\/|\.astro$)|src\/data\/generated\/)/;
const HISTORY_MAX = 20;
const UNDO_EDITS = 40;
const UNDO_FIND = 18000;
const FILE_CAP = 8000;
const FILES_CAP = 22000;
const IMAGE_TYPES = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_IMAGE_BYTES = 4_000_000;
const SHA256 = /^[0-9a-f]{64}$/;

const run = promisify(execFile);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

export class AutomationError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const automationEnabled = () => Boolean(process.env.AGENT_PLATFORM_URL);
export const buildsEnabled = () => automationEnabled() && Boolean(process.env.FEEDBACK_PREVIEW_DIR && process.env.FEEDBACK_PREVIEW_ORIGIN);
export const mergeEnabled = () => buildsEnabled() && Boolean(process.env.FEEDBACK_MERGE_REMOTE);
const serviceName = () => process.env.AUTOMATION_SERVICE || `pid-${process.pid}`;
const dailyLimit = () => Number(process.env.AUTOMATION_DAILY_RUNS) || 50;

// ---- Durable job store ------------------------------------------------------

function storeFile() {
  return resolve(process.env.FEEDBACK_AUTOMATION_FILE || join(process.env.HOME || process.cwd(), '.local/state/irie-vibes/automation.json'));
}

async function readStore(file) {
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    return { jobs: data.jobs && typeof data.jobs === 'object' ? data.jobs : {}, seq: data.seq && typeof data.seq === 'object' ? data.seq : {}, days: data.days && typeof data.days === 'object' ? data.days : {}, deletions: data.deletions || {} };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { jobs: {}, seq: {}, days: {}, deletions: {} };
  }
}

// Runs `change(data)` with the store locked; the store is written back atomically.
export async function withStore(change) {
  const file = storeFile();
  const lock = `${file}.lock`;
  await mkdir(dirname(file), { recursive: true });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await (await open(lock, 'wx')).close();
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const info = await stat(lock).catch(() => null);
      if (info && Date.now() - info.mtimeMs > 30000) {
        await rm(lock, { force: true });
        continue;
      }
      if (attempt > 400) throw new AutomationError(503, 'Automation is busy. Try again.');
      await sleep(25);
    }
  }
  try {
    const data = await readStore(file);
    const result = await change(data);
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    await rename(temporary, file);
    return result;
  } finally {
    await rm(lock, { force: true });
  }
}

const jobKey = (id, kind) => `${id}:${kind}`;

// What testers see: no tokens, keys or paths.
export function publicJob(job) {
  if (!job) return undefined;
  const state = ['waiting', 'submitting'].includes(job.state) ? 'queued' : ['collecting', 'writing'].includes(job.state) ? 'running' : job.state;
  return {
    kind: job.kind,
    state: job.platformStatus === 'queued' && state === 'running' ? 'queued' : state,
    runId: job.runId || '',
    startedAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(job.error ? { error: job.error } : {}),
    ...(job.mode ? { mode: job.mode } : {}),
    ...(job.option ? { option: job.option } : {}),
    ...(job.code ? { code: job.code } : {}),
  };
}

// ---- Agent platform client ----------------------------------------------------

let caCache;
function platformCa() {
  if (!process.env.AGENT_PLATFORM_CA) return undefined;
  caCache ??= readFileSync(process.env.AGENT_PLATFORM_CA);
  return caCache;
}

function platformToken() {
  return readFileSync(process.env.AGENT_PLATFORM_TOKEN_FILE || '', 'utf8').trim();
}

// One JSON request to the platform API; resolves { status, body }.
export function platformRequest(method, path, body, idempotencyKey) {
  const url = new URL(path, process.env.AGENT_PLATFORM_URL);
  const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolveRequest, reject) => {
    const req = send(url, {
      method,
      ca: platformCa(),
      timeout: 15000,
      headers: {
        Authorization: `Bearer ${platformToken()}`,
        Accept: 'application/json',
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* not JSON */ }
        resolveRequest({ status: res.statusCode || 0, body: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('platform_timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// ---- Snapshot (built server-side from the item ID) ---------------------------

const git = (cwd, ...args) => run('git', args, { cwd, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

function sourceRepo() {
  return resolve(process.env.AUTOMATION_SOURCE_REPO || process.cwd());
}

const clip = (text, max) => (text.length > max ? { content: text.slice(0, max), truncated: true } : { content: text, truncated: false });

function pagePath(page) {
  try {
    return new URL(page || '/', 'https://site.invalid').pathname.replace(/\/+$/, '') || '/';
  } catch {
    return '/';
  }
}

// Source files that most likely hold what the tester pointed at, in priority order.
export function candidateFiles(entry, tracked) {
  const has = (path) => tracked.has(path);
  const out = [];
  const add = (path) => { if (has(path) && !out.includes(path)) out.push(path); };
  if (entry.scope === 'admin') {
    add('src/cms/config.yml');
    add('src/pages/admin/config.yml.ts');
    return out;
  }
  const path = pagePath(entry.page);
  const slug = path.split('/').filter(Boolean);
  if (!slug.length) {
    add('src/pages/index.astro');
    add('src/components/HomeContent.astro');
    add('content/home.json');
  } else if (slug[0] === 'lineup' && slug.length > 1) {
    add('src/pages/lineup/[slug].astro');
    add('content/lineup.json');
  } else {
    const name = slug[0].replace(/[^a-z0-9_-]/gi, '');
    if (has(`src/pages/${name}.astro`)) add(`src/pages/${name}.astro`);
    else if (has(`src/pages/${name}/index.astro`)) add(`src/pages/${name}/index.astro`);
    else {
      add('src/pages/[page].astro');
      add(`content/pages/${name}.json`);
    }
    add(`content/${name}.json`);
  }
  if (entry.scope === 'site') {
    add('src/layouts/Base.astro');
    add('src/components/Header.astro');
    add('src/components/Footer.astro');
  }
  return out;
}

const IMPORT = /^\s*import\s+[^'"]*from\s+['"](\.{1,2}\/[^'"]+\.astro)['"]/gm;

async function relevantFiles(repo, revision, entry, { fileCap = FILE_CAP, filesCap = FILES_CAP, max = 8 } = {}) {
  const { stdout } = await git(repo, 'ls-tree', '-r', '--name-only', revision);
  const tracked = new Set(stdout.split('\n').filter(Boolean));
  const show = async (path) => (await git(repo, 'show', `${revision}:${path}`)).stdout;
  const primary = candidateFiles(entry, tracked);
  const texts = new Map();
  for (const path of primary) texts.set(path, await show(path));
  // Components the route file imports directly (not the shared layout, which
  // candidateFiles adds for every-page feedback) come after the page's content.
  const route = primary.find((path) => path.startsWith('src/pages/') && path.endsWith('.astro'));
  const components = [];
  for (const match of (route ? texts.get(route) : '').matchAll(IMPORT)) {
    const target = posix.normalize(posix.join(posix.dirname(route), match[1]));
    if (target.startsWith('src/components/') && tracked.has(target) && !primary.includes(target) && !components.includes(target)) components.push(target);
  }
  const site = primary.filter((path) => path.startsWith('src/layouts/') || ['src/components/Header.astro', 'src/components/Footer.astro'].includes(path));
  const order = [...primary.filter((path) => !site.includes(path)), ...components.slice(0, 3), ...site];
  const files = [];
  let total = 0;
  for (const path of order.slice(0, max)) {
    const room = Math.min(fileCap, filesCap - total);
    if (room < 400) break;
    const piece = clip(texts.get(path) ?? await show(path), room);
    total += piece.content.length;
    files.push({ path, ...piece });
  }
  return files;
}

// Blob contents for many objects in one git call, as text.
function catBlobs(repo, objects) {
  return new Promise((done, reject) => {
    const child = spawn('git', ['cat-file', '--batch'], { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`git cat-file exited ${code}`));
      const data = Buffer.concat(out);
      const texts = [];
      let at = 0;
      for (let index = 0; index < objects.length; index += 1) {
        const end = data.indexOf(10, at);
        const [, type, size] = data.subarray(at, end).toString('utf8').split(' ');
        if (type !== 'blob') return reject(new Error('not a blob'));
        texts.push(data.subarray(end + 1, end + 1 + Number(size)).toString('utf8'));
        at = end + 1 + Number(size) + 1;
      }
      done(texts);
    });
    child.stdin.end(`${objects.join('\n')}\n`);
  });
}

/** Every site source file at `revision` a build may read or change: [{ path, text }]. */
async function siteFiles(repo, revision) {
  const { stdout } = await git(repo, 'ls-tree', '-r', revision, '--', 'src', 'content');
  const listed = stdout.split('\n').filter(Boolean).map((line) => {
    const [meta, path] = line.split('\t');
    const [, type, sha] = meta.split(' ');
    return { path, type, sha };
  }).filter((file) => file.type === 'blob' && EDIT_PATH.test(file.path) && !SITE_SKIP.test(file.path));
  const texts = await catBlobs(repo, listed.map((file) => file.sha));
  return listed.map((file, index) => ({ path: file.path, text: texts[index] }));
}

/** Recent changes to the site on `revision`, newest first, so a suggestion can offer to undo one. */
export async function recentChanges(repo, revision, max = HISTORY_MAX) {
  const { stdout } = await git(repo, 'log', '--no-merges', '-n', '80', '--since=150.days', '--format=%x1e%H%x1f%cs%x1f%s',
    '--name-only', revision, '--', 'src', 'content');
  const changes = [];
  for (const record of stdout.split('\x1e').slice(1)) {
    const [head, ...rest] = record.split('\n');
    const [sha, date, subject] = head.split('\x1f');
    const files = rest.map((line) => line.trim()).filter((path) => path && !SITE_SKIP.test(path));
    if (!files.length || !/^[0-9a-f]{40}$/.test(sha)) continue;
    changes.push({ id: sha.slice(0, 12), date, subject: (subject || '(no message)').slice(0, 160), files: files.slice(0, 6), more: Math.max(0, files.length - 6) });
    if (changes.length >= max) break;
  }
  return changes;
}

// Find/replace edits that turn `before` into `after`: one span per file when it is small enough, else git's hunks.
function spanEdit(path, before, after) {
  const a = before.split(/(?<=\n)/);
  const b = after.split(/(?<=\n)/);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  for (let context = 1; context <= 12; context += 1) {
    const from = Math.max(0, start - context);
    const find = a.slice(from, a.length - Math.max(0, end - context)).join('');
    const replace = b.slice(from, b.length - Math.max(0, end - context)).join('');
    if (find.length > UNDO_FIND || replace.length > UNDO_FIND) return null;
    if (find && before.split(find).length === 2) return { path, find, replace };
  }
  return null;
}

async function hunkEdits(repo, revision, tree, path, before) {
  const { stdout } = await git(repo, 'diff', '--no-color', '--no-renames', '-U3', revision, tree, '--', path);
  const edits = [];
  let current = null;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('@@')) {
      current = { path, find: '', replace: '' };
      edits.push(current);
    } else if (current && line.startsWith('\\')) {
      // "\ No newline at end of file": the previous line had no newline on its side(s).
      const last = current.lastKind;
      if (last !== '+') current.find = current.find.replace(/\n$/, '');
      if (last !== '-') current.replace = current.replace.replace(/\n$/, '');
    } else if (current && /^[ +-]/.test(line)) {
      const kind = line[0];
      const text = `${line.slice(1)}\n`;
      if (kind !== '+') current.find += text;
      if (kind !== '-') current.replace += text;
      current.lastKind = kind;
    }
  }
  let text = before;
  for (const edit of edits) {
    delete edit.lastKind;
    if (!edit.find || edit.find.length > 20000 || edit.replace.length > 20000 || text.split(edit.find).length !== 2) return null;
    text = text.replace(edit.find, () => edit.replace);
  }
  return edits;
}

/** The undo of one earlier commit on top of `revision`, as worker edits. Throws AutomationError with a tester-facing reason. */
export async function undoSnapshot(repo, revision, commit) {
  const unavailable = (reason) => new AutomationError(409, `${reason} Pick another option, or leave it to the developer.`);
  const parents = (await git(repo, 'rev-list', '--parents', '-n', '1', commit).catch(() => ({ stdout: '' }))).stdout.trim().split(' ').slice(1);
  if (parents.length !== 1) throw unavailable('This change cannot be undone automatically.');
  if (!(await git(repo, 'merge-base', '--is-ancestor', commit, revision).then(() => true, () => false))) throw unavailable('This change is not on the test site.');
  const [date, subject] = (await git(repo, 'log', '-1', '--format=%cs%x1f%s', commit)).stdout.trim().split('\x1f');
  let tree;
  try {
    tree = (await git(repo, 'merge-tree', '--write-tree', `--merge-base=${commit}`, revision, parents[0])).stdout.split('\n')[0].trim();
  } catch (error) {
    if (error.code === 1) throw unavailable('Later changes touch the same lines, so this change cannot be undone automatically.');
    throw error;
  }
  const changes = (await git(repo, 'diff', '--name-status', '--no-renames', revision, tree)).stdout.split('\n').filter(Boolean).map((line) => line.split('\t'));
  if (!changes.length) throw unavailable('This change is already undone.');
  const show = async (ref, path) => (await git(repo, 'show', `${ref}:${path}`)).stdout;
  const edits = [];
  const skipped = [];
  for (const [status, path] of changes) {
    if (/^[^/]+\.md$/.test(path)) {
      skipped.push(path); // developer notes such as README.md stay as they are
      continue;
    }
    if (!EDIT_PATH.test(path) || SITE_SKIP.test(path)) throw unavailable(`Undoing it would also change ${path}, which a build cannot change.`);
    if (status === 'D') throw unavailable(`Undoing it would remove ${path}, which a build cannot do.`);
    const after = await show(tree, path);
    if (status === 'A') {
      if (after.length > BUILD_FILE_CAP) throw unavailable('This change is too large to undo automatically.');
      edits.push({ path, content: after });
      continue;
    }
    const before = await show(revision, path);
    const span = spanEdit(path, before, after);
    const pieces = span ? [span] : await hunkEdits(repo, revision, tree, path, before);
    if (!pieces) throw unavailable(`${path} changed too much to undo automatically.`);
    edits.push(...pieces);
  }
  if (!edits.length) throw unavailable('This change only touched developer notes.');
  if (edits.length > UNDO_EDITS || JSON.stringify(edits).length > 140000) throw unavailable('This change is too large to undo automatically.');
  const files = new Set(edits.map((edit) => edit.path)).size;
  const summary = `Undoes the change “${subject.slice(0, 150)}” from ${date}: the ${files === 1 ? 'file it changed is' : `${files} files it changed are`} back as before, and later changes stay.`;
  return { commit, subject: subject.slice(0, 200), summary, edits, skipped: skipped.slice(0, 20) };
}

async function screenshot(dir, entry) {
  const image = (entry.images || []).find((item) => IMAGE_TYPES.has(extname(item.name || '').toLowerCase()));
  if (!image) return {};
  const file = resolve(dir, 'images', entry.id, image.name);
  if (!file.startsWith(resolve(dir, 'images', entry.id))) return {};
  try {
    const data = await readFile(file);
    if (data.length > MAX_IMAGE_BYTES) return {};
    return { imageSha256: sha256(data), imagePath: file };
  } catch {
    return {};
  }
}

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const box = (value) => (value && ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(value[key]))
  ? { x: value.x, y: value.y, width: Math.max(0, value.width), height: Math.max(0, value.height) } : null);

function snapshotItem(entry) {
  let commentRoom = 4000;
  const comments = (entry.comments || []).filter((comment) => comment && typeof comment.message === 'string').slice(-12).map((comment) => {
    const message = comment.message.slice(0, Math.min(2000, commentRoom));
    commentRoom -= message.length;
    return { author: text(comment.author || 'Developer', 80), date: text(comment.date, 40), message };
  }).filter((comment) => comment.message);
  const viewport = entry.metadata?.viewport;
  const item = {
    id: entry.id,
    page: text(entry.page, 500),
    scope: ['page', 'site', 'admin'].includes(entry.scope) ? entry.scope : '',
    message: text(entry.message, 4000),
    title: text(entry.title, 200),
    created_at: text(entry.createdAt, 40),
    comments,
    viewport: viewport && Number.isFinite(viewport.width) && Number.isFinite(viewport.height) && viewport.width > 0 && viewport.height > 0
      ? { width: Math.min(20000, viewport.width), height: Math.min(20000, viewport.height) } : null,
    region: box(entry.metadata?.region),
    embeds: (entry.metadata?.embeds || []).slice(0, 5).filter((embed) => ['youtube', 'map', 'iframe'].includes(embed?.kind))
      .map((embed) => ({ kind: embed.kind, url: text(embed.url, 500), title: text(embed.title, 200) })),
  };
  return item;
}

export async function buildSnapshot(dir, entry) {
  const repo = sourceRepo();
  const revision = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim();
  const vision = (await git(repo, 'show', `${revision}:VISION.md`)).stdout.slice(0, 7000);
  const files = await relevantFiles(repo, revision, entry);
  const item = snapshotItem(entry);
  const { imageSha256, imagePath } = await screenshot(dir, entry);
  const previous = (entry.proposals?.options || []).map((option) => text(option?.title, 120)).filter(Boolean).slice(0, 3);
  const history = await recentChanges(repo, revision).catch(() => []);
  const snapshot = {
    item, revision, vision, files, image_sha256: imageSha256 || null, ...(previous.length ? { previous_options: previous } : {}), ...(history.length ? { history } : {}),
  };
  return { snapshot, imagePath, revision };
}

// The chosen option as the build workflow takes it, or undefined.
export function chosenOption(entry) {
  const option = (entry.proposals?.options || []).find((item) => item?.key === entry.proposals?.chosen);
  if (!option || !['A', 'B', 'C'].includes(option.key)) return undefined;
  const clean = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const chosen = {
    key: option.key,
    title: clean(option.title, 80),
    interpretation: clean(option.interpretation, 700),
    implementation: clean(option.implementation || option.interpretation, 1400),
    ...(/^[0-9a-f]{40}$/.test(option.undo?.commit || '') ? { undo: option.undo.commit } : {}),
  };
  return chosen.title.length >= 2 && chosen.interpretation.length >= 5 && chosen.implementation.length >= 5 ? chosen : undefined;
}

export async function buildBuildSnapshot(entry, option) {
  const repo = sourceRepo();
  const revision = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim();
  const vision = (await git(repo, 'show', `${revision}:VISION.md`)).stdout.slice(0, 7000);
  const lockfile = sha256((await run('git', ['show', `${revision}:package-lock.json`], { cwd: repo, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 })).stdout);
  if (option.undo) {
    const undo = await undoSnapshot(repo, revision, option.undo);
    return { snapshot: { item: snapshotItem(entry), option, revision, lockfile, vision, files: [], undo }, revision, lockfile };
  }
  // The page's own files first (the focus), then the rest of the site's code, then its content, within the cap.
  const focus = (await relevantFiles(repo, revision, entry, { fileCap: BUILD_FILE_CAP, filesCap: BUILD_FILES_CAP, max: 10 })).map((file) => file.path);
  const site = await siteFiles(repo, revision);
  const rank = (path) => (focus.includes(path) ? focus.indexOf(path) : path.startsWith('src/') ? 100 : 200);
  const files = [];
  let total = 0;
  for (const file of [...site].sort((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path))) {
    const piece = clip(file.text, BUILD_FILE_CAP);
    if (total + piece.content.length > BUILD_FILES_CAP) continue;
    total += piece.content.length;
    files.push({ path: file.path, ...piece });
  }
  const sent = new Set(files.map((file) => file.path));
  return { snapshot: { item: snapshotItem(entry), option, revision, lockfile, vision, files, focus: focus.filter((path) => sent.has(path)) }, revision, lockfile };
}

// ---- Eligibility and the input digest ---------------------------------------

const hasOptions = (entry) => Array.isArray(entry.proposals?.options) && entry.proposals.options.length > 0;

// Why an item can't get suggestions now, or '' when it can. In-progress items
// from before self-service, without a choice and not built, can get them too.
export function suggestBlocker(entry) {
  if (entry.status === 'In progress' && !entry.proposals?.chosen && !entry.interpretation?.commit && !entry.build?.key) return '';
  if (entry.status !== 'New') return 'Only new feedback gets suggestions.';
  if (entry.proposals?.chosen) return 'An option is already chosen; clear the choice first.';
  return '';
}

// Why the chosen option of an item can't be built now, or '' when it can.
export function buildBlocker(entry) {
  if (entry.interpretation?.commit) return 'Already built.';
  if (entry.build?.handoff) return 'Left to the developer.';
  if (!['New', 'In progress'].includes(entry.status)) return 'Only new or in-progress feedback can be built.';
  if (!hasOptions(entry)) return 'Generate suggestions and choose one first.';
  if (!entry.proposals?.chosen) return 'Choose an option first.';
  if (!chosenOption(entry)) return 'The chosen option is incomplete.';
  if (entry.build?.preview && entry.build.option === entry.proposals.chosen) return 'Already built: review the preview.';
  return '';
}

// What a build is based on: the feedback text and the chosen option.
export function buildDigest(entry) {
  return sha256(JSON.stringify({ message: entry.message || '', page: entry.page || '', scope: entry.scope || '', option: chosenOption(entry) || null }));
}

// What the suggestions are based on. A different digest at writeback means
// the feedback changed while the job ran (a new comment, an edit, a choice).
export function suggestDigest(entry) {
  return sha256(JSON.stringify({
    message: entry.message || '',
    page: entry.page || '',
    scope: entry.scope || '',
    status: entry.status || '',
    comments: (entry.comments || []).map((comment) => [comment?.date || '', comment?.author || '', comment?.message || '']),
    images: (entry.images || []).map((image) => image?.name || ''),
    region: entry.metadata?.region || null,
    proposals: hasOptions(entry) ? {
      date: entry.proposals.date || '', runId: entry.proposals.runId || '', chosen: entry.proposals.chosen || '',
      options: entry.proposals.options.map((option) => [option?.key || '', option?.title || '']),
    } : null,
  }));
}

// ---- Starting jobs -------------------------------------------------------------

// Rejects cross-site requests: the Origin must be this host (or a configured
// testing origin), and the body must be JSON (no plain form posts).
export function checkOrigin(req) {
  const origin = req.headers.origin;
  const allowed = (process.env.FEEDBACK_ALLOWED_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean);
  let host = '';
  try { host = new URL(origin).host; } catch { /* missing or invalid */ }
  if (!host || (host !== req.headers.host && !allowed.includes(origin))) throw new AutomationError(403, 'Request origin not allowed.');
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new AutomationError(415, 'JSON body required.');
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseIds(body, max) {
  const ids = Array.isArray(body?.ids) ? [...new Set(body.ids)] : [];
  if (!ids.length || ids.some((id) => typeof id !== 'string' || !ID.test(id))) throw new AutomationError(400, 'Give feedback item ids.');
  if (ids.length > max) throw new AutomationError(400, `At most ${max} items at a time.`);
  return ids;
}

// deps: { dir, pullLatest(), readEntry(id) }
export async function startSuggestions(deps, ids) {
  if (!automationEnabled()) throw new AutomationError(503, 'Suggestions are not available here.');
  await deps.pullLatest();
  const results = [];
  for (const id of ids) {
    let entry;
    try {
      entry = await deps.readEntry(id);
    } catch {
      results.push({ id, error: 'Feedback item not found.' });
      continue;
    }
    const blocker = suggestBlocker(entry);
    if (blocker) {
      results.push({ id, error: blocker });
      continue;
    }
    const built = await buildSnapshot(deps.dir, entry);
    const source = JSON.stringify(built.snapshot);
    if (source.length > 60000) {
      results.push({ id, error: 'This feedback is too long for automatic suggestions.' });
      continue;
    }
    const digest = suggestDigest(entry);
    const claimed = await withStore((data) => {
      if (data.deletions[id]) return { error: 'The feedback item was deleted.' };
      const existing = data.jobs[jobKey(id, 'suggest')];
      if (existing && ACTIVE.has(existing.state)) return { job: existing, created: false };
      const day = now().slice(0, 10);
      const active = Object.values(data.jobs).filter((job) => job.kind === 'suggest' && ACTIVE.has(job.state)).length;
      if (active >= MAX_ACTIVE_SUGGEST) return { error: 'Suggestions are already running for several items. Try again in a minute.' };
      if ((data.days[day] || 0) >= dailyLimit()) return { error: 'The daily limit for automatic runs is reached.' };
      data.days = { [day]: (data.days[day] || 0) + 1 };
      const seq = (data.seq[jobKey(id, 'suggest')] || 0) + 1;
      data.seq[jobKey(id, 'suggest')] = seq;
      const job = {
        item: id, kind: 'suggest', state: 'submitting', key: `irie-sug-${id}-${seq}`, seq,
        mode: hasOptions(entry) ? 'regenerate' : 'generate', inputDigest: digest, revision: built.revision,
        imageSha256: built.snapshot.image_sha256, imagePath: built.imagePath || '', source,
        createdAt: now(), updatedAt: now(), runId: '', error: '',
      };
      data.jobs[jobKey(id, 'suggest')] = job;
      return { job, created: true };
    });
    if (claimed.error) {
      results.push({ id, error: claimed.error });
      continue;
    }
    const job = claimed.created ? await submit(claimed.job) : claimed.job;
    results.push({ id, job: publicJob(job), created: claimed.created });
  }
  ensureSync(deps);
  return results;
}

// deps: { dir, pullLatest(), readEntry(id), commitEntry(id, change, message) }
export async function startBuilds(deps, ids) {
  if (!buildsEnabled()) throw new AutomationError(503, 'Building is not available here.');
  await deps.pullLatest();
  const results = [];
  for (const id of ids) {
    let entry;
    try {
      entry = await deps.readEntry(id);
    } catch {
      results.push({ id, error: 'Feedback item not found.' });
      continue;
    }
    const running = (await readStore(storeFile())).jobs[jobKey(id, 'build')];
    if (running && ACTIVE.has(running.state)) {
      results.push({ id, job: publicJob(running), created: false });
      continue;
    }
    const blocker = buildBlocker(entry);
    if (blocker) {
      results.push({ id, error: blocker });
      continue;
    }
    const option = chosenOption(entry);
    let built;
    try {
      built = await buildBuildSnapshot(entry, option);
    } catch (error) {
      if (!(error instanceof AutomationError)) throw error;
      results.push({ id, error: error.message });
      continue;
    }
    const source = JSON.stringify(built.snapshot);
    if (source.length > BUILD_SOURCE_CAP) {
      results.push({ id, error: 'This feedback is too long to build automatically.' });
      continue;
    }
    const claimed = await withStore((data) => {
      if (data.deletions[id]) return { error: 'The feedback item was deleted.' };
      const existing = data.jobs[jobKey(id, 'build')];
      if (existing && ACTIVE.has(existing.state)) return { job: existing, created: false };
      const day = now().slice(0, 10);
      if ((data.days[day] || 0) >= dailyLimit()) return { error: 'The daily limit for automatic runs is reached.' };
      data.days = { [day]: (data.days[day] || 0) + 1 };
      const seq = (data.seq[jobKey(id, 'build')] || 0) + 1;
      data.seq[jobKey(id, 'build')] = seq;
      const job = {
        item: id, kind: 'build', state: 'waiting', claimed: false, key: `irie-bld-${id}-${seq}`, seq,
        option: option.key, optionTitle: option.title, by: entry.proposals?.by || 'AI', inputDigest: buildDigest(entry),
        revision: built.revision, lockfile: built.lockfile, page: entry.scope === 'admin' ? '/' : pagePath(entry.page), source,
        createdAt: now(), updatedAt: now(), runId: '', error: '',
      };
      data.jobs[jobKey(id, 'build')] = job;
      return { job, created: true };
    });
    if (claimed.error) {
      results.push({ id, error: claimed.error });
      continue;
    }
    const job = claimed.created ? await claimItem(deps, claimed.job) : claimed.job;
    results.push({ id, job: publicJob(job), created: claimed.created });
  }
  ensureSync(deps);
  void syncJobs(deps).catch(() => {});
  return results;
}

// Pick-up before building: the item moves to In progress with the chosen
// option's interpretation, and `build` binds it to this job (key, option, revision).
async function claimItem(deps, job) {
  try {
    await deps.commitEntry(job.item, async (entry) => {
      await requireLiveItem(job.item);
      if (entry.build?.key === job.key && entry.status === 'In progress') return null; // claimed before; only the push is retried
      if (entry.interpretation?.commit) throw new StaleResult('This feedback was built in the meantime.');
      if (entry.proposals?.chosen !== job.option || buildDigest(entry) !== job.inputDigest) throw new StaleResult('The feedback or the choice changed. Build again.');
      if (!['New', 'In progress'].includes(entry.status)) throw new StaleResult('This feedback is no longer open.');
      const option = chosenOption(entry);
      return {
        ...entry,
        status: 'In progress',
        // A new choice after an option that could not be built gets the new reading; a hand-written one stays.
        interpretation: entry.interpretation?.text && !(entry.build?.option && entry.build.option !== job.option)
          ? entry.interpretation : { text: option.interpretation, by: job.by, date: now() },
        build: { key: job.key, option: job.option, revision: job.revision, requestedAt: now() },
      };
    }, `Build feedback: ${job.item} (option ${job.option})`);
  } catch (error) {
    if (error instanceof StaleResult) return updateJob(job, { state: 'stale', error: error.message, source: undefined });
    if (error?.status === 404) return updateJob(job, { state: 'failed', error: 'The feedback item was deleted.', source: undefined });
    return updateJob(job, { state: 'failed', error: 'Could not save the start of the build. Try again.', source: undefined });
  }
  return updateJob(job, { claimed: true });
}

// A waiting build is sent when no other build is on the platform (checked under the lock).
async function sendWaiting(job) {
  const ready = await withStore((data) => {
    const current = data.jobs[jobKey(job.item, job.kind)];
    if (!current || current.key !== job.key || current.state !== 'waiting' || !current.claimed) return null;
    const sent = Object.values(data.jobs).filter((other) => other.kind === 'build' && SENT.has(other.state)).length;
    if (sent >= MAX_SENT_BUILDS) return null;
    current.state = 'submitting';
    current.updatedAt = now();
    return { ...current };
  });
  return ready ? submit(ready) : job;
}

// Sends a job to the platform. The idempotency key makes a repeat after a crash
// or a lost response return the same run.
async function submit(job) {
  let response;
  try {
    response = await submitRequest(job);
  } catch {
    return updateJob(job, { error: '' }); // stays "submitting"; the next sync retries with the same key
  }
  if (response.status === 200 || response.status === 201) {
    return updateJob(job, { state: 'running', runId: String(response.body.run_id || ''), platformStatus: 'queued', source: undefined, error: '' });
  }
  return updateJob(job, { state: 'failed', error: response.status === 403 ? 'The agent platform refused this job.' : 'The agent platform did not accept the job.', source: undefined });
}

function submitRequest(job) {
  return platformRequest('POST', '/api/tasks', {
    workflow: WORKFLOWS[job.kind],
    objective: job.kind === 'build' ? `Irie Vibes build ${job.item.slice(0, 8)} option ${job.option}` : `Irie Vibes feedback ${job.item.slice(0, 8)}`,
    source: job.source,
  }, job.key);
}

// Save deletion before touching the repo so other processes stop starting,
// following, or publishing jobs for this item, including after a restart.
export async function beginDeletion(id, entry) {
  return withStore((data) => {
    if (data.deletions[id]) return data.deletions[id];
    if (!entry) throw new AutomationError(404, 'Feedback entry not found.');
    const jobs = ['build', 'suggest'].map((kind) => data.jobs[jobKey(id, kind)]).filter(Boolean);
    const cancel = jobs.filter((job) => job.state === 'submitting'
      || (job.state === 'running' && ID.test(job.runId)));
    const build = jobs.find((job) => job.kind === 'build');
    const deletion = {
      pending: true,
      runs: [...new Set([entry.build?.runId, build?.runId].filter((id) => ID.test(id)))],
      cancel,
    };
    data.deletions[id] = deletion;
    for (const job of jobs) delete data.jobs[jobKey(id, job.kind)];
    return deletion;
  });
}

export async function removeDeletedPreviews(id, runs, remainingEntries) {
  if (!process.env.FEEDBACK_PREVIEW_DIR) return;
  const root = previewRoot();
  const directories = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const retained = new Set(remainingEntries.map((entry) => entry.build?.runId));
  for (const directory of directories) {
    const runId = directory.name;
    if (!directory.isDirectory() || !ID.test(runId) || retained.has(runId)) continue;
    // Older builds can still have a published preview after a retry replaced
    // the latest build record. Their evidence records the owning item.
    if (!runs.includes(runId)) {
      let evidence;
      try {
        evidence = JSON.parse(await readFile(join(buildsDir(), runId, 'build.json'), 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (evidence.item !== id) continue;
    }
    await rm(join(root, runId), { recursive: true, force: true });
  }
}

export async function recordDeletionCleanup(id) {
  await withStore((data) => {
    const deletion = data.deletions[id];
    if (deletion.cancel?.length) deletion.repoDeleted = true;
    else data.deletions[id] = { pending: false };
  });
}

async function finishDeletion(deps, id, deletion) {
  if (!deletion.repoDeleted) await deps.deleteEntry(id);
  for (const job of deletion.cancel) {
    let runId = job.runId;
    if (!runId) {
      // The first submission may have reached the platform before the process
      // recorded its run ID. The same key retrieves that run after a lost reply.
      const response = await submitRequest(job);
      runId = response.body.run_id;
      if (![200, 201].includes(response.status) || !ID.test(runId)) return;
    }
    const response = await platformRequest('POST', `/api/runs/${runId}/cancel`);
    if (response.status !== 200 && response.status !== 404) return;
  }
  await withStore((data) => { data.deletions[id] = { pending: false }; });
}

// Applies `fields` to the stored job, if it is still the same job (same key).
async function updateJob(job, fields) {
  return withStore((data) => {
    const current = data.jobs[jobKey(job.item, job.kind)];
    if (!current || current.key !== job.key) return { ...job, state: 'deleted' };
    Object.assign(current, fields, { updatedAt: now() });
    for (const [name, value] of Object.entries(current)) if (value === undefined) delete current[name];
    return current;
  });
}

// ---- Following jobs and writing results back ---------------------------------

const FAILED = new Set(['failed', 'cancelled', 'unknown']);

function suggestionsValid(value) {
  const options = value?.options;
  return value && typeof value.title === 'string' && ['A', 'B', 'C'].includes(value.recommended) && Array.isArray(options)
    && options.length === 3 && options.every((option, index) => option?.key === 'ABC'[index]
      && ['title', 'interpretation', 'implementation', 'vision'].every((name) => typeof option[name] === 'string' && option[name].length <= 1500)
      && ['S', 'M', 'L'].includes(option.effort) && (option.undo == null || /^[0-9a-f]{12}$/.test(option.undo)));
}

const BUILD_ERRORS = {
  build_failed: 'The change did not pass astro check and build.',
  build_unavailable: 'This option cannot be built automatically.',
  source_not_staged: 'The build worker does not have this version of the site yet. Try again in a minute.',
  dependencies_not_staged: 'The build worker does not have this version of the site yet. Try again in a minute.',
  invalid_model_output: 'The AI returned an unusable change.',
  time_budget_exhausted: 'The build took too long.',
  preview_too_large: 'The preview was too large.',
};

async function follow(deps, job) {
  if (job.state === 'waiting') return job.claimed ? sendWaiting(job) : claimItem(deps, job);
  if (job.state === 'submitting') return submit({ ...job, source: job.source });
  if (job.state === 'collecting') return collect(job);
  if (job.state !== 'running') return job;
  let response;
  try {
    response = await platformRequest('GET', `/api/runs/${job.runId}`);
  } catch {
    return job;
  }
  if (response.status !== 200) return job;
  const runState = response.body.status;
  if (job.kind === 'build') {
    if (runState === 'completed') return collect(job, response.body.result);
    if (FAILED.has(runState)) {
      const code = String(response.body.error || '');
      const explanation = code === 'build_unavailable' && typeof response.body.result?.explanation === 'string' ? ` ${response.body.result.explanation}` : '';
      const reason = BUILD_ERRORS[code] || (typeof response.body.error_text === 'string' && response.body.error_text) || 'The build failed.';
      return updateJob(job, { state: 'failed', error: `${reason}${explanation}`.slice(0, 600), code, platformStatus: runState, source: undefined });
    }
    return job.platformStatus === runState ? job : updateJob(job, { platformStatus: runState });
  }
  if (runState === 'completed') {
    const suggestions = response.body.result?.suggestions;
    if (!suggestionsValid(suggestions)) return updateJob(job, { state: 'failed', error: 'The suggestions came back in the wrong format.' });
    return updateJob(job, { state: 'writing', result: { suggestions, model: response.body.result?.model || '', revision: response.body.result?.revision || job.revision }, platformStatus: runState });
  }
  if (FAILED.has(runState)) {
    const reason = typeof response.body.error_text === 'string' && response.body.error_text ? response.body.error_text : 'The run failed.';
    return updateJob(job, { state: 'failed', error: reason.slice(0, 300), platformStatus: runState });
  }
  return job.platformStatus === runState ? job : updateJob(job, { platformStatus: runState });
}

class StaleResult extends Error {}

async function requireLiveItem(id) {
  if ((await readStore(storeFile())).deletions[id]) throw new StaleResult('The feedback item was deleted.');
}
class BuildResultError extends Error {}

// ---- Build results: preview, candidate commit, retained evidence ----------------

const previewRoot = () => resolve(process.env.FEEDBACK_PREVIEW_DIR || '');
const buildsDir = () => join(dirname(storeFile()), 'builds');
const exists = (path) => stat(path).then(() => true, () => false);

function runInput(command, args, input, options = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolveRun(Buffer.concat(out).toString('utf8'))
      : reject(new Error(`${command} exited ${code}: ${Buffer.concat(err).toString('utf8').slice(0, 300)}`))));
    child.stdin.end(input);
  });
}

async function walk(root, base = '') {
  const out = [];
  for (const item of await readdir(join(root, base), { withFileTypes: true })) {
    const relative = base ? `${base}/${item.name}` : item.name;
    if (item.isDirectory()) out.push(...await walk(root, relative));
    else if (item.isFile()) out.push(relative);
    else throw new BuildResultError(`Unexpected entry in the preview: ${relative}`);
  }
  return out;
}

// Root-absolute links in pages and styles point into the run's folder on the preview origin.
export function rebase(text, prefix, kind) {
  const css = (input) => input.replace(/url\((\s*(?:['"]|&#34;|&quot;|&#39;)?)\/(?!\/)/g, `url($1${prefix}/`);
  if (kind === 'css') return css(text);
  return css(text
    .replace(/(\s(?:href|src|action|poster|data-src)=)(["']?)\/(?!\/)/gi, `$1$2${prefix}/`)
    .replace(/(\s(?:srcset|imagesrcset)=)(["'])([^"']*)\2/gi, (match, name, quote, list) => `${name}${quote}${list.replace(/(^|,\s*)\/(?!\/)/g, `$1${prefix}/`)}${quote}`));
}

// Unpacks the preview into FEEDBACK_PREVIEW_DIR/<run>: generated files from the archive, unchanged
// public/ files from the revision itself, every file checked against the worker's manifest.
async function unpackPreview(job, preview) {
  const root = previewRoot();
  const target = join(root, job.runId);
  if (await exists(target)) return;
  const archive = Buffer.from(String(preview?.archive || ''), 'base64');
  const manifest = preview?.manifest && typeof preview.manifest === 'object' ? preview.manifest : {};
  const listed = Array.isArray(preview?.public) ? preview.public : [];
  if (!archive.length || sha256(archive) !== preview.archive_sha256) throw new BuildResultError('The preview archive is damaged.');
  const names = Object.keys(manifest);
  const safe = (name) => typeof name === 'string' && name.length <= 300 && !name.startsWith('/') && !name.split('/').some((part) => !part || part === '.' || part === '..') && !/[\x00-\x1f\x7f\\]/.test(name);
  if (!names.length || names.length > 3000 || !names.every(safe) || !listed.every((name) => safe(name) && manifest[name])) throw new BuildResultError('The preview file list is invalid.');
  await mkdir(root, { recursive: true });
  const work = await mkdtemp(join(root, `.in-${job.runId.slice(0, 8)}-`));
  try {
    const site = join(work, 'site');
    await mkdir(site);
    await writeFile(join(work, 'preview.tar.xz'), archive);
    await run('tar', ['-xJf', join(work, 'preview.tar.xz'), '-C', site, '--no-same-owner', '--no-same-permissions']);
    if (listed.length) {
      const repo = sourceRepo();
      await run('git', ['archive', '--format=tar', '-o', join(work, 'public.tar'), job.revision, 'public'], { cwd: repo });
      await mkdir(join(work, 'public'));
      await run('tar', ['-xf', join(work, 'public.tar'), '-C', join(work, 'public'), '--no-same-owner', '--no-same-permissions']);
      for (const name of listed) {
        await mkdir(dirname(join(site, name)), { recursive: true });
        await rename(join(work, 'public', 'public', name), join(site, name));
      }
    }
    const files = await walk(site);
    if (files.length !== names.length || files.some((name) => !manifest[name])) throw new BuildResultError('The preview does not match its file list.');
    const prefix = `/${job.runId}`;
    for (const name of files) {
      const path = join(site, name);
      const data = await readFile(path);
      if (sha256(data) !== manifest[name]) throw new BuildResultError(`A preview file does not match: ${name}`);
      const kind = name.endsWith('.html') ? 'html' : name.endsWith('.css') ? 'css' : '';
      if (kind) await writeFile(path, rebase(data.toString('utf8'), prefix, kind));
    }
    await run('chmod', ['-R', 'a+rX,go-w', site]);
    const published = await withStore(async (data) => {
      if (data.deletions[job.item]) return false;
      if (!(await exists(target))) await rename(site, target);
      return true;
    });
    if (!published) throw new StaleResult();
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  const runs = [];
  for (const item of await readdir(root, { withFileTypes: true })) {
    if (item.isDirectory() && /^[0-9a-f-]{36}$/.test(item.name)) runs.push({ name: item.name, time: (await stat(join(root, item.name))).mtimeMs });
  }
  for (const old of runs.sort((a, b) => b.time - a.time).slice(PREVIEW_KEEP)) await rm(join(root, old.name), { recursive: true, force: true });
}

// The changed files on top of the pinned revision, as a commit on a local branch (never pushed).
async function candidateCommit(job, result) {
  const repo = sourceRepo();
  const branch = `feedback/${job.item.slice(0, 8)}-${job.runId.slice(0, 8)}`;
  const known = await git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).then((out) => out.stdout.trim(), () => '');
  if (known) return { candidate: known, branch };
  const files = result.files && typeof result.files === 'object' ? Object.entries(result.files) : [];
  if (!files.length || files.length > (result.undo ? UNDO_EDITS : 12) || files.some(([path, content]) => !EDIT_PATH.test(path) || path.split('/').includes('..') || typeof content !== 'string')) {
    throw new BuildResultError('The changed files are invalid.');
  }
  const work = await mkdtemp(join(tmpdir(), 'irie-candidate-'));
  const env = {
    ...process.env, GIT_INDEX_FILE: join(work, 'index'),
    GIT_AUTHOR_NAME: 'Irie Vibes feedback', GIT_AUTHOR_EMAIL: 'feedback@irie-vibes.invalid',
    GIT_COMMITTER_NAME: 'Irie Vibes feedback', GIT_COMMITTER_EMAIL: 'feedback@irie-vibes.invalid',
  };
  try {
    await run('git', ['read-tree', job.revision], { cwd: repo, env });
    for (const [path, content] of files) {
      const blob = (await runInput('git', ['hash-object', '-w', '--stdin'], content, { cwd: repo })).trim();
      await run('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { cwd: repo, env });
    }
    const tree = (await run('git', ['write-tree'], { cwd: repo, env })).stdout.trim();
    const message = `Feedback ${job.item.slice(0, 8)}: ${job.optionTitle}\n\n${String(result.summary || '').slice(0, 1200)}\n\nFeedback: ${job.item}\nOption: ${job.option}\n${/^[0-9a-f]{40}$/.test(result.undo || '') ? `Undoes: ${result.undo}\n` : ''}Agent platform run: ${job.runId}\n`;
    const candidate = (await runInput('git', ['commit-tree', tree, '-p', job.revision, '-F', '-'], message, { cwd: repo, env })).trim();
    try {
      await run('git', ['update-ref', `refs/heads/${branch}`, candidate, ''], { cwd: repo });
    } catch {
      const other = await git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).then((out) => out.stdout.trim(), () => '');
      if (!other) throw new Error('Could not record the candidate commit.');
      return { candidate: other, branch };
    }
    return { candidate, branch };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

const checkSummary = (checks) => Object.fromEntries(['check', 'build'].map((name) => [name, {
  passed: checks?.[name]?.exit_code === 0, seconds: Number(checks?.[name]?.seconds) || 0,
}]));

// A finished build: unpack the preview, record the candidate commit and keep the
// patch and check output, then write the result to the entry. One server collects.
async function collect(job, result) {
  const claimed = await withStore((data) => {
    const current = data.jobs[jobKey(job.item, job.kind)];
    if (!current || current.key !== job.key || !['running', 'collecting'].includes(current.state)) return null;
    if (current.state === 'collecting' && current.collector !== serviceName() && Date.now() - Date.parse(current.collectingAt || 0) < WRITE_CLAIM_MS) return null;
    Object.assign(current, { state: 'collecting', collector: serviceName(), collectingAt: new Date().toISOString(), updatedAt: now() });
    return { ...current };
  });
  if (!claimed) return job;
  try {
    if (!result) {
      const response = await platformRequest('GET', `/api/runs/${claimed.runId}`);
      if (response.status !== 200 || response.body.status !== 'completed') return claimed;
      result = response.body.result;
    }
    if (result?.item !== claimed.item || result.option !== claimed.option || result.revision !== claimed.revision) {
      throw new BuildResultError('The build result does not match the request.');
    }
    await unpackPreview(claimed, result.preview);
    const { candidate, branch } = await candidateCommit(claimed, result);
    const evidence = join(buildsDir(), claimed.runId);
    await mkdir(evidence, { recursive: true });
    await writeFile(join(evidence, 'patch.diff'), String(result.patch || ''));
    await writeFile(join(evidence, 'checks.json'), `${JSON.stringify(result.checks || {}, null, 2)}\n`);
    await writeFile(join(evidence, 'build.json'), `${JSON.stringify({
      item: claimed.item, option: claimed.option, runId: claimed.runId, revision: claimed.revision, lockfile: result.lockfile,
      candidate, branch, summary: result.summary, files: Object.keys(result.files || {}), repaired: Boolean(result.repaired), usage: result.usage,
    }, null, 2)}\n`);
    const origin = String(process.env.FEEDBACK_PREVIEW_ORIGIN).replace(/\/+$/, '');
    const page = claimed.page === '/' ? '/' : `${claimed.page}/`;
    return updateJob(claimed, {
      state: 'writing', collector: undefined, collectingAt: undefined, platformStatus: 'completed',
      result: { candidate, branch, preview: `${origin}/${claimed.runId}${page}`, summary: String(result.summary || '').slice(0, 1200), checks: checkSummary(result.checks) },
    });
  } catch (error) {
    if (error instanceof StaleResult) return { ...claimed, state: 'deleted' };
    if (error instanceof BuildResultError) {
      return updateJob(claimed, { state: 'failed', error: error.message, collector: undefined, collectingAt: undefined, source: undefined });
    }
    console.error(`[feedback] build ${claimed.item.slice(0, 8)}: ${error.message}`);
    return updateJob(claimed, { collector: undefined, collectingAt: undefined, writeError: String(error?.message || error).slice(0, 200) });
  }
}

const byLine = (model) => (/^claude/i.test(model || '') ? 'Claude (AI)' : 'AI');

// deps.commitEntry(id, change, message): pulls, applies `change` to the live entry
// (null = nothing to write), commits and pushes; rejects if any step fails.
async function writeBack(deps, job) {
  const claimed = await withStore((data) => {
    const current = data.jobs[jobKey(job.item, job.kind)];
    if (!current || current.key !== job.key || current.state !== 'writing') return null;
    if (current.writingAt && Date.now() - Date.parse(current.writingAt) < WRITE_CLAIM_MS && current.writer !== serviceName()) return null;
    current.writingAt = new Date().toISOString();
    current.writer = serviceName();
    return { ...current };
  });
  if (!claimed) return;
  if (claimed.kind === 'build') return writeBuild(deps, claimed);
  const { suggestions, model, revision } = claimed.result;
  const options = await undoOptions(suggestions.options, revision);
  try {
    await deps.commitEntry(claimed.item, async (entry) => {
      await requireLiveItem(claimed.item);
      if (entry.proposals?.runId === claimed.runId) return null; // written before; only the push is retried
      if (suggestDigest(entry) !== claimed.inputDigest) throw new StaleResult();
      return {
        ...entry,
        ...(typeof entry.title === 'string' && entry.title.trim() ? {} : { title: suggestions.title }),
        proposals: { by: byLine(model), date: now(), recommended: suggestions.recommended, options, runId: claimed.runId, revision },
      };
    }, `Suggestions for feedback: ${claimed.item}`);
    await updateJob(claimed, { state: 'ready', writtenAt: now(), result: undefined, writingAt: undefined, writeError: undefined, imagePath: undefined });
  } catch (error) {
    if (error?.status === 404) {
      await updateJob(claimed, { state: 'failed', error: 'The feedback item was deleted.', result: undefined, writingAt: undefined, imagePath: undefined });
    } else if (error instanceof StaleResult) {
      await updateJob(claimed, { state: 'stale', error: 'The feedback changed while suggestions were made. Generate them again.', result: undefined, writingAt: undefined, imagePath: undefined });
    } else {
      // Keep the result; the next sync (from either server) tries again.
      await updateJob(claimed, { writingAt: undefined, writeError: String(error?.message || error).slice(0, 200) });
    }
  }
}

// An option that undoes a change names it by a short id: store the commit, its date and subject, or drop it.
async function undoOptions(options, revision) {
  const repo = sourceRepo();
  return Promise.all(options.map(async ({ undo, ...option }) => {
    if (typeof undo !== 'string' || !/^[0-9a-f]{12}$/.test(undo)) return option;
    try {
      const [commit, date, subject] = (await git(repo, 'log', '-1', '--format=%H%x1f%cs%x1f%s', `${undo}^{commit}`)).stdout.trim().split('\x1f');
      await git(repo, 'merge-base', '--is-ancestor', commit, /^[0-9a-f]{40}$/.test(revision || '') ? revision : 'HEAD');
      return { ...option, undo: { commit, date, subject: subject.slice(0, 160) } };
    } catch {
      return option;
    }
  }));
}

// The build result on the entry: preview, candidate commit and check outcome. The
// item stays In progress; it is Done only when the tester accepts it.
async function writeBuild(deps, claimed) {
  const { candidate, branch, preview, summary, checks } = claimed.result;
  try {
    await deps.commitEntry(claimed.item, async (entry) => {
      await requireLiveItem(claimed.item);
      if (entry.build?.runId === claimed.runId && entry.build?.preview) return null; // written before; only the push is retried
      if (entry.build?.key !== claimed.key || entry.proposals?.chosen !== claimed.option || entry.interpretation?.commit) throw new StaleResult();
      return {
        ...entry,
        build: { ...entry.build, runId: claimed.runId, candidate, branch, preview, summary, checks, builtAt: now() },
      };
    }, `Build preview for feedback: ${claimed.item}`);
    await updateJob(claimed, { state: 'ready', writtenAt: now(), result: undefined, writingAt: undefined, writeError: undefined, source: undefined });
  } catch (error) {
    if (error?.status === 404) {
      await updateJob(claimed, { state: 'failed', error: 'The feedback item was deleted.', result: undefined, writingAt: undefined });
    } else if (error instanceof StaleResult) {
      await updateJob(claimed, { state: 'stale', error: 'The feedback changed while it was being built. Build again.', result: undefined, writingAt: undefined });
    } else {
      await updateJob(claimed, { writingAt: undefined, writeError: String(error?.message || error).slice(0, 200) });
    }
  }
}

// ---- An option that cannot be built: choose again, or leave it to the developer ----

/** Build jobs by item id, for checks outside a job (choosing again). */
export async function buildJobs() {
  const { jobs } = await readStore(storeFile());
  return Object.fromEntries(Object.values(jobs).filter((job) => job.kind === 'build').map((job) => [job.item, job]));
}

/** The item's last build said its option cannot be built automatically: the tester may choose another option or hand it over. */
export function reopenedChoice(entry, job) {
  return entry.status === 'In progress' && Boolean(entry.build?.key) && !entry.interpretation?.commit && !entry.build?.handoff
    && job?.key === entry.build.key && job.state === 'failed' && job.code === 'build_unavailable';
}

/** Marks items whose option cannot be built as left to the developer: [{ id, handoff } | { id, error }]. */
export async function handOver(deps, ids) {
  await deps.pullLatest();
  const jobs = await buildJobs();
  const results = [];
  for (const id of ids) {
    try {
      let handoff;
      await deps.commitEntry(id, (entry) => {
        if (entry.build?.handoff) {
          handoff = entry.build.handoff;
          return null;
        }
        if (!reopenedChoice(entry, jobs[id])) throw new AutomationError(409, 'Only an option that cannot be built can be left to the developer.');
        handoff = { at: now(), option: entry.build.option || entry.proposals?.chosen || '', reason: String(jobs[id].error || '').slice(0, 600) };
        return { ...entry, build: { ...entry.build, handoff } };
      }, `Leave feedback to the developer: ${id}`);
      results.push({ id, handoff });
    } catch (error) {
      results.push({ id, error: error instanceof AutomationError ? error.message : error?.status === 404 ? 'Feedback item not found.' : 'Could not save. Try again.' });
    }
  }
  return results;
}

// ---- Merge: a built change onto dev ---------------------------------------------

export function mergeBlocker(entry) {
  if (entry.interpretation?.commit) return 'Already merged.';
  const result = entry.build;
  if (!result?.preview || !/^[0-9a-f]{40}$/.test(result.candidate || '') || !/^[0-9a-f]{40}$/.test(result.revision || '')) return 'Build it first.';
  if (entry.status !== 'In progress') return 'Only feedback in progress can be merged.';
  if (result.option !== entry.proposals?.chosen) return 'The choice changed after the build. Build again.';
  if (Object.values(result.checks || {}).some((check) => !check?.passed)) return 'The checks of this build failed.';
  return '';
}

// Waits for a lock file shared by both servers; a lock older than `staleMs` is taken over.
async function withLock(lock, work, staleMs = 120000) {
  await mkdir(dirname(lock), { recursive: true });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await (await open(lock, 'wx')).close();
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const info = await stat(lock).catch(() => null);
      if (info && Date.now() - info.mtimeMs > staleMs) {
        await rm(lock, { force: true });
        continue;
      }
      if (attempt > 1200) throw new AutomationError(503, 'Another merge is running. Try again.');
      await sleep(50);
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}

const remoteGit = (cwd, ...args) => run('git', args, {
  cwd, maxBuffer: 8 * 1024 * 1024, timeout: 60000,
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes' },
});
const MERGE_AUTHOR = {
  GIT_AUTHOR_NAME: 'Irie Vibes feedback', GIT_AUTHOR_EMAIL: 'feedback@irie-vibes.invalid',
  GIT_COMMITTER_NAME: 'Irie Vibes feedback', GIT_COMMITTER_EMAIL: 'feedback@irie-vibes.invalid',
};

/** Merges built items into dev, one at a time: [{ id, commit, created } | { id, error }]. */
export async function mergeBuilds(deps, ids) {
  if (!mergeEnabled()) throw new AutomationError(503, 'Merging is not available here.');
  await deps.pullLatest();
  const results = [];
  for (const id of ids) {
    results.push(await withLock(`${storeFile()}.merge.lock`, () => mergeOne(deps, id)));
  }
  return results;
}

async function mergeOne(deps, id) {
  let entry;
  try {
    entry = await deps.readEntry(id);
  } catch {
    return { id, error: 'Feedback item not found.' };
  }
  if (entry.build?.merged?.commit && entry.interpretation?.commit === entry.build.merged.commit) return { id, commit: entry.build.merged.commit, created: false };
  const blocker = mergeBlocker(entry);
  if (blocker) return { id, error: blocker };
  const repo = sourceRepo();
  const remote = process.env.FEEDBACK_MERGE_REMOTE;
  const { candidate, revision } = entry.build;
  // Only the commit this server made from the worker's files: one commit on top of the pinned revision, site files only.
  const parent = await git(repo, 'rev-parse', '--verify', '--quiet', `${candidate}^`).then((out) => out.stdout.trim(), () => '');
  if (parent !== revision) return { id, error: 'The built change is missing on the server. Build it again.' };
  const changed = (await git(repo, 'diff', '--name-only', '--no-renames', revision, candidate)).stdout.split('\n').filter(Boolean);
  if (!changed.length || changed.some((path) => !EDIT_PATH.test(path))) return { id, error: 'The built change touches files that cannot be merged.' };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await remoteGit(repo, 'fetch', '--quiet', '--no-tags', remote, '+refs/heads/dev:refs/feedback-merge/dev');
    } catch {
      return { id, error: 'Could not reach the site repository. Try again.' };
    }
    const dev = (await git(repo, 'rev-parse', 'refs/feedback-merge/dev')).stdout.trim();
    // Merged before (the record was lost): find it on dev and only record it.
    const ancestor = await git(repo, 'merge-base', '--is-ancestor', candidate, dev).then(() => true, () => false);
    const earlier = ancestor ? candidate : (await git(repo, 'log', '--format=%H', '-F', `--grep=Candidate: ${candidate}`, dev, '--not', revision).catch(() => ({ stdout: '' }))).stdout.split('\n')[0];
    if (earlier) return recordMerge(deps, entry, earlier, dev, false);
    let merged = candidate;
    if (dev !== revision) {
      let tree;
      try {
        tree = (await git(repo, 'merge-tree', '--write-tree', `--merge-base=${revision}`, dev, candidate)).stdout.split('\n')[0].trim();
      } catch (error) {
        if (error.code === 1) return { id, error: 'This change conflicts with newer changes on development. Ask the developer to merge it.' };
        throw error;
      }
      const message = `${(await git(repo, 'log', '-1', '--format=%B', candidate)).stdout.trimEnd()}\nCandidate: ${candidate}\n`;
      merged = (await runInput('git', ['commit-tree', tree, '-p', dev, '-F', '-'], message, { cwd: repo, env: { ...process.env, ...MERGE_AUTHOR } })).trim();
    }
    try {
      await remoteGit(repo, 'push', '--quiet', remote, `${merged}:refs/heads/dev`);
    } catch (error) {
      if (/rejected|non-fast-forward|fetch first/i.test(String(error.stderr || ''))) continue; // dev moved meanwhile: merge again on top
      return { id, error: 'Could not push to the site repository. Try again.' };
    }
    return recordMerge(deps, entry, merged, dev, true);
  }
  return { id, error: 'Development kept changing. Try again.' };
}

async function recordMerge(deps, entry, commit, base, created) {
  const at = now();
  if (entry.build.runId) {
    const evidence = join(buildsDir(), entry.build.runId);
    await mkdir(evidence, { recursive: true });
    await writeFile(join(evidence, 'merge.json'), `${JSON.stringify({ item: entry.id, commit, base, candidate: entry.build.candidate, created, at }, null, 2)}\n`);
  }
  try {
    await deps.commitEntry(entry.id, (current) => {
      if (current.interpretation?.commit === commit) return null;
      if (current.build?.candidate !== entry.build.candidate) throw new StaleResult();
      return {
        ...current,
        interpretation: { ...(current.interpretation || {}), commit },
        build: { ...current.build, merged: { commit, at } },
      };
    }, `Merge feedback into dev: ${entry.id}`);
  } catch {
    // On dev already; a new click records it.
    return { id: entry.id, error: 'Merged, but the feedback item could not be updated. Click Merge again to record it.' };
  }
  return { id: entry.id, commit, created };
}

let syncing;
let lastSync = 0;

// Follows every active job once: resubmits, polls the platform, writes results back.
export async function syncJobs(deps) {
  if (!automationEnabled()) return;
  if (syncing) return syncing;
  lastSync = Date.now();
  syncing = (async () => {
    const { jobs, deletions } = await readStore(storeFile());
    for (const [id, deletion] of Object.entries(deletions)) {
      if (!deletion.pending) continue;
      try {
        await finishDeletion(deps, id, deletion);
      } catch (error) {
        console.error(`[feedback] cleanup ${id.slice(0, 8)}: ${error.message}`);
      }
    }
    for (const job of Object.values(jobs)) {
      if (!ACTIVE.has(job.state)) continue;
      try {
        const followed = await follow(deps, job);
        if (followed.state === 'writing') await writeBack(deps, followed);
      } catch (error) {
        console.error(`[feedback] automation sync: ${error.message}`);
      }
    }
  })().finally(() => { syncing = undefined; });
  return syncing;
}

let timer;
export function ensureSync(deps) {
  if (timer || !automationEnabled()) return;
  timer = setInterval(async () => {
    void syncJobs(deps).catch((error) => console.error(`[feedback] automation sync: ${error.message}`));
  }, 10000);
  timer.unref?.();
}

// The /__feedback/api/automation view: every item's latest job of each kind.
export async function automationStatus(deps) {
  if (!automationEnabled()) return { enabled: false, jobs: {} };
  ensureSync(deps);
  const interval = process.env.AUTOMATION_SYNC_MS === undefined ? 4000 : Number(process.env.AUTOMATION_SYNC_MS);
  if (Date.now() - lastSync >= interval) await Promise.race([syncJobs(deps), sleep(1500)]);
  const { jobs } = await readStore(storeFile());
  const out = {};
  for (const job of Object.values(jobs)) {
    out[job.item] = { ...(out[job.item] || {}), [job.kind]: publicJob(job) };
  }
  return { enabled: true, builds: buildsEnabled(), merge: mergeEnabled(), limits: { suggestBatch: MAX_SUGGEST_BATCH, buildBatch: MAX_BUILD_BATCH }, jobs: out };
}

// Active jobs as runners, so /feedback shows its working frame.
export async function automationRunners() {
  if (!automationEnabled()) return [];
  const { jobs } = await readStore(storeFile());
  const active = Object.values(jobs).filter((job) => ACTIVE.has(job.state));
  return [['suggest', 'Generating suggestions'], ['build', 'Building']].map(([kind, label]) => {
    const mine = active.filter((job) => job.kind === kind);
    return mine.length ? { items: mine.map((job) => job.item.slice(0, 8)), label, startedAt: mine.map((job) => job.createdAt).sort()[0] } : null;
  }).filter(Boolean);
}

// GET /__feedback/internal/media/<sha256>: the screenshot of an active job, for the
// platform's model host only (bearer token; nginx also limits the source address).
export async function serveMedia(req, res, digest) {
  const expected = process.env.FEEDBACK_MEDIA_TOKEN_FILE ? readFileSync(process.env.FEEDBACK_MEDIA_TOKEN_FILE, 'utf8').trim() : '';
  const given = String(req.headers.authorization || '').replace(/^Bearer /, '');
  const notFound = () => { res.statusCode = 404; res.end(); };
  if (!expected || given.length !== expected.length || sha256(given) !== sha256(expected) || !SHA256.test(digest)) return notFound();
  const { jobs } = await readStore(storeFile());
  const job = Object.values(jobs).find((item) => ACTIVE.has(item.state) && item.imageSha256 === digest && item.imagePath);
  if (!job) return notFound();
  let data;
  try {
    data = await readFile(job.imagePath);
  } catch {
    return notFound();
  }
  if (sha256(data) !== digest) return notFound();
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  res.end(data);
}
