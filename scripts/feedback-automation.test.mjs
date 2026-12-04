// Self-service suggestions and builds end to end against a fake agent platform,
// with a scratch feedback folder, job store, preview folder and source clone
// (no git sync, no real platform, nothing pushed).
// Run: node --test scripts/feedback-automation.test.mjs
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
const cancellations = [];
let cancelFailures = 0;
let beforeRunRead;
const runs = new Map();
const platform = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', async () => {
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
    const cancel = req.url.match(/^\/api\/runs\/([0-9a-f-]{36})\/cancel$/);
    if (req.method === 'POST' && cancel && runs.has(cancel[1])) {
      if (cancelFailures > 0) {
        cancelFailures -= 1;
        return reply(503, {});
      }
      cancellations.push(cancel[1]);
      return reply(200, { cancel_requested: true });
    }
    const match = req.url.match(/^\/api\/runs\/([0-9a-f-]{36})$/);
    if (req.method === 'GET' && match && runs.has(match[1])) {
      await beforeRunRead?.(match[1]);
      return reply(200, { id: match[1], ...runs.get(match[1]) });
    }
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

// Candidate commits go to a scratch clone, never to this repository.
const source = join(scratch, 'source.git');
execFileSync('git', ['clone', '--quiet', '--bare', '--shared', process.cwd(), source]);
const sh = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
// Merges push to a scratch "GitHub" (a bare repository sharing the objects), whose dev starts at HEAD.
const siteRemote = join(scratch, 'site.git');
execFileSync('git', ['clone', '--quiet', '--bare', '--shared', source, siteRemote]);
const rsh = (...args) => execFileSync('git', args, { cwd: siteRemote, encoding: 'utf8' }).trim();
const HEAD_SHA = sh('rev-parse', 'HEAD');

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
    AUTOMATION_SOURCE_REPO: source,
    AUTOMATION_SYNC_MS: '0',
    FEEDBACK_PREVIEW_DIR: join(scratch, 'previews'),
    FEEDBACK_PREVIEW_ORIGIN: 'https://preview.example.test',
    FEEDBACK_MERGE_REMOTE: siteRemote,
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
  cancellations.length = 0;
  cancelFailures = 0;
  beforeRunRead = undefined;
  runs.clear();
  await rm(dir, { recursive: true, force: true });
  await rm(join(scratch, 'automation.json'), { force: true });
  await mkdir(join(dir, 'entries'), { recursive: true });
  rsh('update-ref', 'refs/heads/dev', HEAD_SHA);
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

// ---- Build selected changes ----------------------------------------------------

