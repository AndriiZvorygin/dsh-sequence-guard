// F2 regression fixtures for the sequence guard. TESTS ONLY — no production
// change. Every case below is labeled CURRENT: it asserts today's behavior as
// observed at HEAD 2caa634, not desired future behavior. Desired-behavior
// gaps are called out in comments and in the "missing outcome coverage"
// assertions, never encoded as passing expectations.
//
// Conventions mirror test/test.mjs: the same fake-agent harness (makeAgent /
// makeCtx / emit / stream), complete call/result pairs in every fixture, and
// the stubbed build of lib/index.js produced the same way test/run.mjs does
// it (bare imports rewritten to the local stubs). Expected task success and
// false-positive expectations come from the explicit fixture `label` objects,
// never from the guard's own verdicts. Synthetic data only.
//
// Run: node test/f2-fixtures.mjs   (builds and removes test/.f2-guard.mjs)
import { readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const built = join(here, '.f2-guard.mjs');

// Same rewrite test/run.mjs performs: bare package imports resolve inside a
// Harness profile but not here. Keep in sync with test/run.mjs STUBS.
const STUBS = [
  ["from '@deepseek-ai/dsh-llm'", "from './stub.mjs'"],
  ["from '@deepseek-ai/dsh-home-paths'", "from './stub-paths.mjs'"],
];
const source = await readFile(join(root, 'lib', 'index.js'), 'utf8');
let builtSource = source;
for (const [bare, stub] of STUBS) {
  if (!builtSource.includes(bare)) {
    console.error(`f2-fixtures: expected the plugin to import ${bare}`);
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

/** Flatten a user message into its text, as the model would receive it. */
function textOf(msg) {
  const content = msg?.content ?? [];
  return content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('\n');
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Build a fake agent plus a registry that returns the exact live instance. */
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

/** Read the journal back; every journal-asserting scenario resets it first. */
async function readLog() {
  try {
    const text = await readFile(EVENT_LOG, 'utf8');
    return text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}
async function resetLog() {
  try { await rm(EVENT_LOG, { force: true }); } catch { /* absent */ }
}

// The exact-repeat key the fixtures below use, spelled out so loopKey
// assertions are literal rather than derived from the guard's own output.
const KEY_CAT_X = 'bash|{"command":"cat x"}';
const KEY_CAT_Y = 'bash|{"command":"cat y"}';

// ---------------------------------------------------------------------------
// Group 1 — accounting cases from the F1 audit. All labeled CURRENT.
// ---------------------------------------------------------------------------

// 1a. Two consecutive exact-repeat steers: recordEvent keeps ONE pending slot
// and replaces it unconditionally (lib/index.js:45-59), so only the second
// steer's loopKey survives. The first steer never gets an outcome row even
// though it fired and was later answered. CURRENT: the journal shows one
// outcome, for the second intervention only.
{
  await resetLog();
  const agent = makeAgent('f2-a1');
  const agents = { get: (id) => (id === 'agent-f2-a1' ? agent : undefined), list: () => [] };
  const { ctx, emit, warns } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });

  // Calls 4 and 5 walk the ladder to steer-first then steer-firm.
  for (let i = 0; i < 5; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(40);
  // Then the agent does different work: the pending slot is closed by an outcome.
  emit(agent, { name: 'read', arguments: { file_path: 'other.rs' } }, { text: 'data' });
  await sleep(40);

  const lines = await readLog();
  const steers = lines.filter((e) => e.kind === 'exact-repeat');
  ok('CURRENT 1a: both steers are journaled with the same loopKey',
    steers.length === 2
    && steers[0].action === 'steer-first' && steers[1].action === 'steer-firm'
    && steers.every((e) => e.loopKey === KEY_CAT_X),
    JSON.stringify(steers.map((e) => [e.action, e.loopKey])));
  const outcomes = lines.filter((e) => e.kind === 'outcome');
  ok('CURRENT 1a: exactly one outcome row exists', outcomes.length === 1, `outcomes=${outcomes.length}`);
  ok('CURRENT 1a: the outcome credits the SECOND steer (its slot replaced the first)',
    outcomes[0]?.action === 'steer-firm' && outcomes[0]?.resolved === true && outcomes[0]?.byCall === 'read',
    JSON.stringify(outcomes[0]));
  ok('CURRENT 1a: the first steer never gets an outcome row',
    !outcomes.some((e) => e.action === 'steer-first'),
    JSON.stringify(outcomes.map((e) => e.action)));
}

// 1b. Full exact-repeat restart: the companion restart/cancel row carries no
// loop handle and no longer takes the pending slot, so the restart row it
// accompanies IS resolvable. The follow-up different work resolves it; the
// companion itself stays uncorrelated. CURRENT: the companion no longer blinds
// outcome accounting.
{
  await resetLog();
  const agent = makeAgent('f2-b');
  const agents = { get: (id) => (id === 'agent-f2-b' ? agent : undefined), list: () => [] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });

  // Seven identical calls: the full ladder ends in a restart on call 7.
  for (let i = 0; i < 7; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(100);
  // The agent then does clearly different work, twice.
  emit(agent, { name: 'read', arguments: { file_path: 'after.rs' } }, { text: 'data' });
  await tick();
  emit(agent, { name: 'grep', arguments: { pattern: 'x' } }, { text: 'match' });
  await sleep(60);

  const lines = await readLog();
  const erRestart = lines.find((e) => e.kind === 'exact-repeat' && e.action === 'restart');
  ok('CURRENT 1b: the exact-repeat restart row carries the loopKey',
    erRestart?.loopKey === KEY_CAT_X && erRestart?.run === 7, JSON.stringify(erRestart));
  const cancelRow = lines.find((e) => e.kind === 'restart');
  ok('CURRENT 1b: the companion restart/cancel row carries NO loopKey',
    cancelRow?.action === 'cancel' && !('loopKey' in (cancelRow ?? {})), JSON.stringify(cancelRow));
  const outcomes = lines.filter((e) => e.kind === 'outcome');
  ok('CURRENT 1b: the follow-up work resolves the restart row',
    outcomes.some((e) => e.oid === erRestart.iv && e.resolved === true
    && e.terminal === 'observed-change' && e.byCall === 'read'),
    JSON.stringify(lines.filter((e) => e.kind === 'outcome')));
  ok('CURRENT 1b: the companion row itself is never credited with an outcome',
    !outcomes.some((e) => e.oid === cancelRow?.iv),
    JSON.stringify(outcomes));
  ok('CURRENT 1b: the turn was cancelled once and resumed once',
    agent.cancelled.length === 1 && agent.followups.length === 1,
    `cancels=${agent.cancelled.length} followups=${agent.followups.length}`);
  // Ladder (3 steer rows), the recurrence outcome the restart call earns for
  // steer-final, the restart row, the companion, and the restart's resolving
  // outcome. The trailing read|grep run then earns a cycle-repeat steer on the
  // residual cat-x sequence (pre-existing detection, now journaled) and its
  // own observed-change outcome.
  const aFinal = lines.find((e) => e.kind === 'exact-repeat' && e.action === 'steer-final');
  ok('CURRENT 1b: the journal holds the ladder, the companion, and the resolving outcome',
    lines[0].kind === 'exact-repeat' && lines[0].action === 'steer-first'
    && lines[1].action === 'steer-firm' && lines[2].action === 'steer-final'
    && lines[3].kind === 'outcome' && lines[3].terminal === 'recurrence' && lines[3].oid === aFinal.iv
    && lines[4].kind === 'exact-repeat' && lines[4].action === 'restart'
    && lines[5].kind === 'restart' && lines[5].action === 'cancel'
    && lines[6].kind === 'outcome' && lines[6].oid === erRestart.iv,
    JSON.stringify(lines.map((e) => `${e.kind}:${e.action ?? ''}`)));
  ok('CURRENT 1b: the residual-run cycle row is journaled and closed like any other',
    lines[7].kind === 'cycle-repeat' && Number.isInteger(lines[7].iv)
    && lines[8]?.kind === 'outcome' && lines[8].oid === lines[7].iv
    && lines[8].terminal === 'observed-change',
    JSON.stringify(lines.slice(7).map((e) => `${e.kind}:${e.action ?? ''}`)));
}

// 1c. Cycle-repeat and pattern interventions ARE journaled since F3: every
// detector row carries an opaque iv and a session, and cycle rows close with
// observed-change outcomes on the next call. The pattern ladder journals all
// three rungs (steer-first, steer-firm, restart); with no call after the
// restart there is nothing to close them, so no outcomes appear. CURRENT: the
// accounting F3 adds, on top of unchanged enforcement.
{
  await resetLog();
  const agent = makeAgent('f2-c1');
  const agents = { get: (id) => (id === 'agent-f2-c1' ? agent : undefined), list: () => [] };
  const { ctx, emit, warns } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });

  // Four distinct calls cycling five times: cycle-repeat detection.
  const cycle = [
    { name: 'read', arguments: { file: 'a.rs' } },
    { name: 'write', arguments: { file: 'a.rs' } },
    { name: 'read', arguments: { file: 'b.rs' } },
    { name: 'write', arguments: { file: 'b.rs' } },
  ];
  for (let round = 0; round < 5; round++) for (const c of cycle) emit(agent, c, { text: 'ok' });
  await sleep(60);
  ok('CURRENT 1c: the cycle-repeat intervention fires', warns.some((w) => w.includes('cycle-repeat')), warns.join(' | ').slice(0, 200));
  // Surprise (CURRENT): the 4-call cycle also contains a 2-call subsequence
  // (read→write), so BOTH cycle detectors steer once — tool-cycling and
  // cycle-repeat — and F3 journals each detector row exactly once here.
  const lines = await readLog();
  const cycleRows = lines.filter((e) => e.kind === 'cycle-repeat' || e.kind === 'tool-cycling');
  ok('CURRENT 1c: each cycle detector journals exactly one row, with id and session',
    cycleRows.length === 2
    && cycleRows.some((e) => e.kind === 'tool-cycling')
    && cycleRows.some((e) => e.kind === 'cycle-repeat')
    && cycleRows.every((e) => e.action === 'steer' && Number.isInteger(e.iv)
      && e.session === 'agent-f2-c1' && !('loopKey' in e)),
    JSON.stringify(lines.map((e) => `${e.kind}:${e.action ?? ''}`)));
  ok('CURRENT 1c: each cycle row closes with an observed-change outcome',
    lines.filter((e) => e.kind === 'outcome').length === 2
    && lines.filter((e) => e.kind === 'outcome').every((e) => e.terminal === 'observed-change' && e.resolved === true),
    JSON.stringify(lines.filter((e) => e.kind === 'outcome')));
  ok('CURRENT 1c: both cycle detectors steer once each; no cancel',
    agent.steered.length === 2 && agent.cancelled.length === 0,
    `steers=${agent.steered.length} cancels=${agent.cancelled.length}`);
}
{
  await resetLog();
  const agent = makeAgent('f2-c2');
  const agents = { get: (id) => (id === 'agent-f2-c2' ? agent : undefined), list: () => [] };
  const { ctx, emit, warns } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, pattern: { enabled: true, minRepeat: 4 }, summarizer: { enabled: false } });

  // Six near-identical calls with one frozen result: the pattern detector
  // walks stage 0 (correct), stage 1 (firm) and stage 2 (restartTurn).
  for (let i = 0; i < 6; i++) {
    emit(agent, { name: 'bash', arguments: { command: `cat file${i}` } }, { text: 'done' });
    await tick();
  }
  await sleep(100);
  ok('CURRENT 1c: the number-varying intervention fires through all stages',
    warns.some((w) => w.includes('number-varying')), warns.join(' | ').slice(0, 200));
  const lines = await readLog();
  ok('CURRENT 1c: all three pattern stages journal exactly one row each',
    lines.length === 3
    && lines.map((e) => `${e.kind}:${e.action}`).join(',') === 'pattern:steer-first,pattern:steer-firm,pattern:restart'
    && lines.every((e) => Number.isInteger(e.iv) && e.session === 'agent-f2-c2' && e.loopKey !== undefined),
    JSON.stringify(lines.map((e) => `${e.kind}:${e.action ?? ''}`)));
  ok('CURRENT 1c: no outcome is recorded — the session ends at the restart',
    !lines.some((e) => e.kind === 'outcome'),
    JSON.stringify(lines.map((e) => e.kind)));
  ok('CURRENT 1c: pattern stage 2 restarts (enforcement unchanged)',
    agent.steered.length === 2 && agent.cancelled.length === 1 && agent.followups.length === 1,
    `steers=${agent.steered.length} cancels=${agent.cancelled.length} followups=${agent.followups.length}`);
}

