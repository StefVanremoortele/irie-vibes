// Self-service suggestions end to end against a fake agent platform, with a
// scratch feedback folder and job store (no git sync, no real platform).
// Run: node --test scripts/feedback-automation.test.mjs
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

const scratch = await mkdtemp(join(tmpdir(), 'feedback-automation-'));
const dir = join(scratch, 'feedback');
const IMAGE = Buffer.from('RIFF\x20\x00\x00\x00WEBPVP8 synthetic screenshot', 'binary');
const DIGEST = createHash('sha256').update(IMAGE).digest('hex');

// ---- Fake platform: records tasks; run states are set by the tests ----------
const tasks = [];
const runs = new Map();
const platform = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== 'Bearer platform-fixture-token') return reply(401, {});
    if (req.method === 'POST' && req.url === '/api/tasks') {
      const key = req.headers['idempotency-key'];
      const known = tasks.find((task) => task.key === key);
      if (known) return reply(200, { run_id: known.runId, created: false });
      const runId = randomUUID();
      tasks.push({ key, runId, body: JSON.parse(Buffer.concat(chunks).toString()) });
      runs.set(runId, { status: 'queued' });
      return reply(201, { run_id: runId, created: true });
    }
    const match = req.url.match(/^\/api\/runs\/([0-9a-f-]{36})$/);
    if (req.method === 'GET' && match && runs.has(match[1])) return reply(200, { id: match[1], ...runs.get(match[1]) });
    return reply(404, {});
  });
});

const suggestions = (title = 'Fit act photos on small screens') => ({
  title, recommended: 'B', options: ['A', 'B', 'C'].map((key) => ({
    key, title: `Option ${key}`, interpretation: `Reading ${key}.`, implementation: `Build ${key}.`, effort: 'S', vision: '✅ In line',
  })),
});
const complete = (runId, title) => runs.set(runId, { status: 'completed', result: { suggestions: suggestions(title), model: 'claude-sonnet-5-5', revision: 'a'.repeat(40) } });

let handleFeedbackRequest;
let site;
let base;

