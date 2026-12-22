// Batch 1 tests for Handoff G: G1 (narration reset, repeated promises,
// concise steering, one intervention per episode) and G6 (cross-restart
// unique intervention ids, every intervention accounted, cycle continuation
// is a recurrence, stats denominator includes unobserved interventions).
// Failing-first: written against HEAD before the implementation.
// Synthetic data and temporary journals only. Run: node test/g1-g6.mjs
import { readFile, writeFile, rm, mkdtemp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const built = join(here, '.g1g6-guard.mjs');

const STUBS = [
  ["from '@deepseek-ai/dsh-llm'", "from './stub.mjs'"],
  ["from '@deepseek-ai/dsh-home-paths'", "from './stub-paths.mjs'"],
];
const source = await readFile(join(root, 'lib', 'index.js'), 'utf8');
let builtSource = source;
for (const [bare, stub] of STUBS) {
  if (!builtSource.includes(bare)) {
    console.error(`g1-g6: expected the plugin to import ${bare}`);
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
  const stream = (sessionId, produce) => {
    for (const entry of listeners['llm/stream'] ?? []) {
      const out = entry.fn({ sessionId }, produce);
      if (out && typeof out[Symbol.asyncIterator] === 'function') return out;
    }
    return undefined;
  };
  return { ctx, emit, warns, stream };
}
async function readLog() {
  try {
    const text = await readFile(EVENT_LOG, 'utf8');
    return text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}
async function resetLog() { try { await rm(EVENT_LOG, { force: true }); } catch { /* absent */ } }

async function driveStream(stream, id, body) {
  async function* chunks() {
    // 512-char chunks: the guard checks on the first delta and then every
    // 512 chars of growth, so a small chunk size would defer the check past
    // a short announcement body entirely.
    for (let i = 0; i < body.length; i += 512) yield { type: 'reasoning-delta', text: body.slice(i, i + 512) };
  }
  const out = stream(id, () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
  if (out) for await (const _ of out) { /* drain */ }
  await sleep(40);
}

const announceBody = (n, described = 'read(file_path="/workspace/project/notes.md")') =>
  Array.from({ length: n }, (_, i) => `Making the call. ${described}`).join('\n');

// ---------------------------------------------------------------- G1.1
// The narrated flag resets after a successful tool invocation, so a second
// announcement episode is corrected again.
{
  const agent = makeAgent('g1-reset');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit, stream } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, narration: { enabled: true, minCount: 5 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });
  await driveStream(stream, agent.id, announceBody(6));
  ok('G1 reset: first announcement episode steers', agent.steered.length === 1, `steered=${agent.steered.length}`);
  emit(agent, { name: 'bash', arguments: { command: 'ls -la' } }, { text: 'different' });
  await driveStream(stream, agent.id, announceBody(6));
  ok('G1 reset: narration steers again after a successful tool invocation', agent.steered.length === 2, `steered=${agent.steered.length}`);
}

// ---------------------------------------------------------------- G1.2
// Repeated promises of the same operation across separate streams, each
// below the per-stream threshold, accumulate into one correction.
{
  const agent = makeAgent('g1-promises');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit, stream } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, narration: { enabled: true, minCount: 5 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });
  await driveStream(stream, agent.id, announceBody(3));
  await driveStream(stream, agent.id, announceBody(3));
  ok('G1 promises: same operation promised across streams is steered', agent.steered.length === 1, `steered=${agent.steered.length}`);
  ok('G1 promises: the steer names the promised call', /notes\.md/.test(textOf(agent.steered[0] ?? {})), textOf(agent.steered[0] ?? {}).slice(0, 200));
}

// ---------------------------------------------------------------- G1.3
// The narration steer is concise and actionable.
{
  const agent = makeAgent('g1-concise');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit, stream } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, narration: { enabled: true, minCount: 5 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });
  await driveStream(stream, agent.id, announceBody(6));
  const msg = textOf(agent.steered[0] ?? {});
  ok('G1 concise: steer gives one concrete next action', /Execute the pending tool call now\. Do not describe it again\./.test(msg), msg.slice(0, 300));
  ok('G1 concise: steer keeps the "announcing is not calling" point', /Announcing is not calling/.test(msg), msg.slice(0, 200));
}

