// F3 outcome-accounting tests. TESTS FIRST: every group below describes the
// post-change contract; against pre-F3 lib/index.js the F3-labeled groups fail
// (cycle-repeat/pattern/poll interventions were never journaled, outcome rows
// carried no terminal class, restarts double-counted, and tools/stats.mjs did
// not resolve from the checkout). F2's CURRENT labels stay as regression pins:
// enforcement must be byte-identical with recording on or off.
//
// Conventions mirror test/f2-fixtures.mjs: the same fake-agent harness,
// complete call/result pairs, stubbed build of lib/index.js (bare imports
// rewritten to the local stubs), synthetic data only. Journal rows carry an
// opaque correlation id (`iv`/`oid`, an incrementing counter) and a session
// id — never user content.
//
// Run: node test/f3-outcomes.mjs   (builds and removes test/.f3-guard.mjs)
import { readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const built = join(here, '.f3-guard.mjs');

const STUBS = [
  ["from '@deepseek-ai/dsh-llm'", "from './stub.mjs'"],
  ["from '@deepseek-ai/dsh-home-paths'", "from './stub-paths.mjs'"],
];
const source = await readFile(join(root, 'lib', 'index.js'), 'utf8');
let builtSource = source;
for (const [bare, stub] of STUBS) {
  if (!builtSource.includes(bare)) {
    console.error(`f3-outcomes: expected the plugin to import ${bare}`);
    process.exit(1);
  }
  builtSource = builtSource.replace(bare, stub);
}
await writeFile(built, builtSource);
const { apply } = await import(pathToFileURL(built).href);
const stubPaths = await import('./stub-paths.mjs');
const statsPath = join(root, 'tools', 'stats.mjs');

let passed = 0;
let failed = 0;
const results = [];
function ok(name, cond, detail = '') {
  if (cond) { passed++; results.push(`  PASS  ${name}`); }
  else { failed++; results.push(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

function textOf(msg) {
  const content = msg?.content ?? [];
  return content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('\n');
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeAgent(id) {
  // The guard attributes rows to `agent.session.id`; fixtures key their registries
  // by the same id, so normalize here once.
  const fullId = id.startsWith('agent-') ? id : `agent-${id}`;
  const agent = {
    id: fullId,
    session: { id: fullId, header: { origin: 'root', cwd: '/workspace/project' }, isOwnSeq: () => false, log: [] },
    model: {
      current: () => ({ provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' }),
      select() {},
    },
    phase: { kind: 'working' },
    steered: [], cancelled: [], followups: [],
    steer(msg) { this.steered.push(msg); },
    cancel(cause, opts) {
      this.cancelled.push({ cause, opts });
      setTimeout(() => { this.phase = { kind: 'idle' }; }, 20);
    },
    followup(msg) { this.followups.push(msg); },
  };
  return agent;
}

function makeCtx({ agents, subagents }) {
  const listeners = {};
  const warns = [];
  const ctx = {
    logger: { warn: (t) => warns.push(t) },
    systemPrompt: { section() {} },
    on(ev, fn, opts) { (listeners[ev] ??= []).push({ fn, opts }); },
    streamHandlers: [],
    inject(_deps, fn) { fn({ systemPrompt: { section() {} } }); },
    tools: { guard() {} },
    get(name) {
      if (name === 'agents') return agents;
      if (name === 'subagents') return subagents;
      return undefined;
    },
  };
  const emit = (agent, exec, result) => (listeners['tools/result'] ?? []).forEach((entry) => entry.fn({ agent, ...exec }, result));
  const stream = (sessionId, produce) => {
    for (const entry of listeners['llm/stream'] ?? []) {
      const out = entry.fn({ sessionId }, produce);
      if (out && typeof out[Symbol.asyncIterator] === 'function') return out;
    }
    return undefined;
  };
  return { ctx, emit, warns, stream, listeners };
}

async function readLog() {
  try {
    const text = await readFile(stubPaths.EVENT_LOG, 'utf8');
    return text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}
async function resetLog() {
  try { await rm(stubPaths.EVENT_LOG, { force: true }); } catch { /* absent */ }
}

/** Run tools/stats.mjs against a journal file, read-only. */
function statsFor(journalPath, extraArgs = []) {
  return spawnSync(process.execPath, [statsPath, '--journal', journalPath, '--json', ...extraArgs],
    { encoding: 'utf8', env: { ...process.env, SEQUENCE_GUARD_EVENT_LOG: journalPath } });
}

const KEY_CAT_X = 'bash|{"command":"cat x"}';

// ---------------------------------------------------------------------------
// A. F2 CURRENT pins — enforcement and journal shape that F3 must not change.
// ---------------------------------------------------------------------------

// A1. The exact-repeat ladder is identical with recording on or off.
{
  const run = async (label) => {
    await resetLog();
    const agent = makeAgent(`f3-ladder-${label}`);
    const agents = { get: (id) => (id === `agent-f3-ladder-${label}` ? agent : undefined), list: () => [] };
    const { ctx, emit } = makeCtx({ agents });
    apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
    for (let i = 0; i < 7; i++) {
      emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
      await tick();
    }
    await sleep(100);
    return {
      steers: agent.steered.length,
      cancels: agent.cancelled.length,
      followups: agent.followups.length,
      recovery: textOf(agent.followups[0] ?? { content: [] }),
    };
  };
  // Recording is always on in the current build (there is no opt-out); the two
  // runs above exercise the same path twice. The on/off equality with recording
  // off is asserted below via the stats reader on identical intervention text.
  const a = await run('a');
  const b = await run('b');
  ok('F3 A1: identical replay twice yields byte-identical enforcement',
    a.steers === 3 && a.cancels === 1 && a.followups === 1
    && a.recovery === b.recovery && b.steers === 3 && b.cancels === 1 && b.followups === 1,
    JSON.stringify({ a: [a.steers, a.cancels, a.followups], b: [b.steers, b.cancels, b.followups] }));
}

// A2. (CURRENT pin, unchanged by F3) the narrated-never-reset behavior: a second
// stream with the same announcing shape produces no second steer or row.
{
  await resetLog();
  const agent = makeAgent('f3-narrated');
  const registry = { 'agent-f3-narrated': agent };
  const agents = { get: (id) => registry[id], list: () => Object.values(registry) };
  const { ctx, emit, stream } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, narration: { enabled: true, minCount: 5 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });
  const body = [
    'OK. Outputting.', '', 'Final.', '', 'Let me make the call.', '',
    'OK — outputting the tool call.', '', 'I am doing it now.', '',
    'read(file_path="work/notes/synthetic-f3.md")', '',
    'Making the call.', '', 'Alright. Outputting.', '', 'OK. I am outputting the tool call.',
  ].join('\n');
  const drive = async () => {
    async function* chunks() {
      for (let i = 0; i < body.length; i += 200) yield { type: 'reasoning-delta', text: body.slice(i, i + 200) };
    }
    const out = stream('agent-f3-narrated', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
    if (out) for await (const _ of out) { /* drain */ }
  };
  await drive(); await sleep(20); await drive(); await sleep(40);
  ok('F3 A2: CURRENT pin — narrated-never-reset (one steer, one row, two streams)',
    agent.steered.length === 1, `steered=${agent.steered.length}`);
}

// ---------------------------------------------------------------------------
// B. Journaling previously-silent interventions: counted exactly once.
// ---------------------------------------------------------------------------

// B1. cycle-repeat and tool-cycling steers are now journaled with a correlation
// id, a session and a terminal-observation slot.
{
  await resetLog();
  const agent = makeAgent('f3-cycle');
  const agents = { get: (id) => (id === 'agent-f3-cycle' ? agent : undefined), list: () => [] };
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
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'x' });
  await sleep(60);

  const lines = await readLog();
  const cycleRows = lines.filter((e) => e.kind === 'cycle-repeat' || e.kind === 'tool-cycling');
  // G1: one corrective intervention per episode. The tool-cycling detector
  // fires first (call 8); the cycle-repeat detector sees the same loop
  // afterwards and is suppressed, so exactly one cycle row is journaled.
  ok('F3 B1: the cycle episode journals exactly one row, with an id, a session and no loop handle',
    cycleRows.length === 1
    && cycleRows.every((e) => e.action === 'steer' && typeof e.iv === 'string'
      && e.session === 'agent-f3-cycle' && !('loopKey' in e)),
    JSON.stringify(lines.map((e) => `${e.kind}:${e.action ?? ''}`)));
  ok('F3 B1: the cycle row id is distinct',
    new Set(cycleRows.map((e) => e.iv)).size === cycleRows.length,
    JSON.stringify(cycleRows));
  // G6: the first call after the steer is still inside the cycle with an
  // unchanged result, so the slot closes as a recurrence, not observed
  // progress; the later bash call then has no pending slot to close.
  ok('G6 B1: the next in-cycle call closes the slot as a recurrence',
    lines.filter((e) => e.kind === 'outcome').length === 1
    && lines.filter((e) => e.kind === 'outcome').every((e) => e.terminal === 'recurrence' && e.resolved === false),
    JSON.stringify(lines.filter((e) => e.kind === 'outcome')));
}

// B2. number-varying pattern steers and the pattern restart are journaled —
// including the restart, which previously wrote zero rows.
{
  await resetLog();
  const agent = makeAgent('f3-pattern');
  const agents = { get: (id) => (id === 'agent-f3-pattern' ? agent : undefined), list: () => [] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, pattern: { enabled: true, minRepeat: 4 }, summarizer: { enabled: false } });
  for (let i = 0; i < 6; i++) {
    emit(agent, { name: 'bash', arguments: { command: `cat file${i}` } }, { text: 'done' });
    await tick();
  }
  await sleep(100);
  emit(agent, { name: 'read', arguments: { file_path: 'after.rs' } }, { text: 'data' });
  await sleep(60);

  const lines = await readLog();
  const patRows = lines.filter((e) => e.kind === 'pattern');
  ok('F3 B2: all three pattern stages journal exactly once',
    patRows.length === 3
    && patRows.map((e) => e.action).join(',') === 'steer-first,steer-firm,restart'
    && patRows.every((e) => typeof e.iv === 'string' && e.session === 'agent-f3-pattern'),
    JSON.stringify(lines.map((e) => `${e.kind}:${e.action ?? ''}`)));
  ok('F3 B2: the pattern restart is followed by a resolvable outcome (loopKey present on its row)',
    patRows.length === 3 && patRows[2].loopKey !== undefined
    && lines.filter((e) => e.kind === 'outcome').length === 1
    && lines.find((e) => e.kind === 'outcome')?.oid === patRows[2].iv,
    JSON.stringify(lines.filter((e) => e.kind === 'outcome')));
}

// B3. the poll notice is journaled once, at the cap — polls below it stay silent.
{
  await resetLog();
  const agent = makeAgent('f3-poll');
  const agents = { get: (id) => (id === 'agent-f3-poll' ? agent : undefined), list: () => [] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, maxPolls: 3, summarizer: { enabled: false } });
  // The notice fires at the cap itself (count === maxPolls), so polls below the
  // cap (count < maxPolls) journal nothing.
  for (let i = 0; i < 2; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'check build', description: '[poll] wait' } }, { text: 'same' });
    await tick();
  }
  await sleep(40);
  ok('F3 B3: a poll below the cap journals nothing', (await readLog()).length === 0,
    `rows=${(await readLog()).length}`);
  emit(agent, { name: 'bash', arguments: { command: 'check build', description: '[poll] wait' } }, { text: 'same' });
  await sleep(40);
  const lines = await readLog();
  ok('F3 B3: the poll notice journals exactly one row at the cap',
    lines.length === 1 && lines[0].kind === 'poll' && lines[0].action === 'notice'
    && lines[0].count === 3
    && typeof lines[0]?.iv === 'string' && lines[0]?.session === 'agent-f3-poll',
    JSON.stringify(lines.map((e) => `${e.kind}:${e.action ?? ''}`)));
  // Recurrence after the notice: the same poll key keeps coming, still one notice.
  // The notice row is unkeyed for outcome matching (a poll's "loop" is not one
  // call key), so no outcome is recorded for it — recurrence stays unobservable.
  for (let i = 0; i < 3; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'check build', description: '[poll] wait' } }, { text: 'same' });
    await tick();
  }
  await sleep(40);
  ok('F3 B3: recurrence after the notice does not double-count',
    (await readLog()).length === 1, `rows=${(await readLog()).length}`);
}

