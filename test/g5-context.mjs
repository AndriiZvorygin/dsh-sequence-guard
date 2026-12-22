// G5 — reduce context consumption through existing mechanisms only.
// The guard never edits history or the inference stream: it detects when a
// window accumulates many redundant short acknowledgements (distinct work,
// identical result, no new information) and steers once to stop generating
// them. Actual pruning stays with the mounted
// dsh-compaction-tool-result-pruner / dsh-compaction-basic packages.
// Synthetic data and temporary journals only. Run: node test/g5-context.mjs
import { readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const built = join(here, '.g5-guard.mjs');

const STUBS = [
  ["from '@deepseek-ai/dsh-llm'", "from './stub.mjs'"],
  ["from '@deepseek-ai/dsh-home-paths'", "from './stub-paths.mjs'"],
];
const source = await readFile(join(root, 'lib', 'index.js'), 'utf8');
let builtSource = source;
for (const [bare, stub] of STUBS) {
  if (!builtSource.includes(bare)) {
    console.error(`g5-context: expected the plugin to import ${bare}`);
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

// ------------------------------------------------------------------ G5.1
// Eight distinct writes, identical short acknowledgements: one advisory.
{
  await resetLog();
  const agent = makeAgent('g5-redundant');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (let i = 0; i < 8; i++) {
    emit(agent, { name: 'write', arguments: { file_path: `src/f${i}.ts`, content: `// ${i}` } }, { text: 'saved ok' });
    await tick();
  }
  await sleep(60);
  const rows = await readLog();
  ok('G5 redundant: eight identical acknowledgements trigger exactly one advisory',
    agent.steered.length === 1 && agent.cancelled.length === 0
    && rows.some((r) => r.kind === 'context' && r.rule === 'redundant-acknowledgements'),
    `steers=${agent.steered.length} rows=${JSON.stringify(rows.map((r) => [r.kind, r.rule]))}`);
  ok('G5 redundant: the advisory steers to distinct next work, not more acks',
    /distinct/i.test(textOf(agent.steered[0])), textOf(agent.steered[0]).slice(0, 200));
  emit(agent, { name: 'write', arguments: { file_path: 'src/f8.ts', content: '// 8' } }, { text: 'saved ok' });
  await sleep(40);
  ok('G5 redundant: one advisory per episode', agent.steered.length === 1, `steers=${agent.steered.length}`);
}

// ------------------------------------------------------------------ G5.2
// Below threshold: four identical acknowledgements stay quiet (R3 scale).
{
  await resetLog();
  const agent = makeAgent('g5-below');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (let i = 0; i < 4; i++) {
    emit(agent, { name: 'write', arguments: { file_path: `src/g${i}.ts`, content: `// ${i}` } }, { text: 'saved ok' });
    await tick();
  }
  await sleep(60);
  ok('G5 below threshold: four acknowledgements stay quiet',
    agent.steered.length === 0 && (await readLog()).length === 0,
    `steers=${agent.steered.length} rows=${(await readLog()).length}`);
}

// ------------------------------------------------------------------ G5.3
// Varied results carry information: no advisory.
{
  await resetLog();
  const agent = makeAgent('g5-varied');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (let i = 0; i < 8; i++) {
    emit(agent, { name: 'bash', arguments: { command: `check ${i}` } }, { text: `result ${i}` });
    await tick();
  }
  await sleep(60);
  ok('G5 varied: distinct results stay quiet',
    agent.steered.length === 0 && (await readLog()).length === 0,
    `steers=${agent.steered.length} rows=${(await readLog()).length}`);
}

// ------------------------------------------------------------------ G5.4
// An error in the run is the latest relevant signal: no redundancy advisory.
{
  await resetLog();
  const agent = makeAgent('g5-error');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  for (let i = 0; i < 7; i++) {
    emit(agent, { name: 'write', arguments: { file_path: `src/h${i}.ts`, content: `// ${i}` } }, { text: 'saved ok' });
    await tick();
  }
  emit(agent, { name: 'bash', arguments: { command: 'make build' } }, { text: 'error: unknown target' });
  await tick();
  emit(agent, { name: 'write', arguments: { file_path: 'src/h7.ts', content: '// 7' } }, { text: 'saved ok' });
  await sleep(60);
  ok('G5 error: an intervening error suppresses the redundancy advisory',
    !agent.steered.some((m) => /distinct/i.test(textOf(m))),
    `steers=${agent.steered.length}`);
}

// ------------------------------------------------------------------ G5.5
// context detector disabled: the redundant shape stays quiet.
{
  await resetLog();
  const agent = makeAgent('g5-disabled');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { ctx, emit } = makeCtx({ agents });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false }, context: { enabled: false } });
  for (let i = 0; i < 8; i++) {
    emit(agent, { name: 'write', arguments: { file_path: `src/k${i}.ts`, content: `// ${i}` } }, { text: 'saved ok' });
    await tick();
  }
  await sleep(60);
  ok('G5 disabled: context detector off means the redundant shape stays quiet',
    agent.steered.length === 0 && (await readLog()).length === 0,
    `steers=${agent.steered.length} rows=${(await readLog()).length}`);
}

for (const line of results) console.log(line);
console.log(`${passed} passed, ${failed} failed`);
await rm(built, { force: true }).catch(() => {});
process.exit(failed === 0 ? 0 : 1);