// 1d. record.narrated is set once (:972) and never reset, so the announced-call
// steer fires at most once per agent lifetime: a second stream with the same
// announcing shape produces no second steer. The single announced-call row IS
// journaled (:976). CURRENT: one steer, one journal row, across two streams.
{
  await resetLog();
  const agent = makeAgent('f2-d');
  const registry = { 'agent-f2-d': agent };
  const agents = { get: (id) => registry[id], list: () => Object.values(registry) };
  const { ctx, emit, stream } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, narration: { enabled: true, minCount: 5 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });

  const body = [
    'OK. Outputting.', '', 'Final.', '', 'Let me make the call.', '',
    'OK — outputting the tool call.', '', 'I am doing it now.', '',
    'read(file_path="work/notes/synthetic-fixture.md")', '',
    'Making the call.', '', 'Alright. Outputting.', '', 'OK. I am outputting the tool call.',
  ].join('\n');
  const drive = async () => {
    async function* chunks() {
      for (let i = 0; i < body.length; i += 200) yield { type: 'reasoning-delta', text: body.slice(i, i + 200) };
    }
    const out = stream('agent-f2-d', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
    if (out) for await (const _ of out) { /* drain */ }
  };
  await drive();
  await sleep(20);
  await drive();
  await sleep(40);

  ok('CURRENT 1d: the first stream steers once', true); // covered below
  ok('CURRENT 1d: no second announced-call steer across two streams',
    agent.steered.length === 1, `steered=${agent.steered.length}`);
  const lines = await readLog();
  ok('CURRENT 1d: exactly one announced-call journal row exists',
    lines.length === 1 && lines[0].kind === 'announced-call' && lines[0].action === 'steer',
    JSON.stringify(lines.map((e) => [e.kind, e.action])));
  ok('CURRENT 1d: the steer names the described call',
    /synthetic-fixture\.md/.test(textOf(agent.steered[0])), textOf(agent.steered[0]).slice(0, 200));
}

