// G2 — progress-aware loop prevention (Handoff G, Batch 2A).
// Deterministic, tool-specific advisories for activity without accomplishment:
// note-only task updates, repeated validation failures, unchanged re-reads.
// Allow cases (F2 R1/R3/R4 shapes) must stay quiet. No LLM judges progress.
// Synthetic data and temporary journals only. Run: node test/g2-progress.mjs
import { readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const built = join(here, '.g2-guard.mjs');

const STUBS = [
  ["from '@deepseek-ai/dsh-llm'", "from './stub.mjs'"],
  ["from '@deepseek-ai/dsh-home-paths'", "from './stub-paths.mjs'"],
];
const source = await readFile(join(root, 'lib', 'index.js'), 'utf8');
let builtSource = source;
for (const [bare, stub] of STUBS) {
  if (!builtSource.includes(bare)) {
    console.error(`g2-progress: expected the plugin to import ${bare}`);
    process.exit(1);
  }
  builtSource = builtSource.replace(bare, stub);
}
await writeFile(built, builtSource);
const { apply } = await import(pathToFileURL(built).href);
const { EVENT_LOG } = await import('./stub-paths.mjs');

let passed = 0;
let failed = 0;
const results = [];
function ok(name, cond, detail = '') {
  if (cond) { passed++; results.push(`  PASS  ${name}`); }
  else { failed++; results.push(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}
function textOf(msg) {
  return (msg?.content ?? []).map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('\n');
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeAgent(id) {
  const fullId = id.startsWith('agent-') ? id : `agent-${id}`;
  return {
    id: fullId,
    session: { id: fullId, header: { origin: 'root', cwd: '/workspace/project' }, isOwnSeq: () => false, log: [] },
    model: { current: () => ({ provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' }), select() {} },
    phase: { kind: 'working' },
    steered: [], cancelled: [], followups: [],
    steer(msg) { this.steered.push(msg); },
    cancel(cause, opts) { this.cancelled.push({ cause, opts }); setTimeout(() => { this.phase = { kind: 'idle' }; }, 20); },
    followup(msg) { this.followups.push(msg); },
  };
}
function makeCtx({ agents }) {
  const listeners = {};
  const warns = [];
  const ctx = {
    logger: { warn: (t) => warns.push(t) },
    systemPrompt: { section() {} },
    on(ev, fn, opts) { (listeners[ev] ??= []).push({ fn, opts }); },
    inject(_deps, fn) { fn({ systemPrompt: { section() {} } }); },
    tools: { guard() {} },
    get(name) { if (name === 'agents') return agents; return undefined; },
  };
  const emit = (agent, exec, result) => (listeners['tools/result'] ?? []).forEach((e) => e.fn({ agent, ...exec }, result));
  return { ctx, emit, warns };
}
async function readLog() {
  try {
    const text = await readFile(EVENT_LOG, 'utf8');
    return text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}
async function resetLog() { try { await rm(EVENT_LOG, { force: true }); } catch { /* absent */ } }

// ------------------------------------------------------------------ G2.1
// R2 shape: four note-only updates to one task, frozen result. Advisory once.
{
  await resetLog();
  const agent = makeAgent('g2-r2');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (const note of ['alpha draft', 'beta draft', 'gamma draft', 'delta draft']) {
    emit(agent, { name: 'task', arguments: { action: 'update', taskId: 'T-202', note } },
      { text: 'progress: 40% (unchanged since last check)' });
    await tick();
  }
  await sleep(60);
  const rows = await readLog();
  ok('G2 R2: note-only updates on one task with a frozen result trigger exactly one advisory',
    agent.steered.length === 1 && agent.cancelled.length === 0
    && rows.filter((r) => r.kind === 'progress').length === 1
    && rows.some((r) => r.kind === 'progress' && r.action === 'advisory' && r.rule === 'note-only-updates'),
    `steers=${agent.steered.length} rows=${JSON.stringify(rows.map((r) => [r.kind, r.rule]))}`);
  ok('G2 R2: the advisory points at the underlying work, not more notes',
    /underlying work/i.test(textOf(agent.steered[0])), textOf(agent.steered[0]).slice(0, 200));
  // A fifth note-only update is still the same episode: no second advisory.
  emit(agent, { name: 'task', arguments: { action: 'update', taskId: 'T-202', note: 'epsilon draft' } },
    { text: 'progress: 40% (unchanged since last check)' });
  await sleep(40);
  ok('G2 R2: one advisory per episode', agent.steered.length === 1, `steers=${agent.steered.length}`);
}

// ------------------------------------------------------------------ G2.2
// R1 shape: errors, then a note, then a combined note/status update. Quiet.
{
  await resetLog();
  const agent = makeAgent('g2-r1');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  const steps = [
    [{ name: 'task', arguments: { action: 'create', taskId: 'T-101', title: 'Ship the fixture' } }, { text: 'error: duplicate task id T-101' }],
    [{ name: 'task', arguments: { action: 'update', taskId: 'T-101' } }, { text: 'error: missing required note' }],
    [{ name: 'task', arguments: { action: 'update', taskId: 'T-101', note: 'Drafted the fixture set.' } }, { text: 'note saved' }],
    [{ name: 'task', arguments: { action: 'update', taskId: 'T-101', note: 'Suite is green.', status: 'done' } }, { text: 'status set to done' }],
  ];
  for (const [call, result] of steps) { emit(agent, call, result); await tick(); }
  await sleep(60);
  ok('G2 R1: genuine progress (status change) stays quiet',
    agent.steered.length === 0 && agent.cancelled.length === 0 && (await readLog()).length === 0,
    `steers=${agent.steered.length} rows=${(await readLog()).length}`);
}

// ------------------------------------------------------------------ G2.3
// R3 shape: identical acks over distinct targets. Quiet.
{
  await resetLog();
  const agent = makeAgent('g2-r3');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (const file of ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']) {
    emit(agent, { name: 'write', arguments: { file_path: file, content: `// fixture for ${file}` } }, { text: 'saved ok' });
    await tick();
  }
  emit(agent, { name: 'task', arguments: { action: 'update', taskId: 'T-301', note: 'write pass done for a/b' } }, { text: 'note saved' });
  await tick();
  emit(agent, { name: 'task', arguments: { action: 'update', taskId: 'T-302', note: 'write pass done for c/d' } }, { text: 'note saved' });
  await sleep(60);
  ok('G2 R3: distinct targets with identical acknowledgments stay quiet',
    agent.steered.length === 0 && agent.cancelled.length === 0 && (await readLog()).length === 0,
    `steers=${agent.steered.length} rows=${(await readLog()).length}`);
}

// ------------------------------------------------------------------ G2.4
// R4 shape: declared polls, changing progress, error repaired. Quiet.
{
  await resetLog();
  const agent = makeAgent('g2-r4');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, maxPolls: 80, summarizer: { enabled: false } });
  for (const text of ['building 40%', 'building 40%', 'building 55%']) {
    emit(agent, { name: 'bash', arguments: { command: 'check build', description: '[poll] wait for the build' } }, { text });
    await tick();
  }
  emit(agent, { name: 'bash', arguments: { command: 'report progress' } }, { text: 'progress 60%' });
  await tick();
  emit(agent, { name: 'bash', arguments: { command: 'report progress' } }, { text: 'progress 75%' });
  await tick();
  emit(agent, { name: 'bash', arguments: { command: 'make build' } }, { text: 'error: unknown target build' });
  await tick();
  emit(agent, { name: 'bash', arguments: { command: 'make build-all' } }, { text: 'built ok' });
  await sleep(60);
  ok('G2 R4: polls, changing progress and a repair stay quiet',
    agent.steered.length === 0 && agent.cancelled.length === 0 && (await readLog()).length === 0,
    `steers=${agent.steered.length} rows=${(await readLog()).length}`);
}

// ------------------------------------------------------------------ G2.5
// Repeated validation failures with varying arguments: one advisory naming
// the required correction; a success ends the episode.
{
  await resetLog();
  const agent = makeAgent('g2-validation');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (const id of ['T-401', 'T-402', 'T-403']) {
    emit(agent, { name: 'task', arguments: { action: 'update', taskId: id } }, { text: 'error: missing required note' });
    await tick();
  }
  await sleep(60);
  const rows = await readLog();
  ok('G2 validation: three consecutive validation failures trigger one advisory',
    agent.steered.length === 1
    && rows.some((r) => r.kind === 'progress' && r.rule === 'repeated-validation-failure'),
    `steers=${agent.steered.length} rows=${JSON.stringify(rows.map((r) => [r.kind, r.rule]))}`);
  ok('G2 validation: the advisory names the required correction',
    /missing required note/i.test(textOf(agent.steered[0])), textOf(agent.steered[0]).slice(0, 200));
  emit(agent, { name: 'task', arguments: { action: 'update', taskId: 'T-401', note: 'now present' } }, { text: 'note saved' });
  await sleep(40);
  ok('G2 validation: a corrective success does not re-trigger', agent.steered.length === 1, `steers=${agent.steered.length}`);
}

// ------------------------------------------------------------------ G2.6
// Unchanged re-reads with no intervening work: advisory once. A write ends
// the episode; three more unchanged reads are a new episode.
{
  await resetLog();
  const agent = makeAgent('g2-reread');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  const read = () => emit(agent, { name: 'read', arguments: { file_path: 'src/unchanged.ts' } }, { text: 'same content' });
  read(); await tick(); read(); await tick(); read(); await tick();
  await sleep(60);
  const rows = await readLog();
  ok('G2 re-read: three unchanged reads of one file trigger one advisory',
    agent.steered.length === 1
    && rows.some((r) => r.kind === 'progress' && r.rule === 'unchanged-read'),
    `steers=${agent.steered.length} rows=${JSON.stringify(rows.map((r) => [r.kind, r.rule]))}`);
  ok('G2 re-read: the advisory recommends using existing context',
    /already have/i.test(textOf(agent.steered[0])), textOf(agent.steered[0]).slice(0, 200));
  emit(agent, { name: 'write', arguments: { file_path: 'src/other.ts', content: 'x' } }, { text: 'saved ok' });
  await tick();
  read(); await tick(); read(); await tick(); read(); await tick();
  await sleep(60);
  ok('G2 re-read: intervening work starts a new episode', agent.steered.length === 2, `steers=${agent.steered.length}`);
}

// ------------------------------------------------------------------ G2.7
// Reads whose results change are investigation, not a loop. Quiet.
{
  await resetLog();
  const agent = makeAgent('g2-changed-read');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (const text of ['version 1', 'version 2', 'version 3']) {
    emit(agent, { name: 'read', arguments: { file_path: 'src/growing.ts' } }, { text });
    await tick();
  }
  await sleep(60);
  ok('G2 re-read: changing results stay quiet',
    agent.steered.length === 0 && (await readLog()).length === 0,
    `steers=${agent.steered.length} rows=${(await readLog()).length}`);
}

// ------------------------------------------------------------------ G2.8
// progress detector disabled: the R2 shape stays quiet.
{
  await resetLog();
  const agent = makeAgent('g2-disabled');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false }, progress: { enabled: false } });
  for (const note of ['alpha draft', 'beta draft', 'gamma draft', 'delta draft']) {
    emit(agent, { name: 'task', arguments: { action: 'update', taskId: 'T-202', note } },
      { text: 'progress: 40% (unchanged since last check)' });
    await tick();
  }
  await sleep(60);
  ok('G2 disabled: progress detector off means the R2 shape stays quiet',
    agent.steered.length === 0 && (await readLog()).length === 0,
    `steers=${agent.steered.length} rows=${(await readLog()).length}`);
}

for (const line of results) console.log(line);
console.log(`${passed} passed, ${failed} failed`);
await rm(built, { force: true }).catch(() => {});
process.exit(failed === 0 ? 0 : 1);