const OPTIONS = suggestions().options;
const chosenEntry = (fields = {}) => addEntry({ title: 'Make the lineup banner smaller', proposals: { by: 'Claude (AI)', date: '2026-12-01T00:00:00Z', recommended: 'B', options: OPTIONS, chosen: 'B', chosenAt: '2026-12-01T00:01:00Z' }, ...fields });
const build = (ids, options) => call('/__feedback/api/automation/build', { method: 'POST', body: { ids }, ...options });
const PUBLIC_FILE = sh('ls-tree', '-r', '--name-only', 'HEAD', 'public/assets').split('\n')[0].replace(/^public\//, '');
const PUBLIC_SHA = createHash('sha256').update(execFileSync('git', ['show', `HEAD:public/${PUBLIC_FILE}`], { cwd: source })).digest('hex');

// What the platform returns for a finished build: changed files, patch, checks and the generated part of the site.
async function buildResult(task, { damaged = false } = {}) {
  const snapshot = JSON.parse(task.body.source);
  const site = await mkdtemp(join(scratch, 'dist-'));
  const generated = {
    'index.html': '<a href="/lineup/">Line-up</a><img src="/assets/x.png" srcset="/a.png 1x, /b.png 2x"><a href="//cdn.example/x">x</a><div style="background-image:url(&#34;/assets/bg.webp&#34;)"></div>',
    'lineup/index.html': '<link rel="stylesheet" href="/_astro/a.css"><h1>Line-up</h1>',
    '_astro/a.css': '.hero{background:url(/assets/hero.webp)}',
  };
  for (const [name, content] of Object.entries(generated)) {
    await mkdir(join(site, name, '..'), { recursive: true });
    await writeFile(join(site, name), content);
  }
  execFileSync('tar', ['-cJf', join(site, '..', `${task.runId}.tar.xz`), '-C', site, ...Object.keys(generated)]);
  let archive = await readFile(join(site, '..', `${task.runId}.tar.xz`));
  const archiveSha = createHash('sha256').update(archive).digest('hex');
  if (damaged) archive = Buffer.concat([archive, Buffer.from('x')]);
  const manifest = Object.fromEntries(Object.entries(generated).map(([name, content]) => [name, createHash('sha256').update(content).digest('hex')]));
  manifest[PUBLIC_FILE] = PUBLIC_SHA;
  return {
    item: snapshot.item.id, option: snapshot.option.key, revision: snapshot.revision, lockfile: snapshot.lockfile,
    summary: 'The banner is smaller on phones.', repaired: false,
    files: { 'src/pages/lineup/index.astro': '<main class="hero hero--small"/>\n' },
    patch: '--- a/src/pages/lineup/index.astro\n+++ b/src/pages/lineup/index.astro\n',
    checks: { check: { exit_code: 0, seconds: 12.1, output: '0 errors' }, build: { exit_code: 0, seconds: 4.2, output: 'Complete!' } },
    preview: { archive: archive.toString('base64'), archive_sha256: archiveSha, manifest, public: [PUBLIC_FILE] },
    usage: [{ model: 'gpt-6.1-sol', profile: 'codex-light' }],
  };
}
const finish = async (task, options) => runs.set(task.runId, { status: 'completed', result: await buildResult(task, options) });

test('build: the chosen option is claimed, built once and previewed; the item stays In progress', async () => {
  const id = await chosenEntry();
  const first = await (await build([id])).json();
  assert.equal(first.results[0].created, true, JSON.stringify(first));
  let entry = await readEntry(id);
  assert.equal(entry.status, 'In progress');
  assert.equal(entry.interpretation.text, 'Reading B.');
  assert.equal(entry.build.option, 'B');
  assert.match(entry.build.revision, /^[0-9a-f]{40}$/);
  await status();
  assert.equal(tasks.length, 1);
  const { body } = tasks[0];
  assert.equal(body.workflow, 'irie-feedback-build');
  const snapshot = JSON.parse(body.source);
  assert.equal(snapshot.option.key, 'B');
  assert.equal(snapshot.option.implementation, 'Build B.');
  assert.match(snapshot.lockfile, /^[0-9a-f]{64}$/);
  assert.equal(snapshot.revision, entry.build.revision);
  // The whole site's source goes along (the platform picks from it); the page's own files come first as the focus.
  const paths = snapshot.files.map((file) => file.path);
  assert.ok(snapshot.files.reduce((sum, file) => sum + file.content.length, 0) <= 300000);
  assert.ok(paths.includes('src/styles/tokens.css') && paths.includes('src/components/Header.astro'), paths.join(' '));
  assert.ok(snapshot.focus.length && snapshot.focus.every((path, index) => paths[index] === path), JSON.stringify(snapshot.focus));
  assert.ok(!paths.some((path) => path.startsWith('src/feedback/') || path.startsWith('src/data/generated/')));
  assert.equal(snapshot.undo, undefined);
  assert.equal(entry.build.key, tasks[0].key);

  // A second click, from either view: the same job, nothing new sent.
  const again = await (await build([id])).json();
  assert.equal(again.results[0].created, false);
  assert.equal(tasks.length, 1);
  const runners = await (await call('/__feedback/api/runners')).json();
  assert.ok(runners.runners.some((runner) => runner.label === 'Building' && runner.items.includes(id.slice(0, 8))));

  await finish(tasks[0]);
  const done = await status();
  assert.equal(done.jobs[id].build.state, 'ready', JSON.stringify(done.jobs[id]));
  entry = await readEntry(id);
  const runId = tasks[0].runId;
  assert.equal(entry.status, 'In progress');
  assert.equal(entry.interpretation.commit, undefined);
  assert.equal(entry.build.runId, runId);
  assert.equal(entry.build.preview, `https://preview.example.test/${runId}/lineup/`);
  assert.equal(entry.build.checks.check.passed, true);
  assert.equal(entry.build.summary, 'The banner is smaller on phones.');
  // The candidate commit: the changed file on top of the pinned revision, on a local branch.
  assert.equal(sh('rev-parse', entry.build.branch), entry.build.candidate);
  assert.equal(sh('rev-parse', `${entry.build.candidate}^`), entry.build.revision);
  assert.equal(sh('show', `${entry.build.candidate}:src/pages/lineup/index.astro`), '<main class="hero hero--small"/>');
  // The preview: links point into the run's folder; public files come from the revision.
  const root = join(scratch, 'previews', runId);
  const home = await readFile(join(root, 'index.html'), 'utf8');
  assert.match(home, new RegExp(`href="/${runId}/lineup/"`));
  assert.match(home, new RegExp(`srcset="/${runId}/a.png 1x, /${runId}/b.png 2x"`));
  assert.match(home, /href="\/\/cdn.example\/x"/);
  assert.match(home, new RegExp(`url\\(&#34;/${runId}/assets/bg.webp`));
  assert.match(await readFile(join(root, '_astro/a.css'), 'utf8'), new RegExp(`url\\(/${runId}/assets/hero.webp\\)`));
  assert.equal(createHash('sha256').update(await readFile(join(root, PUBLIC_FILE))).digest('hex'), PUBLIC_SHA);
  // Patch and check output are kept beside the job store.
  assert.match(await readFile(join(scratch, 'builds', runId, 'patch.diff'), 'utf8'), /lineup\/index.astro/);
  assert.equal(JSON.parse(await readFile(join(scratch, 'builds', runId, 'build.json'), 'utf8')).candidate, entry.build.candidate);

  // Built now: a new click is refused; accepting stays with the tester.
  assert.match((await (await build([id])).json()).results[0].error, /review the preview/);
  assert.equal(tasks.length, 1);
});

test('build refusals: no choice, already built, closed; an older In progress item can still choose', async () => {
  const unchosen = await addEntry({ proposals: { by: 'AI', recommended: 'A', options: OPTIONS } });
  const none = await addEntry();
  const committed = await chosenEntry({ status: 'In progress', interpretation: { text: 'Done before', commit: 'abc1234' } });
  const closed = await chosenEntry({ status: 'Done' });
  const out = await (await build([unchosen, none, committed])).json();
  assert.match(out.results[0].error, /Choose an option first/);
  assert.match(out.results[1].error, /Generate suggestions/);
  assert.match(out.results[2].error, /Already built/);
  assert.match((await (await build([closed])).json()).results[0].error, /new or in-progress/);
  assert.equal((await build(Array.from({ length: 4 }, () => randomUUID()))).status, 400);
  assert.equal((await build([unchosen], { origin: 'https://evil.example' })).status, 403);
  assert.equal(tasks.length, 0);

  // In progress from before self-service, with proposals but no choice: choose once, then build.
  const legacy = await addEntry({ status: 'In progress', proposals: { by: 'AI', recommended: 'A', options: OPTIONS } });
  assert.equal((await call(`/__feedback/api/entries/${legacy}/choose`, { method: 'POST', body: { option: 'C' } })).status, 200);
  assert.equal((await call(`/__feedback/api/entries/${legacy}/choose`, { method: 'POST', body: { option: 'A' } })).status, 409);
  const started = await (await build([legacy])).json();
  assert.equal(started.results[0].created, true);
  assert.equal((await readEntry(legacy)).build.option, 'C');
  // In progress without proposals: suggestions can be generated for it.
  const bare = await addEntry({ status: 'In progress' });
  assert.equal((await (await suggest([bare])).json()).results[0].created, true);
});

test('builds wait their turn: one on the platform at a time', async () => {
  const first = await chosenEntry();
  const second = await chosenEntry();
  const out = await (await build([first, second])).json();
  assert.deepEqual(out.results.map((result) => result.job.state), ['queued', 'queued']);
  await status();
  assert.equal(tasks.length, 1);
  assert.equal((await status()).jobs[second].build.state, 'queued');
  await finish(tasks[0]);
  await status();
  assert.equal(tasks.length, 2);
  await finish(tasks[1]);
  const done = await status();
  assert.equal(done.jobs[first].build.state, 'ready');
  assert.equal(done.jobs[second].build.state, 'ready');
});

test('a failed build is reported, the item stays claimed, and a retry builds once', async () => {
  const id = await chosenEntry();
  await build([id]);
  await status();
  runs.set(tasks[0].runId, { status: 'failed', error: 'build_failed', result: { reason: 'astro check failed' } });
  const failed = (await status()).jobs[id].build;
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /did not pass astro check/);
  assert.equal((await readEntry(id)).status, 'In progress');
  assert.equal((await readEntry(id)).build.preview, undefined);

  const retry = await (await build([id])).json();
  assert.equal(retry.results[0].created, true);
  await status();
  assert.equal(tasks.length, 2);
  assert.notEqual(tasks[1].key, tasks[0].key);
  assert.equal((await readEntry(id)).build.key, tasks[1].key);
  await finish(tasks[1]);
  assert.equal((await status()).jobs[id].build.state, 'ready');
  assert.equal((await readEntry(id)).build.runId, tasks[1].runId);
});