before(async () => {
  await new Promise((done) => platform.listen(0, '127.0.0.1', done));
  await writeFile(join(scratch, 'platform-token'), 'platform-fixture-token\n');
  await writeFile(join(scratch, 'media-token'), 'media-fixture-token\n');
  Object.assign(process.env, {
    FEEDBACK_DIR: dir,
    FEEDBACK_GIT_SYNC: '0',
    FEEDBACK_RUNNERS_FILE: join(scratch, 'runners.json'),
    FEEDBACK_AUTOMATION_FILE: join(scratch, 'automation.json'),
    AGENT_PLATFORM_URL: `http://127.0.0.1:${platform.address().port}`,
    AGENT_PLATFORM_TOKEN_FILE: join(scratch, 'platform-token'),
    FEEDBACK_MEDIA_TOKEN_FILE: join(scratch, 'media-token'),
    AUTOMATION_SOURCE_REPO: process.cwd(),
    AUTOMATION_SYNC_MS: '0',
  });
  ({ handleFeedbackRequest } = await import('./feedback-server.mjs'));
  site = createServer((req, res) => handleFeedbackRequest(req, res).then((handled) => { if (!handled) { res.statusCode = 404; res.end(); } }));
  await new Promise((done) => site.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${site.address().port}`;
});

after(async () => {
  site.close();
  platform.close();
  await rm(scratch, { recursive: true, force: true });
});

beforeEach(async () => {
  tasks.length = 0;
  runs.clear();
  await rm(dir, { recursive: true, force: true });
  await rm(join(scratch, 'automation.json'), { force: true });
  await mkdir(join(dir, 'entries'), { recursive: true });
});

async function addEntry(fields = {}) {
  const id = randomUUID();
  await mkdir(join(dir, 'images', id), { recursive: true });
  await writeFile(join(dir, 'images', id, 'screenshot.webp'), IMAGE);
  const entry = {
    id, name: 'Jah a the Creator', page: '/lineup', scope: 'page', message: 'foto te groot op gsm', status: 'New',
    createdAt: new Date().toISOString(), images: [{ name: 'screenshot.webp', type: 'image/webp', url: `/__feedback/images/${id}/screenshot.webp` }],
    metadata: { viewport: { width: 390, height: 844 }, region: { x: 10, y: 120, width: 370, height: 300 }, scroll: { x: 0, y: 0 }, userAgent: 'test' },
    ...fields,
  };
  await writeFile(join(dir, 'entries', `${id}.json`), `${JSON.stringify(entry, null, 2)}\n`);
  return id;
}

const readEntry = async (id) => JSON.parse(await readFile(join(dir, 'entries', `${id}.json`), 'utf8'));
const call = (path, { method = 'GET', body, origin = base, type = 'application/json', headers = {} } = {}) => fetch(`${base}${path}`, {
  method, headers: { ...(origin ? { Origin: origin } : {}), ...(body !== undefined ? { 'Content-Type': type } : {}), ...headers },
  body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
});
const suggest = (ids, options) => call('/__feedback/api/automation/suggest', { method: 'POST', body: { ids }, ...options });
const status = async () => (await call('/__feedback/api/automation')).json();

test('cross-site and malformed requests are refused by the server', async () => {
  const id = await addEntry();
  assert.equal((await suggest([id], { origin: '' })).status, 403);
  assert.equal((await suggest([id], { origin: 'https://evil.example' })).status, 403);
  assert.equal((await suggest([id], { type: 'text/plain' })).status, 415);
  assert.equal((await suggest(['../../etc'])).status, 400);
  assert.equal((await suggest(Array.from({ length: 6 }, () => randomUUID()))).status, 400);
  assert.equal(tasks.length, 0);
});

test('generate: one fixed job with a bounded snapshot, duplicates share it, result is written back', async () => {
  const id = await addEntry();
  const first = await (await suggest([id])).json();
  assert.equal(first.results[0].created, true);
  assert.equal(tasks.length, 1);
  const { body } = tasks[0];
  assert.equal(body.workflow, 'irie-feedback-suggestions');
  const snapshot = JSON.parse(body.source);
  assert.equal(snapshot.item.id, id);
  assert.equal(snapshot.item.region.width, 370);
  assert.match(snapshot.revision, /^[0-9a-f]{40}$/);
  assert.equal(snapshot.image_sha256, DIGEST);
  assert.ok(snapshot.vision.length > 100);
  assert.ok(snapshot.files.some((file) => file.path === 'src/pages/lineup/[slug].astro' || file.path === 'content/lineup.json'), JSON.stringify(snapshot.files.map((f) => f.path)));
  assert.ok(snapshot.files.reduce((sum, file) => sum + file.content.length, 0) <= 22000);

  // The other view clicks too: same run, nothing new submitted.
  const again = await (await suggest([id])).json();
  assert.equal(again.results[0].created, false);
  assert.equal(again.results[0].job.runId, first.results[0].job.runId);
  assert.equal(tasks.length, 1);

  // The runner frame shows the job; the model host can fetch the screenshot by digest only.
  const runners = await (await call('/__feedback/api/runners')).json();
  assert.deepEqual(runners.runners.at(-1).items, [id.slice(0, 8)]);
  const media = await call(`/__feedback/internal/media/${DIGEST}`, { headers: { Authorization: 'Bearer media-fixture-token' } });
  assert.equal(media.status, 200);
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), IMAGE);
  assert.equal((await call(`/__feedback/internal/media/${DIGEST}`, { headers: { Authorization: 'Bearer wrong' } })).status, 404);
  assert.equal((await call(`/__feedback/internal/media/${'b'.repeat(64)}`, { headers: { Authorization: 'Bearer media-fixture-token' } })).status, 404);

  complete(first.results[0].job.runId);
  const done = await status();
  assert.equal(done.jobs[id].suggest.state, 'ready');
  const entry = await readEntry(id);
  assert.equal(entry.status, 'New');
  assert.equal(entry.title, 'Fit act photos on small screens');
  assert.equal(entry.proposals.recommended, 'B');
  assert.deepEqual(entry.proposals.options.map((option) => option.key), ['A', 'B', 'C']);
  assert.equal(entry.proposals.runId, first.results[0].job.runId);
  assert.equal(entry.proposals.by, 'Claude (AI)');
  assert.equal(entry.proposals.chosen, undefined);
  // The job is over: its screenshot is no longer served.
  assert.equal((await call(`/__feedback/internal/media/${DIGEST}`, { headers: { Authorization: 'Bearer media-fixture-token' } })).status, 404);

  // The tester can choose a card; a chosen item can't be regenerated.
  assert.equal((await call(`/__feedback/api/entries/${id}/choose`, { method: 'POST', body: { option: 'A' } })).status, 200);
  const refused = await (await suggest([id])).json();
  assert.match(refused.results[0].error, /already chosen/);
  assert.equal(tasks.length, 1);
});

test('a title set by hand is kept; regenerate sends the previous option titles', async () => {
  const id = await addEntry({ title: 'Corrected by hand', proposals: { by: 'Claude (AI)', date: '2026-12-01T00:00:00Z', recommended: 'A', options: suggestions().options } });
  const started = await (await suggest([id])).json();
  assert.equal(started.results[0].job.mode, 'regenerate');
  assert.deepEqual(JSON.parse(tasks[0].body.source).previous_options, ['Option A', 'Option B', 'Option C']);
  complete(started.results[0].job.runId, 'Another goal');
  assert.equal((await status()).jobs[id].suggest.state, 'ready');
  const entry = await readEntry(id);
  assert.equal(entry.title, 'Corrected by hand');
  assert.equal(entry.proposals.runId, started.results[0].job.runId);
});

test('a delayed result does not overwrite a newer comment or choice', async () => {
  const id = await addEntry();
  const started = await (await suggest([id])).json();
  assert.equal((await call(`/__feedback/api/entries/${id}/replies`, { method: 'POST', body: { message: 'Ook op tablet' } })).status, 200);
  complete(started.results[0].job.runId);
  const job = (await status()).jobs[id].suggest;
  assert.equal(job.state, 'stale');
  const entry = await readEntry(id);
  assert.equal(entry.proposals, undefined);
  assert.equal(entry.comments.at(-1).message, 'Ook op tablet');

  // Regenerating while an unchosen set exists, then the tester picks an old card mid-run: the choice wins.
  const other = await addEntry({ proposals: { by: 'AI', date: '2026-12-01T00:00:00Z', recommended: 'A', options: suggestions().options } });
  const rerun = await (await suggest([other])).json();
  assert.equal((await call(`/__feedback/api/entries/${other}/choose`, { method: 'POST', body: { option: 'C' } })).status, 200);
  complete(rerun.results[0].job.runId);
  assert.equal((await status()).jobs[other].suggest.state, 'stale');
  assert.equal((await readEntry(other)).proposals.chosen, 'C');
  assert.equal((await readEntry(other)).proposals.runId, undefined);
});

test('a failed run is reported and a retry submits one new job', async () => {
  const id = await addEntry();
  const first = await (await suggest([id])).json();
  runs.set(first.results[0].job.runId, { status: 'failed', error: 'capability_failed:irie-suggest:model_unavailable', error_text: 'Writing suggestions failed: the model could not be reached.' });
  const failed = (await status()).jobs[id].suggest;
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /model could not be reached/);
  const retry = await (await suggest([id])).json();
  assert.equal(retry.results[0].created, true);
  assert.notEqual(retry.results[0].job.runId, first.results[0].job.runId);
  assert.equal(tasks.length, 2);
  assert.notEqual(tasks[0].key, tasks[1].key);
  assert.equal((await (await suggest([id])).json()).results[0].created, false); // a repeat click while it runs
  assert.equal(tasks.length, 2);
  complete(retry.results[0].job.runId);
  assert.equal((await status()).jobs[id].suggest.state, 'ready');
});

test('an interrupted writeback is retried without a second job or a second write', async () => {
  const id = await addEntry();
  const started = await (await suggest([id])).json();
  complete(started.results[0].job.runId);
  const file = join(dir, 'entries', `${id}.json`);
  await chmod(file, 0o444); // the save fails
  assert.equal((await status()).jobs[id].suggest.state, 'running');
  assert.equal((await readEntry(id)).proposals, undefined);
  await chmod(file, 0o644);
  assert.equal((await status()).jobs[id].suggest.state, 'ready');
  const written = await readEntry(id);
  assert.equal(written.proposals.runId, started.results[0].job.runId);
  assert.equal(tasks.length, 1);

  // A crash after the save but before the job was marked: the next sync sees the write and does not repeat it.
  const store = JSON.parse(await readFile(join(scratch, 'automation.json'), 'utf8'));
  const job = store.jobs[`${id}:suggest`];
  Object.assign(job, { state: 'writing', result: { suggestions: suggestions('Other'), model: 'x', revision: 'a'.repeat(40) } });
  await writeFile(join(scratch, 'automation.json'), JSON.stringify(store));
  assert.equal((await status()).jobs[id].suggest.state, 'ready');
  assert.deepEqual(await readEntry(id), written);
});

test('a submission lost on the way is resent with the same key', async () => {
  const id = await addEntry();
  const url = process.env.AGENT_PLATFORM_URL;
  process.env.AGENT_PLATFORM_URL = 'http://127.0.0.1:9'; // unreachable
  const queued = await (await suggest([id])).json();
  assert.equal(queued.results[0].job.state, 'queued');
  process.env.AGENT_PLATFORM_URL = url;
  const running = (await status()).jobs[id].suggest;
  assert.equal(running.state, 'queued'); // submitted now, platform still queued
  assert.equal(tasks.length, 1);
  complete(tasks[0].runId);
  assert.equal((await status()).jobs[id].suggest.state, 'ready');
});

test('with git sync the result is pushed; a failed push is retried without a second commit', async () => {
  const { execFileSync } = await import('node:child_process');
  const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  const remote = join(scratch, 'remote.git');
  const clone = join(scratch, 'clone');
  await rm(remote, { recursive: true, force: true });
  await rm(clone, { recursive: true, force: true });
  sh(scratch, 'init', '-q', '--bare', '-b', 'main', remote);
  sh(scratch, 'clone', '-q', remote, clone);
  for (const [key, value] of Object.entries({ 'user.name': 'feedback test', 'user.email': 'test@localhost' })) sh(clone, 'config', key, value);
  const saved = { dir: process.env.FEEDBACK_DIR, sync: process.env.FEEDBACK_GIT_SYNC };
  try {
    // Seed the remote with one entry, as the CMS or another server would.
    process.env.FEEDBACK_DIR = dir;
    const id = await addEntry();
    await mkdir(join(clone, 'entries'), { recursive: true });
    await mkdir(join(clone, 'images', id), { recursive: true });
    await writeFile(join(clone, 'entries', `${id}.json`), await readFile(join(dir, 'entries', `${id}.json`)));
    await writeFile(join(clone, 'images', id, 'screenshot.webp'), IMAGE);
    await writeFile(join(clone, '.gitignore'), 'index.md\n'); // as in the real feedback repo
    sh(clone, 'add', '-A');
    sh(clone, 'commit', '-q', '-m', 'seed');
    sh(clone, 'push', '-q', 'origin', 'HEAD:main');
    sh(clone, 'branch', '-q', '--set-upstream-to=origin/main');
    Object.assign(process.env, { FEEDBACK_DIR: clone, FEEDBACK_GIT_SYNC: '1' });

    const started = await (await suggest([id])).json();
    complete(started.results[0].job.runId);
    await chmod(join(remote, 'objects'), 0o555); // the push fails
    assert.equal((await status()).jobs[id].suggest.state, 'running');
    await chmod(join(remote, 'objects'), 0o755);
    assert.equal((await status()).jobs[id].suggest.state, 'ready');
    const pushed = JSON.parse(sh(remote, 'show', `main:entries/${id}.json`));
    assert.equal(pushed.proposals.runId, started.results[0].job.runId);
    const log = sh(remote, 'log', '--format=%s', 'main');
    assert.equal(log.split('\n').filter((line) => line.startsWith('Suggestions for feedback')).length, 1, log);
    assert.equal(tasks.length, 1);
  } finally {
    await chmod(join(remote, 'objects'), 0o755).catch(() => {});
    process.env.FEEDBACK_DIR = saved.dir;
    process.env.FEEDBACK_GIT_SYNC = saved.sync;
  }
});
