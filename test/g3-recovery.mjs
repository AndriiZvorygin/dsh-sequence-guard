// G3 — recovery preserves completed work (Handoff G, Batch 2B).
// Graduated response on the existing artifacts-first machinery: redirect,
// change strategy, a compact structured handoff (objective, completed work,
// files/artifacts, verified results, remaining blocker, next action), and
// restart only as a last resort. Synthetic data and temporary journals
// only. Run: node test/g3-recovery.mjs
import { readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const built = join(here, '.g3-guard.mjs');

const STUBS = [
  ["from '@deepseek-ai/dsh-llm'", "from './stub.mjs'"],
  ["from '@deepseek-ai/dsh-home-paths'", "from './stub-paths.mjs'"],
];
const source = await readFile(join(root, 'lib', 'index.js'), 'utf8');
let builtSource = source;
for (const [bare, stub] of STUBS) {
  if (!builtSource.includes(bare)) {
    console.error(`g3-recovery: expected the plugin to import ${bare}`);
    process.exit(1);
  }
  builtSource = builtSource.replace(bare, stub);
}
await writeFile(built, builtSource);
const { apply, turnFacts } = await import(pathToFileURL(built).href);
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
async function resetLog() { try { await rm(EVENT_LOG, { force: true }); } catch { /* absent */ } }

// A session log with an objective, completed edits, an observed success,
// and a stalled call.
function handoffLog() {
  return [
    { type: 'user/message', data: { turn: 1, message: { role: 'user', content: [{ type: 'text', text: 'Fix the flaky build in src/build.ts' }] } } },
    { type: 'tool/call', data: { turn: 2, name: 'read', arguments: '{"file_path":"src/build.ts"}', callId: 'r1' } },
    { type: 'tool/result', data: { turn: 2, message: { role: 'tool', toolCallId: 'r1', content: [{ type: 'text', text: 'file contents' }] } } },
    { type: 'tool/call', data: { turn: 2, name: 'edit', arguments: '{"file_path":"src/build.ts","edits":[]}', callId: 'e1' } },
    { type: 'tool/result', data: { turn: 2, message: { role: 'tool', toolCallId: 'e1', content: [{ type: 'text', text: 'edited ok' }] } } },
    { type: 'tool/call', data: { turn: 2, name: 'bash', arguments: '{"command":"cargo test"}', callId: 'c1' } },
    { type: 'tool/result', data: { turn: 2, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'test failure' }] } } },
    { type: 'tool/call', data: { turn: 2, name: 'bash', arguments: '{"command":"cargo test"}', callId: 'c2' } },
    { type: 'tool/result', data: { turn: 2, message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'test failure' }] } } },
  ];
}

// ------------------------------------------------------------------ G3.1
// turnFacts emits a structured recovery handoff from log facts only.
{
  const agent = makeAgent('g3-facts');
  agent.session.log = handoffLog();
  const facts = turnFacts(agent, 'bash|{"command":"cargo test"}');
  ok('G3 facts: handoff carries the original objective from the log',
    /Objective: "Fix the flaky build in src\/build\.ts"/.test(facts), facts.slice(0, 400));
  ok('G3 facts: handoff reports completed work',
    /Completed work: Turn 2 made 4 tool calls/.test(facts), facts.slice(0, 400));
  ok('G3 facts: handoff lists changed files / artifacts',
    /Files changed: src\/build\.ts/.test(facts), facts.slice(0, 400));
  ok('G3 facts: handoff records an observed success as a verified result',
    /Verified results:.*edited ok/.test(facts), facts.slice(0, 500));
  ok('G3 facts: handoff names the remaining blocker (stalled call)',
    /Remaining blocker:.*cargo test/.test(facts), facts.slice(0, 500));
  ok('G3 facts: handoff gives a next executable action',
    /Next executable action:/.test(facts), facts.slice(0, 500));
}

// ------------------------------------------------------------------ G3.2
// No user message in the log: the objective is omitted, never invented.
{
  const agent = makeAgent('g3-no-objective');
  agent.session.log = handoffLog().filter((e) => e.type !== 'user/message');
  const facts = turnFacts(agent, 'bash|{"command":"cargo test"}');
  ok('G3 facts: missing objective is omitted, not invented',
    !/Objective:/.test(facts) && /Recovery handoff:/.test(facts), facts.slice(0, 400));
}

// ------------------------------------------------------------------ G3.3
// The firm steer (stage 2) requires a change of strategy, not a tweaked retry.
{
  await resetLog();
  const agent = makeAgent('g3-strategy');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (let i = 0; i < 6; i++) { emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' }); await tick(); }
  await sleep(60);
  const firm = textOf(agent.steered[1]);
  ok('G3 strategy: firm steer requires a different method, not a tweaked retry',
    /different (?:method|approach|tool)/i.test(firm) && /tweak/i.test(firm), firm.slice(0, 400));
  ok('G3 strategy: still no cancel after two steers', agent.cancelled.length === 0, `cancels=${agent.cancelled.length}`);
}

// ------------------------------------------------------------------ G3.4
// Artifacts-first handoff carries the structured facts and stays non-destructive.
{
  await resetLog();
  const agent = makeAgent('g3-artifacts');
  agent.session.log = handoffLog();
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false }, artifactsFirstRecovery: { enabled: true } });
  for (let i = 0; i < 7; i++) { emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same output' }); await tick(); }
  await sleep(80);
  const handoff = textOf(agent.steered.at(-1));
  ok('G3 artifacts: handoff preserves the objective and completed work',
    /Recovery handoff:/.test(handoff) && /Objective: "Fix the flaky build/.test(handoff), handoff.slice(0, 400));
  ok('G3 artifacts: still recommends a fresh session without cancelling',
    /Start a fresh session manually/.test(handoff) && agent.cancelled.length === 0,
    `cancels=${agent.cancelled.length} :: ${handoff.slice(0, 300)}`);
}

// ------------------------------------------------------------------ G3.5
// Default restart: the followup recovery message carries the handoff facts.
{
  await resetLog();
  const agent = makeAgent('g3-restart');
  agent.session.log = handoffLog();
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (let i = 0; i < 7; i++) { emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same output' }); await tick(); }
  await sleep(120);
  const recovery = textOf(agent.followups.at(-1));
  ok('G3 restart: recovery message carries the structured handoff',
    agent.cancelled.length === 1 && /Recovery handoff:/.test(recovery) && /Objective: "Fix the flaky build/.test(recovery),
    `cancels=${agent.cancelled.length} :: ${recovery.slice(0, 400)}`);
}

for (const line of results) console.log(line);
console.log(`${passed} passed, ${failed} failed`);
await rm(built, { force: true }).catch(() => {});
process.exit(failed === 0 ? 0 : 1);
