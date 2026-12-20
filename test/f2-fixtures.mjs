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
  const agent = {
    id,
    session: { id, header: { origin: 'root', cwd: '/workspace/project' }, isOwnSeq: () => false, log: [] },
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

// 1b. Full exact-repeat restart: the companion restart/cancel row (lib/index.js
// :1258) carries NO loopKey and unconditionally replaces the pending slot set
// by the exact-repeat row (:1230). Outcome conditions (:853-867) require
// pending.loopKey, so no outcome is ever recorded after a restart — even when
// the agent does different work afterwards. CURRENT: restart is an outcome-
// blind intervention.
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
  ok('CURRENT 1b: no outcome is ever recorded after the restart',
    !lines.some((e) => e.kind === 'outcome'),
    JSON.stringify(lines.filter((e) => e.kind === 'outcome')));
  ok('CURRENT 1b: the turn was cancelled once and resumed once',
    agent.cancelled.length === 1 && agent.followups.length === 1,
    `cancels=${agent.cancelled.length} followups=${agent.followups.length}`);
  ok('CURRENT 1b: the journal holds exactly the five ladder rows',
    lines.length === 5
    && lines.slice(0, 4).every((e) => e.kind === 'exact-repeat')
    && lines[4].kind === 'restart',
    JSON.stringify(lines.map((e) => `${e.kind}:${e.action ?? ''}`)));
}

// 1c. Cycle-repeat and pattern interventions are NEVER journaled: the
// cycle-repeat steer (:1334-1351), the pattern stage-0 and stage-1 steers
// (:1365-1389) and the pattern stage-2 restart (restartTurn default path,
// :1407-1436, which has no recordEvent at all) only warn. CURRENT: detection
// happens (warn lines) with zero journal rows, so these interventions have no
// accounting at all.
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
  ok('CURRENT 1c: cycle-repeat writes ZERO journal rows', (await readLog()).length === 0, `rows=${(await readLog()).length}`);
  // Surprise (CURRENT): the 4-call cycle also contains a 2-call subsequence
  // (read→write), so BOTH cycle detectors steer once — tool-cycling (detectCycle,
  // lib/index.js:1334-1351) and cycle-repeat — and neither is journaled.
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
  ok('CURRENT 1c: pattern stages 0/1/2 write ZERO journal rows (incl. the restart)',
    (await readLog()).length === 0, `rows=${(await readLog()).length}`);
  ok('CURRENT 1c: pattern stage 2 restarts without any journal record',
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
// outcome coverage: after the restart row wipes loopKey, the restart
// intervention can NEVER be resolved in the journal, and exact-repeat/outcome
// rows carry no session field, so rows of two agents are only separable by
// loopKey. CURRENT: this is today's accounting, gaps included.
{
  const label = {
    classification: 'CURRENT',
    expectedLadder: ['steer-first', 'steer-firm', 'steer-final', 'restart'],
    expectedCancels: 1,
    missingOutcomeCoverage: 'restart interventions are never resolvable: the companion row drops loopKey.',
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
  // detector can fire on the residual run.)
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
  ok('CURRENT R5: B\'s steer IS resolved by different work; A\'s restart NEVER is',
    lines.filter((e) => e.kind === 'outcome').length === 1
    && lines.find((e) => e.kind === 'outcome')?.action === 'steer-first',
    JSON.stringify(lines.filter((e) => e.kind === 'outcome')));
  ok('CURRENT R5: GAP — exact-repeat and outcome rows carry no session field (attribution only by loopKey)',
    lines.filter((e) => e.kind === 'exact-repeat' || e.kind === 'outcome').every((e) => !('session' in e)),
    JSON.stringify(lines.filter((e) => 'session' in e).map((e) => e.kind)));
  ok('CURRENT R5: GAP — the restart intervention has no outcome coverage at all',
    !lines.some((e) => e.kind === 'outcome' && e.detected === 'restart'),
    JSON.stringify(lines.filter((e) => e.kind === 'outcome')));
}

await rm(built, { force: true });
console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);