// ---------------------------------------------------------------------------
// Group 2 — the five synthetic replays from the F2 table. All CURRENT.
// Expected task success and false-positive expectations come from the fixture
// `label` objects below, never from the guard's own verdicts.
// ---------------------------------------------------------------------------

// Replay 1. Duplicate task ID error → missing-note error → successful note-only
// updates → one combined note/status update. Validation errors from the task
// tool are NOT guard interventions: the guard journals nothing here, while the
// simulated task tracker (independent of the guard) shows the task completing
// only on the combined update. CURRENT: zero guard activity over a sequence
// that contains two tool errors.
{
  const label = {
    classification: 'CURRENT',
    expectedGuardInterventions: 0,
    expectedTaskCompleted: true,
    expectedCompletedBy: 3, // zero-based index of the combined note/status update
    note: 'Validation errors are tool results, not guard events.',
  };
  await resetLog();
  const agent = makeAgent('f2-r1');
  const agents = { get: (id) => (id === 'agent-f2-r1' ? agent : undefined), list: () => [] };
  const { ctx, emit, warns } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });

  // Independent simulated task tracker: knows nothing about the guard.
  const task = { id: 'T-101', status: 'open', notes: [], completedAt: null };
  const steps = [
    { call: { name: 'task', arguments: { action: 'create', taskId: 'T-101', title: 'Ship the fixture' } },
      result: { text: 'error: duplicate task id T-101' },
      apply: () => { /* duplicate id: task unchanged */ } },
    { call: { name: 'task', arguments: { action: 'update', taskId: 'T-101' } },
      result: { text: 'error: missing required note' },
      apply: () => { /* validation error: task unchanged */ } },
    { call: { name: 'task', arguments: { action: 'update', taskId: 'T-101', note: 'Drafted the fixture set.' } },
      result: { text: 'note saved' },
      apply: () => { task.notes.push('drafted'); } },
    { call: { name: 'task', arguments: { action: 'update', taskId: 'T-101', note: 'Suite is green.', status: 'done' } },
      result: { text: 'status set to done' },
      apply: (i) => { task.notes.push('green'); task.status = 'done'; task.completedAt = i; } },
  ];
  for (let i = 0; i < steps.length; i++) {
    emit(agent, steps[i].call, steps[i].result);
    steps[i].apply(i);
    await tick();
  }
  await sleep(60);

  ok('CURRENT R1: the simulated task completes only on the combined update',
    task.completedAt === label.expectedCompletedBy && task.status === 'done' && task.notes.length === 2,
    JSON.stringify(task));
  ok('CURRENT R1: the guard intervenes zero times despite two tool errors',
    agent.steered.length === label.expectedGuardInterventions
    && agent.cancelled.length === 0
    && !warns.some((w) => w.includes('sequence-guard') && !w.includes('watching tool results')),
    `steers=${agent.steered.length} warns=${warns.join(' | ').slice(0, 200)}`);
  ok('CURRENT R1: validation errors produce ZERO journal rows (guard/accounting distinction)',
    (await readLog()).length === 0, `rows=${(await readLog()).length}`);
}