// ---------------------------------------------------------------- G1.4
// Overlapping detectors (tool-cycling + number-varying pattern on the same
// calls) produce exactly one steer for the episode.
{
  const agent = makeAgent('g1-overlap');
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { ctx, emit, warns } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  // Tool-cycling fires at call 8 (four name cycles); the number-varying
  // pattern reaches its default threshold (12) at call 23. Same episode,
  // unchanged results — the pattern steer must not duplicate the cycle steer.
  // (G5 separately advises once about the eight identical 'ok' results;
  // that is a different concern, not a duplicate detector steer.)
  for (let i = 0; i < 24; i++) {
    emit(agent, { name: i % 2 ? 'write' : 'read', arguments: { file: `f${i}.rs` } }, { text: 'ok' });
  }
  await sleep(60);
  ok('G1 dedup: overlapping cycle and pattern detectors steer once',
    warns.filter((w) => w.includes('tool-cycling') || w.includes('number-varying')).length === 1
    && agent.steered.length === 2
    && warns.some((w) => w.includes('redundant acknowledgements')),
    `steered=${agent.steered.length} warns=${warns.join(' | ').slice(0, 200)}`);
  ok('G1 dedup: no restart for a weak pattern episode', agent.cancelled.length === 0, `cancelled=${agent.cancelled.length}`);
}

// ---------------------------------------------------------------- G1.5
// Continuing the same cycle after a steer does not re-steer.
{
  const agent = makeAgent('g1-episode');
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  const cycle = [
    { name: 'read', arguments: { file: 'a.rs' } },
    { name: 'write', arguments: { file: 'a.rs' } },
    { name: 'read', arguments: { file: 'b.rs' } },
    { name: 'write', arguments: { file: 'b.rs' } },
  ];
  for (let round = 0; round < 6; round++) for (const c of cycle) emit(agent, c, { text: 'ok' });
  await sleep(60);
  ok('G1 episode: one steer while the same cycle continues', agent.steered.length === 1, `steered=${agent.steered.length}`);
}

// ---------------------------------------------------------------- G6.1
// Intervention ids stay unique across process restarts. Each probe runs in
// its own process (a fresh module, a fresh counter, a fresh journal), so a
// per-process counter restarting at 1 would collide — the id must be seeded
// from something that survives the restart.
{
  const probe = async (tag) => {
    const log = join(tmpdir(), `g6-iv-${tag}-${process.pid}.jsonl`);
    try { await rm(log, { force: true }); } catch { /* absent */ }
    const out = await new Promise((resolve) => {
      const child = spawn(process.execPath, [join(here, '_iv_probe.mjs')], {
        cwd: here, env: { ...process.env, SEQUENCE_GUARD_EVENT_LOG: log }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.on('close', () => resolve(stdout.trim()));
    });
    return out;
  };
  const first = await probe('a');
  const second = await probe('b');
  ok('G6 iv: ids are opaque strings', typeof first === 'string' && typeof second === 'string', `${first} / ${second}`);
  ok('G6 iv: ids are unique across process restarts', first !== '' && first !== second, `${first} vs ${second}`);
}

// ---------------------------------------------------------------- G6.2
// A self-report intervention is accounted: the next different call closes it.
{
  await resetLog();
  const agent = makeAgent('g6-selfreport');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit, stream } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, selfReport: { enabled: true }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });
  async function* chunks() {
    yield { type: 'text-delta', text: "I'm stuck in a loop. " };
    yield { type: 'finish', reason: { kind: 'completed' } };
  }
  const out = stream(agent.id, () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
  if (out) for await (const _ of out) { /* drain */ }
  await sleep(40);
  const row = (await readLog()).find((e) => e.kind === 'self-report');
  ok('G6 self-report: intervention is journaled with an id', typeof row?.iv === 'string', JSON.stringify(row));
  emit(agent, { name: 'read', arguments: { file: 'notes.md' } }, { text: 'contents' });
  await sleep(40);
  const outcome = (await readLog()).find((e) => e.kind === 'outcome' && e.oid === row?.iv);
  ok('G6 self-report: next different call closes the outcome', outcome?.terminal === 'observed-change', JSON.stringify(outcome));
}