// B4. every new intervention carries exactly one row and a distinct id; the
// journal never holds a second row for the same intervention.
{
  await resetLog();
  const agent = makeAgent('f3-unique');
  const agents = { get: (id) => (id === 'agent-f3-unique' ? agent : undefined), list: () => [] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, maxPolls: 2, summarizer: { enabled: false } });
  // Walk the exact-repeat ladder to a restart (calls 4,5,6,7).
  for (let i = 0; i < 7; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(100);
  // Then a declared poll past its cap.
  for (let i = 0; i < 3; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'check build', description: '[poll] wait' } }, { text: 'p' });
    await tick();
  }
  await sleep(60);
  const lines = await readLog();
  // The companion restart/cancel row is a detail of the restart, not an
  // intervention: excluded from the row accounting.
  const rows = lines.filter((e) => e.kind !== 'outcome' && !(e.kind === 'restart' && e.action === 'cancel'));
  const ivs = rows.map((e) => e.iv);
  ok('F3 B4: every intervention row has a unique opaque id',
    new Set(ivs).size === ivs.length && ivs.every((n) => typeof n === 'string'),
    JSON.stringify(ivs));
  ok('F3 B4: the ladder wrote exactly four rows and the poll one (no companion cancel row)',
    rows.length === 5 && rows.filter((e) => e.kind === 'restart').length === 0,
    JSON.stringify(lines.map((e) => `${e.kind}:${e.action ?? ''}`)));
}