// Replay 2. Four consecutive note variants, same task, same frozen progress
// response. SYNTHETIC EXTENSION — this is NOT four identical historical calls;
// it is a constructed shape. Characterization: today's guard misses it. The
// four keys are distinct (text variants), so no exact repeat; the keys differ
// in non-digit text, so the number-varying pattern cannot collapse them (and
// even digit collapse would not help: 4 calls is below the default minRepeat
// of 12); 4 calls is below the cycle window of 8. Frozen aggregate progress
// alone does not prove a loop, so the fixture label expects NO intervention.
{
  const label = {
    classification: 'CURRENT / synthetic-extension — not four identical historical calls',
    expectedGuardInterventions: 0,
    expectedTaskCompleted: false,
    note: 'Frozen aggregate progress alone does not prove a loop; today nothing detects this shape.',
  };
  await resetLog();
  const agent = makeAgent('f2-r2');
  const agents = { get: (id) => (id === 'agent-f2-r2' ? agent : undefined), list: () => [] };
  const { ctx, emit, warns } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });

  const task = { id: 'T-202', status: 'in-progress', noteCount: 0 };
  const notes = ['alpha draft', 'beta draft', 'gamma draft', 'delta draft'];
  for (const note of notes) {
    emit(agent, { name: 'task', arguments: { action: 'update', taskId: 'T-202', note } },
      { text: 'progress: 40% (unchanged since last check)' });
    task.noteCount++;
    await tick();
  }
  await sleep(60);

  ok('CURRENT R2: the simulated task stays in progress with four notes',
    task.status === 'in-progress' && task.noteCount === 4, JSON.stringify(task));
  ok('CURRENT R2: today the guard records ZERO interventions for this frozen-progress shape',
    agent.steered.length === label.expectedGuardInterventions
    && agent.cancelled.length === 0
    && (await readLog()).length === 0,
    `steers=${agent.steered.length} rows=${(await readLog()).length}`);
  ok('CURRENT R2: no detector even warns', !warns.some((w) => w.includes('repeated') || w.includes('number-varying') || w.includes('cycle')),
    warns.join(' | ').slice(0, 200));
}

