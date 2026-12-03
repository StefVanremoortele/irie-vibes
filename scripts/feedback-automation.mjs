// Self-service feedback automation: testers start "Generate suggestions" from
// /feedback; this backend submits fixed jobs to the private agent platform and
// writes the validated result back to the feedback entry.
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
//      AUTOMATION_SERVICE (name recorded as writer), AUTOMATION_DAILY_RUNS (default 50).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { dirname, extname, join, posix, resolve } from 'node:path';
import { promisify } from 'node:util';

export const SUGGEST_WORKFLOW = 'irie-feedback-suggestions';
export const MAX_SUGGEST_BATCH = 5;
const MAX_ACTIVE_SUGGEST = 5;
const ACTIVE = new Set(['submitting', 'running', 'writing']);
const WRITE_CLAIM_MS = 2 * 60 * 1000;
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
const serviceName = () => process.env.AUTOMATION_SERVICE || `pid-${process.pid}`;
const dailyLimit = () => Number(process.env.AUTOMATION_DAILY_RUNS) || 50;

// ---- Durable job store ------------------------------------------------------

function storeFile() {
  return resolve(process.env.FEEDBACK_AUTOMATION_FILE || join(process.env.HOME || process.cwd(), '.local/state/irie-vibes/automation.json'));
}

async function readStore(file) {
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    return { jobs: data.jobs && typeof data.jobs === 'object' ? data.jobs : {}, seq: data.seq && typeof data.seq === 'object' ? data.seq : {}, days: data.days && typeof data.days === 'object' ? data.days : {} };
  } catch {
    return { jobs: {}, seq: {}, days: {} };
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
  const state = job.state === 'submitting' ? 'queued' : job.state === 'writing' ? 'running' : job.state;
  return {
    kind: job.kind,
    state: job.platformStatus === 'queued' && state === 'running' ? 'queued' : state,
    runId: job.runId || '',
    startedAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(job.error ? { error: job.error } : {}),
    ...(job.mode ? { mode: job.mode } : {}),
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

async function relevantFiles(repo, revision, entry) {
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
  for (const path of order.slice(0, 8)) {
    const room = Math.min(FILE_CAP, FILES_CAP - total);
    if (room < 400) break;
    const piece = clip(texts.get(path) ?? await show(path), room);
    total += piece.content.length;
    files.push({ path, ...piece });
  }
  return files;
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

export async function buildSnapshot(dir, entry) {
  const repo = sourceRepo();
  const revision = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim();
  const vision = (await git(repo, 'show', `${revision}:VISION.md`)).stdout.slice(0, 7000);
  const files = await relevantFiles(repo, revision, entry);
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
  const { imageSha256, imagePath } = await screenshot(dir, entry);
  const previous = (entry.proposals?.options || []).map((option) => text(option?.title, 120)).filter(Boolean).slice(0, 3);
  const snapshot = { item, revision, vision, files, image_sha256: imageSha256 || null, ...(previous.length ? { previous_options: previous } : {}) };
  return { snapshot, imagePath, revision };
}

// ---- Eligibility and the input digest ---------------------------------------

const hasOptions = (entry) => Array.isArray(entry.proposals?.options) && entry.proposals.options.length > 0;

// Why an item can't get suggestions now, or '' when it can.
export function suggestBlocker(entry) {
  if (entry.status !== 'New') return 'Only new feedback gets suggestions.';
  if (entry.proposals?.chosen) return 'An option is already chosen; clear the choice first.';
  return '';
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

// Sends a job to the platform. The idempotency key makes a repeat after a crash
// or a lost response return the same run.
async function submit(job) {
  let response;
  try {
    response = await platformRequest('POST', '/api/tasks', {
      workflow: SUGGEST_WORKFLOW, objective: `Irie Vibes feedback ${job.item.slice(0, 8)}`, source: job.source,
    }, job.key);
  } catch {
    return updateJob(job, { error: '' }); // stays "submitting"; the next sync retries with the same key
  }
  if (response.status === 200 || response.status === 201) {
    return updateJob(job, { state: 'running', runId: String(response.body.run_id || ''), platformStatus: 'queued', source: undefined, error: '' });
  }
  return updateJob(job, { state: 'failed', error: response.status === 403 ? 'The agent platform refused this job.' : 'The agent platform did not accept the job.', source: undefined });
}

// Applies `fields` to the stored job, if it is still the same job (same key).
async function updateJob(job, fields) {
  return withStore((data) => {
    const current = data.jobs[jobKey(job.item, job.kind)];
    if (!current || current.key !== job.key) return job;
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
      && ['S', 'M', 'L'].includes(option.effort));
}

async function follow(job) {
  if (job.state === 'submitting') return submit({ ...job, source: job.source });
  if (job.state !== 'running') return job;
  let response;
  try {
    response = await platformRequest('GET', `/api/runs/${job.runId}`);
  } catch {
    return job;
  }
  if (response.status !== 200) return job;
  const runState = response.body.status;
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
  const { suggestions, model, revision } = claimed.result;
  try {
    await deps.commitEntry(claimed.item, (entry) => {
      if (entry.proposals?.runId === claimed.runId) return null; // written before; only the push is retried
      if (suggestDigest(entry) !== claimed.inputDigest) throw new StaleResult();
      return {
        ...entry,
        ...(typeof entry.title === 'string' && entry.title.trim() ? {} : { title: suggestions.title }),
        proposals: { by: byLine(model), date: now(), recommended: suggestions.recommended, options: suggestions.options, runId: claimed.runId, revision },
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

let syncing;
let lastSync = 0;

// Follows every active job once: resubmits, polls the platform, writes results back.
export async function syncJobs(deps) {
  if (!automationEnabled()) return;
  if (syncing) return syncing;
  lastSync = Date.now();
  syncing = (async () => {
    const { jobs } = await readStore(storeFile());
    for (const job of Object.values(jobs)) {
      if (!ACTIVE.has(job.state)) continue;
      try {
        const followed = await follow(job);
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
    const { jobs } = await readStore(storeFile());
    if (Object.values(jobs).some((job) => ACTIVE.has(job.state))) void syncJobs(deps);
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
  return { enabled: true, limits: { suggestBatch: MAX_SUGGEST_BATCH }, jobs: out };
}

// Active jobs as runners, so /feedback shows its working frame.
export async function automationRunners() {
  if (!automationEnabled()) return [];
  const { jobs } = await readStore(storeFile());
  const active = Object.values(jobs).filter((job) => ACTIVE.has(job.state));
  if (!active.length) return [];
  return [{
    items: active.map((job) => job.item.slice(0, 8)),
    label: 'Generating suggestions',
    startedAt: active.map((job) => job.createdAt).sort()[0],
  }];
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