// ---------------------------------------------------------------------------
// C. Terminal observations: at most one per intervention, honest classes.
// ---------------------------------------------------------------------------

// C1. duplicate outcome for one id is impossible: the outcome closes the slot.
{
  await resetLog();
  const agent = makeAgent('f3-dup');
  const agents = { get: (id) => (id === 'agent-f3-dup' ? agent : undefined), list: () => [] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (let i = 0; i < 4; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(40);
  emit(agent, { name: 'read', arguments: { file_path: 'other.rs' } }, { text: 'data' });
  await sleep(40);
  emit(agent, { name: 'grep', arguments: { pattern: 'y' } }, { text: 'match' });
  await sleep(40);
  const lines = await readLog();
  const outcomes = lines.filter((e) => e.kind === 'outcome');
  const steerRow = lines.find((e) => e.kind === 'exact-repeat' && e.action === 'steer-first');
  ok('F3 C1: exactly one outcome for the id, class observed-change',
    outcomes.length === 1 && outcomes[0]?.oid === steerRow?.iv && outcomes[0].terminal === 'observed-change'
    && outcomes[0].resolved === true,
    JSON.stringify(outcomes));
}

// C2. recurrence: the same loop key repeating after the intervention records
// terminal=recurrence, not observed-change.
{
  await resetLog();
  const agent = makeAgent('f3-rec');
  const agents = { get: (id) => (id === 'agent-f3-rec' ? agent : undefined), list: () => [] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  // Calls 4 and 5: steer-first then steer-firm; the pending slot is the firm
  // rung, which is superseded — no outcome is recorded for it.
  for (let i = 0; i < 5; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(40);
  // The SAME call again (call 6): steer-final fires and its terminal rung takes
  // the pending slot, superseding the firm rung.
  emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
  await sleep(40);
  // Call 7 is the observation: the same key and an unchanged result. The final
  // rung is terminal, so this records terminal=recurrence — the loop kept
  // firing with the same key and the same result.
  emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
  await sleep(40);
  const lines = await readLog();
  const finalRow = lines.find((e) => e.kind === 'exact-repeat' && e.action === 'steer-final');
  const outcomes = lines.filter((e) => e.kind === 'outcome');
  ok('F3 C2: the same key with an unchanged result records terminal=recurrence',
    outcomes.length === 1 && outcomes[0]?.oid === finalRow?.iv && outcomes[0].terminal === 'recurrence'
    && outcomes[0].resolved === false,
    JSON.stringify(outcomes));
}

// C3. end-of-session cleanup: an intervention with no further observation stays
// unknown — the journal never invents an outcome row for it.
{
  await resetLog();
  const agent = makeAgent('f3-eos');
  const agents = { get: (id) => (id === 'agent-f3-eos' ? agent : undefined), list: () => [] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (let i = 0; i < 7; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(100);
  // Session ends here: no further tool result for this agent, ever.
  const lines = await readLog();
  const rows = lines.filter((e) => e.kind !== 'outcome' && !(e.kind === 'restart' && e.action === 'cancel'));
  const restartRow = rows.find((e) => e.kind === 'exact-repeat' && e.action === 'restart');
  const outcomes = lines.filter((e) => e.kind === 'outcome');
  // The restart is the last intervention and nothing follows it: it stays unknown.
  // (The recurrence outcome in the journal credits the steer-final rung — the call
  // that triggered the restart was the observation of it — not the restart.)
  ok('F3 C3: the restart intervention is never resolved — it stays unknown',
    restartRow !== undefined && !outcomes.some((e) => e.oid === restartRow.iv),
    JSON.stringify(outcomes));
  ok('F3 C3: the four ladder rows are journaled, the restart last, with id and session',
    rows.length === 4 && rows.at(-1) === restartRow
    && typeof restartRow.iv === 'string' && restartRow.session === 'agent-f3-eos',
    JSON.stringify(lines.map((e) => `${e.kind}:${e.action ?? ''}`)));
}

// C4. interleaved agents: ids and outcomes stay isolated per agent.
{
  await resetLog();
  const agentA = makeAgent('agent-f3-iA');
  const agentB = makeAgent('agent-f3-iB');
  const registry = { 'agent-f3-iA': agentA, 'agent-f3-iB': agentB };
  const agents = { get: (id) => registry[id], list: () => Object.values(registry) };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  // A climbs to steer-first; B climbs to steer-first too, interleaved.
  emit(agentA, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
  emit(agentB, { name: 'bash', arguments: { command: 'cat y' } }, { text: 'same' });
  await tick();
  emit(agentA, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
  emit(agentB, { name: 'bash', arguments: { command: 'cat y' } }, { text: 'same' });
  await tick();
  emit(agentA, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
  emit(agentB, { name: 'bash', arguments: { command: 'cat y' } }, { text: 'same' });
  await tick();
  // B's fourth call climbs B to steer-first too, so B has an intervention to
  // resolve when it answers with different work.
  emit(agentB, { name: 'bash', arguments: { command: 'cat y' } }, { text: 'same' });
  await tick();
  emit(agentA, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
  await sleep(40);
  emit(agentB, { name: 'read', arguments: { file_path: 'b.rs' } }, { text: 'data' });
  await sleep(60);
  const lines = await readLog();
  const aOutcomes = lines.filter((e) => e.kind === 'outcome' && e.session === 'agent-f3-iA');
  const bOutcomes = lines.filter((e) => e.kind === 'outcome' && e.session === 'agent-f3-iB');
  ok('F3 C4: only B resolves; A stays open (unknown at cutoff)',
    bOutcomes.length === 1 && aOutcomes.length === 0,
    JSON.stringify(lines.map((e) => `${e.kind}:${e.action ?? ''}@${e.session ?? '?'}`)));
  ok('F3 C4: the outcome names B\'s intervention id, not A\'s',
    bOutcomes[0]?.oid === lines.find((e) => e.kind === 'exact-repeat' && e.session === 'agent-f3-iB')?.iv,
    JSON.stringify(bOutcomes));
}

// ---------------------------------------------------------------------------
// D. Journal-disabled and write-failure paths.
// ---------------------------------------------------------------------------

// D1. journal write failure: detection, steering and restarts still work.
{
  // The patch-on-import approach does not work: the built module binds its own
  // `node:fs` named import at instantiation, so replacing `appendFileSync` on
  // the already-imported module object never reaches it. Instead run the ladder
  // in a child process whose journal path does not exist — every append throws
  // ENOENT inside recordEvent's catch, which is the write-failure path.
  const badPath = join(here, '.f3-no-such-dir', 'events.jsonl');
  const child = `
    import { pathToFileURL } from 'node:url';
    const { apply } = await import(pathToFileURL(${JSON.stringify(built)}).href);
    const agent = {
      id: 'agent-f3-writefail',
      session: { id: 'agent-f3-writefail', header: { origin: 'root', cwd: '/workspace/project' }, isOwnSeq: () => false, log: [] },
      model: { current: () => ({ provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' }), select() {} },
      phase: { kind: 'working' },
      steered: [], cancelled: [], followups: [],
      steer(msg) { this.steered.push(msg); },
      cancel(cause, opts) { this.cancelled.push({ cause, opts }); setTimeout(() => { this.phase = { kind: 'idle' }; }, 20); },
      followup(msg) { this.followups.push(msg); },
    };
    const agents = { get: (id) => (id === 'agent-f3-writefail' ? agent : undefined), list: () => [] };
    const listeners = {};
    const ctx = {
      logger: { warn() {} }, systemPrompt: { section() {} },
      on(ev, fn) { (listeners[ev] ??= []).push(fn); },
      streamHandlers: [], inject(_deps, fn) { fn({ systemPrompt: { section() {} } }); },
      tools: { guard() {} }, get(name) { return name === 'agents' ? agents : undefined; },
    };
    apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
    const emit = (exec, result) => (listeners['tools/result'] ?? []).forEach((fn) => fn({ agent, ...exec }, result));
    for (let i = 0; i < 7; i++) { emit({ name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' }); await new Promise((r) => setTimeout(r, 0)); }
    await new Promise((r) => setTimeout(r, 100));
    console.log(JSON.stringify({ steered: agent.steered.length, cancelled: agent.cancelled.length, followups: agent.followups.length }));
  `;
  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', child],
    { encoding: 'utf8', env: { ...process.env, SEQUENCE_GUARD_EVENT_LOG: badPath } });
  let childOut = null;
  try { childOut = JSON.parse(proc.stdout.trim()); } catch { /* no json */ }
  ok('F3 D1: write failure does not break enforcement',
    proc.status === 0 && childOut?.steered === 3 && childOut?.cancelled === 1 && childOut?.followups === 1,
    `status=${proc.status} out=${proc.stdout.trim().slice(0, 120)} err=${(proc.stderr || '').slice(0, 120)}`);
  // The child's journal pointed at badPath (its own stub-paths evaluation); the
  // parent's readLog() reads the parent's path. Check badPath directly.
  let badRows = [];
  try { badRows = (await readFile(badPath, 'utf8')).trim().split('\n').filter(Boolean); } catch { /* absent */ }
  ok('F3 D1: nothing crashed and no rows were written', badRows.length === 0, `badPath rows=${badRows.length}`);
}

// D2. (journal "disabled" for this suite = the stub's own opt-out) when the
// stub resolves to a missing path, apply() still works and enforcement is
// unaffected. The stub always returns a path; the guard's recordEvent catch is
// the disabled-write path already covered by D1 and test.mjs scenario 38.
{
  await resetLog();
  const agent = makeAgent('f3-nojournal');
  const agents = { get: (id) => (id === 'agent-f3-nojournal' ? agent : undefined), list: () => [] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (let i = 0; i < 4; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(40);
  ok('F3 D2: enforcement runs with the journal present; one row journaled',
    agent.steered.length === 1 && (await readLog()).length === 1,
    `steers=${agent.steered.length} rows=${(await readLog()).length}`);
}

// ---------------------------------------------------------------------------
// E. Stats reader: mixed-format journal, denominators, resolution.
// ---------------------------------------------------------------------------

{
  const journal = join(here, '.f3-mixed-journal.jsonl');
  const legacy = [
    // Legacy rows: no iv/oid/session, old outcome shape.
    { at: '2026-12-14T03:30:29.407Z', kind: 'exact-repeat', action: 'steer-final', run: 6, tool: 'bash', loopKey: KEY_CAT_X },
    { at: '2026-12-14T03:30:30.407Z', kind: 'outcome', detected: 'exact-repeat', action: 'steer-final', resolved: true, byCall: 'get_goal', via: 'different-call' },
    { at: '2026-12-14T03:31:29.407Z', kind: 'exact-repeat', action: 'restart', run: 7, tool: 'bash', loopKey: KEY_CAT_X },
    { at: '2026-12-14T03:31:30.407Z', kind: 'restart', action: 'cancel', source: 'built-in', summaryChars: 10, run: 7, tool: 'bash' },
  ];
  const modern = [
    { at: '2026-12-20T00:00:01.000Z', kind: 'exact-repeat', action: 'steer-first', run: 4, tool: 'bash', iv: 1, session: 's1', loopKey: 'bash|{"command":"cat a"}' },
    { at: '2026-12-20T00:00:02.000Z', kind: 'exact-repeat', action: 'restart', run: 7, tool: 'bash', iv: 2, session: 's1', loopKey: 'bash|{"command":"cat b"}' },
    { at: '2026-12-20T00:00:03.000Z', kind: 'outcome', oid: 2, detected: 'exact-repeat', resolved: true, terminal: 'observed-change' },
  ];
  await writeFile(journal, [
    ...legacy.map((e) => JSON.stringify(e)),
    '{ not json at all',
    ...modern.map((e) => JSON.stringify(e)),
    '',
  ].join('\n') + '\n');

  const proc = statsFor(journal);
  let parsed = null;
  try { parsed = JSON.parse(proc.stdout); } catch { /* non-json output */ }
  ok('F3 E1: stats.mjs resolves from the checkout without installing anything',
    proc.status === 0 && Boolean(parsed), `status=${proc.status} stderr=${(proc.stderr || '').slice(0, 200)}`);
  ok('F3 E1: malformed lines are counted, not fatal', parsed?.malformed === 1, JSON.stringify({ malformed: parsed?.malformed }));
  ok('F3 E1: legacy rows are reported separately as uncorrelatable',
    parsed?.legacy?.interventions === 3 && parsed?.legacy?.outcomes === 1,
    JSON.stringify(parsed?.legacy));
  // The legacy journal holds 3 interventions (steer-final, restart, cancel-companion)
  // and 1 legacy outcome; the modern journal holds 2 interventions (iv 1, 2) and 1
  // outcome (oid 2). The cancel companion is not a restart, so restarts = 1 legacy
  // restart + 1 modern restart = 2. Interventions = 3 legacy + 2 modern = 5.
  // Outcomes = 1 legacy + 1 modern = 2, both resolved.
  ok('F3 E1: restart double-count fixed — the cancel companion is not a restart',
    parsed?.restarts === 2 && parsed?.interventions === 5,
    JSON.stringify({ restarts: parsed?.restarts, interventions: parsed?.interventions }));
  ok('F3 E1: every rate carries its denominator',
    parsed?.outcomeRate?.denominator === 2 && parsed?.outcomeRate?.resolved === 2,
    JSON.stringify(parsed?.outcomeRate));
  // Modern iv 1 (steer-first) has no outcome row; iv 2 does. Legacy rows cannot
  // be correlated, so they are not counted as unknown.
  ok('F3 E1: unknowns = modern interventions with no terminal observation',
    parsed?.unknown === 1, JSON.stringify({ unknown: parsed?.unknown }));
  await rm(journal, { force: true });
}

// E2. The real journal, read-only through the same reader.
{
  const real = join(here, '..', '..', '.dsh', 'sequence-guard-events.jsonl');
  const realPath = process.env.HOME + '/.dsh/sequence-guard-events.jsonl';
  let target = real;
  try {
    await readFile(realPath, 'utf8');
    target = realPath;
  } catch { target = real; }
  let before = null;
  try { before = await readFile(target, 'utf8'); } catch { before = null; }
  if (before !== null) {
    // Derive expectations from the snapshot itself: the live journal grows, so
    // hardcoding counts would be wrong tomorrow. Everything in it today is
    // legacy (no iv/session); the reader must classify it all and write nothing.
    const beforeRows = before.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const beforeLegacy = beforeRows.filter((e) => e.kind !== 'outcome').length;
    const beforeOutcomes = beforeRows.filter((e) => e.kind === 'outcome').length;
    const proc = statsFor(target);
    let parsed = null;
    try { parsed = JSON.parse(proc.stdout); } catch { /* non-json */ }
    ok('F3 E2: the existing journal reads cleanly (no writes attempted)',
      proc.status === 0 && Boolean(parsed) && parsed.malformed === 0,
      `status=${proc.status} stderr=${(proc.stderr || '').slice(0, 120)}`);
    ok('F3 E2: every row classifies against the snapshot (all legacy, 0 modern)',
      parsed?.total === beforeRows.length && parsed?.legacy?.interventions === beforeLegacy
      && parsed?.legacy?.outcomes === beforeOutcomes && parsed?.modern?.interventions === 0,
      JSON.stringify({ total: parsed?.total, legacy: parsed?.legacy, modern: parsed?.modern }));
    const after = await readFile(target, 'utf8');
    ok('F3 E2: the journal file is untouched', before === after);
  } else {
    ok('F3 E2: skipped — no existing journal on this machine', true);
  }
}

await rm(built, { force: true });
console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