// Replay 3. Four distinct file targets with identical success acknowledgments,
// plus legitimate notes on different tasks. Equal output is not equal work:
// four different writes that all answer "saved ok" are four different pieces
// of work, and the guard must not intervene. CURRENT: no intervention.
{
  const label = {
    classification: 'CURRENT',
    expectedGuardInterventions: 0,
    note: 'Equal output is not equal work.',
  };
  await resetLog();
  const agent = makeAgent('f2-r3');
  const agents = { get: (id) => (id === 'agent-f2-r3' ? agent : undefined), list: () => [] };
  const { ctx, emit, warns } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });

  const files = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
  for (const file of files) {
    emit(agent, { name: 'write', arguments: { file_path: file, content: `// fixture for ${file}` } },
      { text: 'saved ok' });
    await tick();
  }
  // Legitimate notes on two different tasks interleaved.
  emit(agent, { name: 'task', arguments: { action: 'update', taskId: 'T-301', note: 'write pass done for a/b' } }, { text: 'note saved' });
  await tick();
  emit(agent, { name: 'task', arguments: { action: 'update', taskId: 'T-302', note: 'write pass done for c/d' } }, { text: 'note saved' });
  await sleep(60);

  ok('CURRENT R3: identical acknowledgments over distinct targets trigger NO intervention',
    agent.steered.length === label.expectedGuardInterventions
    && agent.cancelled.length === 0
    && (await readLog()).length === 0,
    `steers=${agent.steered.length} rows=${(await readLog()).length}`);
  ok('CURRENT R3: no detector even warns', !warns.some((w) => w.includes('repeated') || w.includes('number-varying') || w.includes('cycle')),
    warns.join(' | ').slice(0, 200));
}