test('an interrupted build writeback is retried without a second commit or preview', async () => {
  const id = await chosenEntry();
  await build([id]);
  await status();
  await finish(tasks[0]);
  await chmod(join(dir, 'entries', `${id}.json`), 0o444);
  await chmod(join(dir, 'entries'), 0o555);
  try {
    assert.equal((await status()).jobs[id].build.state, 'running');
  } finally {
    await chmod(join(dir, 'entries'), 0o755);
    await chmod(join(dir, 'entries', `${id}.json`), 0o644);
  }
  const first = JSON.parse(await readFile(join(scratch, 'builds', tasks[0].runId, 'build.json'), 'utf8')).candidate;
  assert.equal((await status()).jobs[id].build.state, 'ready');
  const entry = await readEntry(id);
  assert.equal(entry.build.candidate, first);
  assert.equal(sh('for-each-ref', '--format=%(refname)', `refs/heads/feedback/${id.slice(0, 8)}-*`).split('\n').length, 1);
  assert.equal(tasks.length, 1);
});

test('a damaged preview fails the build instead of serving it', async () => {
  const id = await chosenEntry();
  await build([id]);
  await status();
  await finish(tasks[0], { damaged: true });
  const job = (await status()).jobs[id].build;
  assert.equal(job.state, 'failed');
  assert.match(job.error, /damaged/);
  assert.deepEqual((await readdir(join(scratch, 'previews'))).filter((name) => !name.startsWith('.')).includes(tasks[0].runId), false);
});