// ---------------------------------------------------------------- G6.3
// Cycle continuation is a recurrence, not observed progress.
{
  await resetLog();
  const agent = makeAgent('g6-cycle');
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  const cycle = [
    { name: 'read', arguments: { file: 'a.rs' } },
    { name: 'write', arguments: { file: 'a.rs' } },
    { name: 'read', arguments: { file: 'b.rs' } },
    { name: 'write', arguments: { file: 'b.rs' } },
  ];
  for (let round = 0; round < 5; round++) for (const c of cycle) emit(agent, c, { text: 'ok' });
  await sleep(60);
  const row = (await readLog()).find((e) => e.kind === 'cycle-repeat' || e.kind === 'tool-cycling');
  ok('G6 cycle: a cycle intervention is journaled', typeof row?.iv === 'string', JSON.stringify(row));
  emit(agent, cycle[0], { text: 'ok' });
  await sleep(40);
  const outcome = (await readLog()).find((e) => e.kind === 'outcome' && e.oid === row?.iv);
  ok('G6 cycle: continuing the cycle is a recurrence', outcome?.terminal === 'recurrence' && outcome?.resolved === false, JSON.stringify(outcome));
}

// ---------------------------------------------------------------- G6.4
// An announced-call intervention is accounted on the next tool result.
{
  await resetLog();
  const agent = makeAgent('g6-announced');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit, stream } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, narration: { enabled: true, minCount: 5 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });
  await driveStream(stream, agent.id, announceBody(6));
  const row = (await readLog()).find((e) => e.kind === 'announced-call');
  ok('G6 announced: intervention is journaled with an id', typeof row?.iv === 'string', JSON.stringify(row));
  emit(agent, { name: 'read', arguments: { file: 'notes.md' } }, { text: 'contents' });
  await sleep(40);
  const outcome = (await readLog()).find((e) => e.kind === 'outcome' && e.oid === row?.iv);
  ok('G6 announced: next tool result closes the outcome', outcome?.terminal === 'observed-change', JSON.stringify(outcome));
}

// ---------------------------------------------------------------- G6.5
// stats.mjs: the outcome-rate denominator includes unobserved interventions,
// so a single resolved outcome among two interventions is not "100%".
{
  const dir = await mkdtemp(join(tmpdir(), 'g6-stats-'));
  const journal = join(dir, 'events.jsonl');
  await writeFile(journal, [
    JSON.stringify({ at: '2026-12-21T00:00:01.000Z', kind: 'exact-repeat', action: 'steer-first', run: 4, tool: 'bash', iv: 101, session: 's1' }),
    JSON.stringify({ at: '2026-12-21T00:00:02.000Z', kind: 'outcome', oid: 101, detected: 'exact-repeat', action: 'steer-first', resolved: true, terminal: 'observed-change', byCall: 'read', via: 'different-call' }),
    JSON.stringify({ at: '2026-12-21T00:00:03.000Z', kind: 'exact-repeat', action: 'steer-first', run: 4, tool: 'bash', iv: 102, session: 's1' }),
    '',
  ].join('\n'));
  const report = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['tools/stats.mjs', '--journal', journal, '--json'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => resolve(out));
  });
  let parsed;
  try { parsed = JSON.parse(report); } catch { parsed = undefined; }
  ok('G6 stats: denominator counts all modern interventions', parsed?.outcomeRate?.denominator === 2, report.slice(0, 300));
  ok('G6 stats: resolved and unknown are separated', parsed?.outcomeRate?.resolved === 1 && parsed?.unknown === 1, report.slice(0, 300));
}

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
await rm(built, { force: true });
process.exit(failed ? 1 : 0);