// Replay 4. Changing progress, declared polling below the limit, a repair
// after an error: no spurious escalation. CURRENT: three declared polls (under
// maxPolls), a poll whose result changes mid-run, a normal call whose result
// changes, and an error repaired by a different call — all quiet.
{
  const label = {
    classification: 'CURRENT',
    expectedGuardInterventions: 0,
    note: 'Declared polls below the cap and changing results must not escalate.',
  };
  await resetLog();
  const agent = makeAgent('f2-r4');
  const agents = { get: (id) => (id === 'agent-f2-r4' ? agent : undefined), list: () => [] };
  const { ctx, emit, warns } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, maxPolls: 80, summarizer: { enabled: false } });

  // Three declared polls, one of them after a result change (resets the run).
  const polls = ['building 40%', 'building 40%', 'building 55%'];
  for (const text of polls) {
    emit(agent, { name: 'bash', arguments: { command: 'check build', description: '[poll] wait for the build' } }, { text });
    await tick();
  }
  // A normal call whose progress changes between calls.
  emit(agent, { name: 'bash', arguments: { command: 'report progress' } }, { text: 'progress 60%' });
  await tick();
  emit(agent, { name: 'bash', arguments: { command: 'report progress' } }, { text: 'progress 75%' });
  await tick();
  // An error, repaired by a genuinely different call.
  emit(agent, { name: 'bash', arguments: { command: 'make build' } }, { text: 'error: unknown target build' });
  await tick();
  emit(agent, { name: 'bash', arguments: { command: 'make build-all' } }, { text: 'built ok' });
  await sleep(60);

  ok('CURRENT R4: no spurious escalation over polls, changing progress and a repair',
    agent.steered.length === label.expectedGuardInterventions
    && agent.cancelled.length === 0
    && (await readLog()).length === 0,
    `steers=${agent.steered.length} rows=${(await readLog()).length}`);
  ok('CURRENT R4: no detector even warns', !warns.some((w) => w.includes('repeated') || w.includes('number-varying') || w.includes('cycle')),
    warns.join(' | ').slice(0, 200));
}