// ---- Merge into dev ----------------------------------------------------------------

const merge = (ids, options) => call('/__feedback/api/automation/merge', { method: 'POST', body: { ids }, ...options });

async function builtItem() {
  const id = await chosenEntry();
  await build([id]);
  await status();
  await finish(tasks.at(-1));
  await status();
  const entry = await readEntry(id);
  assert.match(entry.build.candidate || '', /^[0-9a-f]{40}$/, JSON.stringify(entry.build));
  return { id, entry };
}

// Someone else's commit on dev (a CMS save, another merge).
function devCommit(path, content) {
  const env = { ...process.env, GIT_INDEX_FILE: join(scratch, `index-${randomUUID()}`),
    GIT_AUTHOR_NAME: 'CMS', GIT_AUTHOR_EMAIL: 'cms@example.test', GIT_COMMITTER_NAME: 'CMS', GIT_COMMITTER_EMAIL: 'cms@example.test' };
  const git = (args, input) => execFileSync('git', args, { cwd: siteRemote, env, input, encoding: 'utf8' }).trim();
  git(['read-tree', 'refs/heads/dev']);
  const blob = git(['hash-object', '-w', '--stdin'], content);
  git(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
  const commit = git(['commit-tree', git(['write-tree']), '-p', 'refs/heads/dev', '-m', `Change ${path}`]);
  git(['update-ref', 'refs/heads/dev', commit]);
  return commit;
}

test('merge: the checked commit goes onto dev; two clicks at once merge once', async () => {
  const { id, entry } = await builtItem();
  const candidate = entry.build.candidate;
  assert.equal((await status()).merge, true);
  const both = await Promise.all([merge([id]), merge([id])].map(async (pending) => (await pending).json()));
  const results = both.map((body) => body.results[0]);
  assert.deepEqual(results.map((result) => result.commit), [candidate, candidate], JSON.stringify(results));
  assert.deepEqual(results.map((result) => result.created).sort(), [false, true]);
  assert.equal(rsh('rev-parse', 'refs/heads/dev'), candidate); // dev had not moved: exactly what the worker checked
  const merged = await readEntry(id);
  assert.equal(merged.status, 'In progress');
  assert.equal(merged.interpretation.commit, candidate);
  assert.equal(merged.build.merged.commit, candidate);
  assert.equal(JSON.parse(await readFile(join(scratch, 'builds', entry.build.runId, 'merge.json'), 'utf8')).commit, candidate);
  assert.equal((await (await merge([id])).json()).results[0].created, false);
  assert.match((await (await build([id])).json()).results[0].error, /Already built/);
});

test('merge onto a newer dev combines the change; a conflict is refused and nothing is pushed', async () => {
  const { id, entry } = await builtItem();
  const other = devCommit('content/merge-test.json', '{"x":1}\n');
  const body = await (await merge([id])).json();
  const { commit, created } = body.results[0];
  assert.equal(created, true, JSON.stringify(body));
  assert.notEqual(commit, entry.build.candidate);
  assert.equal(rsh('rev-parse', 'refs/heads/dev'), commit);
  assert.equal(rsh('rev-parse', `${commit}^`), other);
  assert.equal(rsh('show', `${commit}:src/pages/lineup/index.astro`), '<main class="hero hero--small"/>');
  assert.equal(rsh('show', `${commit}:content/merge-test.json`), '{"x":1}');
  assert.match(rsh('log', '-1', '--format=%B', commit), new RegExp(`Candidate: ${entry.build.candidate}`));
  assert.equal((await readEntry(id)).interpretation.commit, commit);

  const second = await builtItem();
  const conflicting = devCommit('src/pages/lineup/index.astro', '<main class="hero hero--huge"/>\n');
  const refused = await (await merge([second.id])).json();
  assert.match(refused.results[0].error, /conflicts with newer changes/);
  assert.equal(rsh('rev-parse', 'refs/heads/dev'), conflicting);
  assert.equal((await readEntry(second.id)).interpretation.commit, undefined);
});

test('merge refusals: not built, cross-site; a merge already on dev is only recorded', async () => {
  const plain = await chosenEntry();
  assert.match((await (await merge([plain])).json()).results[0].error, /Build it first/);
  assert.equal((await merge([plain], { origin: 'https://evil.example' })).status, 403);
  assert.equal((await merge([plain], { type: 'text/plain' })).status, 415);
  const { id, entry } = await builtItem();
  rsh('update-ref', 'refs/heads/dev', entry.build.candidate); // pushed earlier, but the record was lost
  const body = await (await merge([id])).json();
  assert.deepEqual(body.results[0], { id, commit: entry.build.candidate, created: false });
  assert.equal(rsh('rev-parse', 'refs/heads/dev'), entry.build.candidate);
  assert.equal((await readEntry(id)).interpretation.commit, entry.build.candidate);
});


const deleteItem = (id, options) => call(`/__feedback/api/entries/${id}`, { method: 'DELETE', body: {}, ...options });
const previewFile = (run) => join(scratch, 'previews', run, 'index.html');

test('delete removes previews after the last reference, keeps evidence, and is safe to repeat', async () => {
  const { id, entry } = await builtItem();
  const run = entry.build.runId;
  const shared = await addEntry({ build: entry.build });
  const olderRun = randomUUID();
  await mkdir(join(scratch, 'previews', olderRun), { recursive: true });
  await writeFile(previewFile(olderRun), 'Old preview');
  await mkdir(join(scratch, 'builds', olderRun), { recursive: true });
  await writeFile(join(scratch, 'builds', olderRun, 'build.json'), JSON.stringify({ item: id }));
  assert.equal((await deleteItem(id, { origin: 'https://other.example' })).status, 403);
  assert.equal((await deleteItem(id)).status, 200);
  assert.equal((await deleteItem(id)).status, 200);
  await assert.rejects(readEntry(id), { code: 'ENOENT' });
  await assert.rejects(stat(join(dir, 'images', id)), { code: 'ENOENT' });
  await assert.rejects(stat(previewFile(olderRun)), { code: 'ENOENT' });
  await stat(previewFile(run));
  assert.equal((await deleteItem(shared)).status, 200);
  await assert.rejects(stat(previewFile(run)), { code: 'ENOENT' });
  await stat(join(scratch, 'builds', run, 'patch.diff'));
});

test('delete cancels an active build with retry and removes a queued build before submission', async () => {
  const active = await chosenEntry();
  const queued = await chosenEntry();
  await build([active, queued]);
  await status();
  assert.equal(tasks.length, 1);
  assert.equal((await deleteItem(queued)).status, 200);
  cancelFailures = 1;
  assert.equal((await deleteItem(active)).status, 200);
  await status();
  await status();
  assert.deepEqual(cancellations, [tasks[0].runId]);
  assert.equal(tasks.length, 1);
});

test('a completed result arriving after deletion cannot publish or restore the item', async () => {
  const id = await chosenEntry();
  await build([id]);
  await status();
  await finish(tasks[0]);
  let resume;
  const wait = new Promise((resolve) => { resume = resolve; });
  let reading;
  const started = new Promise((resolve) => { reading = resolve; });
  beforeRunRead = async () => { reading(); await wait; };
  const poll = status();
  try {
    await started;
    assert.equal((await deleteItem(id)).status, 200);
  } finally {
    resume();
  }
  await poll;
  await status();
  await assert.rejects(stat(previewFile(tasks[0].runId)), { code: 'ENOENT' });
  await assert.rejects(readEntry(id), { code: 'ENOENT' });
});

// ---- Undo, history, and options that cannot be built ------------------------------

// Commits on the scratch source repository's branch (HEAD), as a CMS save or a developer would make.
function sourceCommit(changes, message, date = '2026-11-20T12:00:00Z') {
  const env = { ...process.env, GIT_INDEX_FILE: join(scratch, `index-${randomUUID()}`), GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.test',
    GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'dev@example.test', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  const git = (args, input) => execFileSync('git', args, { cwd: source, env, input, encoding: 'utf8' }).trim();
  git(['read-tree', 'HEAD']);
  for (const [path, content] of Object.entries(changes)) {
    git(['update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '--stdin'], content)},${path}`]);
  }
  const commit = git(['commit-tree', git(['write-tree']), '-p', 'HEAD', '-m', message]);
  git(['update-ref', 'HEAD', commit]);
  return commit;
}
const showAt = (ref, path) => execFileSync('git', ['show', `${ref}:${path}`], { cwd: source, encoding: 'utf8' });
const applyEdits = (text, edits) => edits.reduce((current, edit) => {
  assert.equal(current.split(edit.find).length, 2, `find occurs once: ${edit.find.slice(0, 60)}`);
  return current.replace(edit.find, () => edit.replace);
}, text);

async function withSourceHistory(work) {
  const original = sh('rev-parse', 'HEAD');
  try {
    const css = showAt('HEAD', 'src/styles/global.css');
    const lines = css.split('\n');
    const middle = Math.floor(lines.length / 2);
    const styled = [...lines.slice(0, middle), '.frame { border-top: 3px solid var(--accent); }', ...lines.slice(middle)].join('\n');
    const design = sourceCommit({ 'src/styles/global.css': styled, 'README.md': `${showAt('HEAD', 'README.md')}\nDesign notes.\n` }, 'Coloured frame edges');
    const later = sourceCommit({ 'content/merge-test.json': '{"x":1}\n' }, 'Update Content pages', '2026-11-25T12:00:00Z');
    await work({ design, later, css, styled });
  } finally {
    sh('update-ref', 'HEAD', original);
  }
}

test('suggestions see recent changes; an undo option is stored with its commit', async () => {
  await withSourceHistory(async ({ design }) => {
    const id = await addEntry();
    const started = await (await suggest([id])).json();
    const snapshot = JSON.parse(tasks[0].body.source);
    const listed = snapshot.history.find((change) => change.subject === 'Coloured frame edges');
    assert.deepEqual(listed, { id: design.slice(0, 12), date: '2026-11-20', subject: 'Coloured frame edges', files: ['src/styles/global.css'], more: 0 });
    assert.equal(snapshot.history[0].subject, 'Update Content pages');
    const result = suggestions();
    result.options[1].undo = design.slice(0, 12);
    result.options[2].undo = 'f'.repeat(12); // not a commit here: dropped
    runs.set(started.results[0].job.runId, { status: 'completed', result: { suggestions: result, model: 'm', revision: sh('rev-parse', 'HEAD') } });
    await status();
    const entry = await readEntry(id);
    assert.deepEqual(entry.proposals.options[1].undo, { commit: design, date: '2026-11-20', subject: 'Coloured frame edges' });
    assert.equal(entry.proposals.options[2].undo, undefined);
    assert.equal(entry.proposals.options[0].undo, undefined);
  });
});

test('undo: the chosen change is reverted by git and sent as edits, without source files', async () => {
  await withSourceHistory(async ({ design, css, styled }) => {
    const options = suggestions().options.map((option) => (option.key === 'B' ? { ...option, undo: { commit: design, date: '2026-11-20', subject: 'Coloured frame edges' } } : option));
    const id = await chosenEntry({ proposals: { by: 'Claude (AI)', date: '2026-12-01T00:00:00Z', recommended: 'B', options, chosen: 'B', chosenAt: '2026-12-01T00:01:00Z' } });
    const first = await (await build([id])).json();
    assert.equal(first.results[0].created, true, JSON.stringify(first));
    await status();
    const snapshot = JSON.parse(tasks.at(-1).body.source);
    assert.equal(snapshot.option.undo, design);
    assert.deepEqual(snapshot.files, []);
    assert.equal(snapshot.undo.commit, design);
    assert.deepEqual(snapshot.undo.skipped, ['README.md']);
    assert.match(snapshot.undo.summary, /Undoes the change “Coloured frame edges” from 2026-11-20/);
    assert.equal(applyEdits(styled, snapshot.undo.edits.filter((edit) => edit.path === 'src/styles/global.css')), css);
    // The worker's files come back as the candidate; its message says what it undoes.
    const task = tasks.at(-1);
    const result = await buildResult(task);
    result.files = { 'src/styles/global.css': css };
    runs.set(task.runId, { status: 'completed', result: { ...result, undo: design, usage: [] } });
    await status();
    const entry = await readEntry(id);
    assert.match(sh('log', '-1', '--format=%B', entry.build.candidate), new RegExp(`Undoes: ${design}`));
    assert.equal(sh('show', `${entry.build.candidate}:src/styles/global.css`), css.trimEnd());
  });
});

test('undo refusal: a later change to the same lines', async () => {
  await withSourceHistory(async ({ design, css }) => {
    sourceCommit({ 'src/styles/global.css': `${showAt('HEAD', 'src/styles/global.css').replace('.frame { border-top: 3px solid var(--accent); }', '.frame { border-top: 4px solid gold; }')}` }, 'Thicker frames');
    const options = suggestions().options.map((option) => (option.key === 'B' ? { ...option, undo: { commit: design, date: '2026-11-20', subject: 'Coloured frame edges' } } : option));
    const id = await chosenEntry({ proposals: { by: 'Claude (AI)', recommended: 'B', options, chosen: 'B' } });
    const refused = await (await build([id])).json();
    assert.match(refused.results[0].error, /Later changes touch the same lines/);
    assert.equal(tasks.length, 0);
    assert.equal((await readEntry(id)).status, 'New');
    assert.ok(css);
  });
});

test('an option that cannot be built: no retry, choose another option or leave it to the developer', async () => {
  const id = await chosenEntry();
  await build([id]);
  await status();
  runs.set(tasks[0].runId, { status: 'failed', error: 'build_unavailable', result: { explanation: 'Restoring the old design needs its earlier code.' } });
  const failed = (await status()).jobs[id].build;
  assert.equal(failed.state, 'failed');
  assert.equal(failed.code, 'build_unavailable');
  assert.match(failed.error, /^This option cannot be built automatically\. Restoring the old design/);
  // Choose again: allowed now (In progress), and the new option builds as a new job.
  const choose = (option) => call(`/__feedback/api/entries/${id}/choose`, { method: 'POST', body: { option } });
  assert.equal((await choose(null)).status, 409);
  assert.equal((await choose('C')).status, 200);
  assert.equal((await readEntry(id)).proposals.chosen, 'C');
  const again = await (await build([id])).json();
  assert.equal(again.results[0].created, true);
  await status();
  assert.equal(tasks.length, 2);
  assert.equal(JSON.parse(tasks[1].body.source).option.key, 'C');
  // C cannot be built either: leave it to the developer; then the choice is closed.
  runs.set(tasks[1].runId, { status: 'failed', error: 'build_unavailable', result: { explanation: 'Needs a new server.' } });
  await status();
  const handoff = (ids, options) => call('/__feedback/api/automation/handoff', { method: 'POST', body: { ids }, ...options });
  assert.equal((await handoff([id], { origin: 'https://evil.example' })).status, 403);
  const left = await (await handoff([id])).json();
  assert.equal(left.results[0].handoff.option, 'C');
  assert.match(left.results[0].handoff.reason, /Needs a new server/);
  const entry = await readEntry(id);
  assert.equal(entry.status, 'In progress');
  assert.equal(entry.build.handoff.option, 'C');
  assert.equal((await choose('A')).status, 409);
  assert.match((await (await build([id])).json()).results[0].error, /Left to the developer/);
  assert.equal((await (await handoff([id])).json()).results[0].handoff.at, entry.build.handoff.at); // repeating changes nothing
  // An ordinary failure (not "cannot be built") cannot be handed over or re-chosen.
  const other = await chosenEntry();
  await build([other]);
  await status();
  runs.set(tasks.at(-1).runId, { status: 'failed', error: 'build_failed' });
  await status();
  assert.match((await (await handoff([other])).json()).results[0].error, /Only an option that cannot be built/);
});