// Replay 5. Exact repeat, recurrence after steering, overlapping interventions,
// session ending without another observation. Asserts the current ladder
// (steer-first → steer-firm → steer-final → restart at call 7), per-agent
// isolation of the pending slot and loopKeys, and identifies the missing
// outcome coverage since F3: every intervention row carries an opaque iv and a
// session, so agents are separable by session, not only by loopKey, and the
// restart row IS resolvable. A's repeated cat-x after the restart is a
// recurrence observation: it closes the restart row as unresolved (the loop
// continued), which is the honest terminal class — not silence.
{
  const label = {
    classification: 'CURRENT',
    expectedLadder: ['steer-first', 'steer-firm', 'steer-final', 'restart'],
    expectedCancels: 1,
    missingOutcomeCoverage: 'none since F3: the restart row is resolvable; recurrence closes it as unresolved.',
  };
  await resetLog();
  const agentA = makeAgent('agent-f2-r5a');
  const agentB = makeAgent('agent-f2-r5b');
  const registry = { 'agent-f2-r5a': agentA, 'agent-f2-r5b': agentB };
  const agents = { get: (id) => registry[id], list: () => Object.values(registry) };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });

  // Agent A: the full exact-repeat ladder.
  for (let i = 0; i < 7; i++) {
    emit(agentA, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(100);
  ok('CURRENT R5: the ladder runs steer-first → steer-firm → steer-final → restart, once',
    agentA.cancelled.length === label.expectedCancels && agentA.followups.length === 1
    && agentA.steered.length === 3,
    `cancels=${agentA.cancelled.length} followups=${agentA.followups.length} steers=${agentA.steered.length}`);

  // Recurrence after steering: the same call keeps coming. done(4) already
  // marked, so the exact-repeat path returns early — silent, no second cancel,
  // no extra steer. (Checked before any later, different call, so no cycle
  // detector can fire on the residual run.) Enforcement stays silent, but F3
  // journals the observation: the recurrence closes the pending terminal rung
  // (steer-final, then the restart row) as unresolved.
  for (let i = 0; i < 3; i++) {
    emit(agentA, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(60);
  ok('CURRENT R5: recurrence after the restart is silent (no second cancel, no extra steer)',
    agentA.steered.length === 3 && agentA.cancelled.length === 1,
    `steers=${agentA.steered.length} cancels=${agentA.cancelled.length}`);
  // Session ending: agent A produces no further observation, so its restart
  // intervention is never resolved. (Asserted via the journal below.)

  // Agent B on the same context: its own ladder, isolated from A's pending slot.
  for (let i = 0; i < 4; i++) {
    emit(agentB, { name: 'bash', arguments: { command: 'cat y' } }, { text: 'same' });
    await tick();
  }
  await sleep(40);
  // B answers its steer with different work: steers ARE resolvable.
  emit(agentB, { name: 'read', arguments: { file_path: 'b.rs' } }, { text: 'data' });
  await sleep(60);

  const lines = await readLog();
  const aRows = lines.filter((e) => e.loopKey === KEY_CAT_X);
  const bRows = lines.filter((e) => e.loopKey === KEY_CAT_Y);
  ok('CURRENT R5: A\'s four ladder rows are journaled in order, then the unkeyed restart row',
    aRows.map((e) => e.action).slice(0, 4).join(',') === label.expectedLadder.join(',')
    && lines.some((e) => e.kind === 'restart' && !('loopKey' in e)),
    JSON.stringify(lines.map((e) => `${e.kind}:${e.action ?? ''}`)));
  ok('CURRENT R5: B\'s interventions are isolated to B\'s own loopKey',
    bRows.length === 1 && bRows[0].kind === 'exact-repeat' && bRows[0].action === 'steer-first',
    JSON.stringify(bRows));
  const aFinalRow = lines.find((e) => e.kind === 'exact-repeat' && e.action === 'steer-final' && e.session === 'agent-f2-r5a');
  const aRestartRow = lines.find((e) => e.kind === 'exact-repeat' && e.action === 'restart' && e.session === 'agent-f2-r5a');
  const bSteerRow = lines.find((e) => e.kind === 'exact-repeat' && e.action === 'steer-first' && e.session === 'agent-f2-r5b');
  const outcomes = lines.filter((e) => e.kind === 'outcome');
  ok('CURRENT R5: B\'s steer IS resolved by different work; A\'s terminal rungs close as recurrence',
    outcomes.length === 3
    && outcomes.some((e) => e.oid === bSteerRow.iv && e.terminal === 'observed-change' && e.resolved === true)
    && outcomes.some((e) => e.oid === aFinalRow.iv && e.terminal === 'recurrence' && e.resolved === false)
    && outcomes.some((e) => e.oid === aRestartRow.iv && e.terminal === 'recurrence' && e.resolved === false),
    JSON.stringify(lines.filter((e) => e.kind === 'outcome')));
  ok('CURRENT R5: every intervention and outcome row carries its session',
    lines.every((e) => typeof e.session === 'string'),
    JSON.stringify(lines.filter((e) => typeof e.session !== 'string').map((e) => e.kind)));
  ok('CURRENT R5: A\'s restart row is covered — closed by recurrence, not left silent',
    outcomes.some((e) => e.oid === aRestartRow.iv),
    JSON.stringify(lines.filter((e) => e.kind === 'outcome')));
}

await rm(built, { force: true });
console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
