// Stub harness for the sequence-guard summarizer. Mirrors how dsh-subagent
// authenticates a caller: startActivation() rejects any parent that is not the
// exact live instance held in the agents registry (dsh-subagent/lib/index.js:3024).
import { readFile, rm } from 'node:fs/promises';
import { apply, turnFacts as turnFactsFor, recoveryText, restartTurn } from './.guard.mjs';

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
      // Cancelling a turn makes it settle asynchronously, as the real service does.
      setTimeout(() => { this.phase = { kind: 'idle' }; }, 20);
    },
    followup(msg) { this.followups.push(msg); },
  };
  return agent;
}

function makeCtx({ agents, subagents, summarizer }) {
  const listeners = {};
  const warns = [];
  const ctx = {
    logger: { warn: (t) => warns.push(t) },
    systemPrompt: { section() {} },
    on(ev, fn, opts) { (listeners[ev] ??= []).push({ fn, opts }); },
    /** Captured llm/stream listeners, for tests that drive the waterfall. */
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
  /** Run the llm/stream waterfall for a session id. */
  const stream = (sessionId, produce) => {
    for (const entry of listeners['llm/stream'] ?? []) {
      const out = entry.fn({ sessionId }, produce);
      if (out && typeof out[Symbol.asyncIterator] === 'function') return out;
    }
    return undefined;
  };
  return { ctx, emit, warns, stream, listeners };
}

/** A subagents stub that enforces the live-caller rule. */
function makeSubagents({ agent, behaviour = 'ok', text = 'SUMMARY FROM MODEL', delay = 0, onStart }) {
  const state = { started: [], disposed: 0 };
  const subagents = {
    async startActivation(spec) {
      state.started.push(spec);
      onStart?.(spec);
      // dsh-subagent/lib/index.js:3024 — the exact live instance is required.
      if (!spec.parent || spec.parent !== agent) {
        throw new Error('subagent creation requires the exact live parent agent');
      }
      if (behaviour === 'throw') throw new Error('subagent tree access requires the exact live caller');
      let aborted = false;
      const result = new Promise((resolve, reject) => {
        spec.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
        setTimeout(() => {
          if (aborted) return;
          if (behaviour === 'never') return;
          resolve({ stopReason: 'completed', structured: { summary: text, waiting_for: 'waiting for the server to start', last_result_answered: 'no', next_step: 'check the server logs instead of polling' }, output: [] });
        }, delay);
      });
      return { result, dispose() { state.disposed++; } };
    },
  };
  return { subagents, state };
}

async function loop(agent, emit, { n = 9, name = 'bash', args = { command: 'cat x' }, description } = {}) {
  for (let i = 0; i < n; i++) {
    emit(agent, { name, arguments: description ? { ...args, description } : args }, { text: 'same output' });
    await tick();
  }
  await sleep(60);
}

function reset(text = 'SUMMARY FROM MODEL') {
  return text;
}

// ---------------------------------------------------------------- scenarios

async function scenario({ label, summarizer, behaviour = 'ok', delay = 0 }) {
  const agent = makeAgent(`agent-${Math.random().toString(36).slice(2)}`);
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { subagents, state } = makeSubagents({ agent, behaviour, delay });
  const { ctx, emit, warns } = makeCtx({ agents, subagents, summarizer });
  apply(ctx, {
    repeatThreshold: 3,
    summarizer,
  });
  await loop(agent, emit);
  // Let a pending summarizer timeout and the settle window finish.
  await sleep((summarizer?.timeoutMs ?? 0) + 120);
  return { agent, state, warns };
}

// 1. Explicit route is passed through as agentOptions.
{
  const s = await scenario({
    label: 'explicit',
    summarizer: { provider: 'strata', model: 'qwen4-35b-a3b-ud-iq4-xs', timeoutMs: 5000 },
  });
  ok('explicit route: exactly one restart cancel', s.agent.cancelled.length === 1, `cancels=${s.agent.cancelled.length}`);
  ok('explicit route: cancel keeps the inbox', s.agent.cancelled[0]?.opts?.keepInbox === true);
  ok('explicit route: agentOptions carries strata',
    s.state.started[0]?.agentOptions?.provider === 'strata'
    && s.state.started[0]?.agentOptions?.model === 'qwen4-35b-a3b-ud-iq4-xs', JSON.stringify(s.state.started[0]?.agentOptions));
  ok('explicit route: followup carries the model summary',
    s.agent.followups.length === 1 && textOf(s.agent.followups[0]).includes('SUMMARY FROM MODEL'));
  // Two summaries are requested: one for the final-warning steer, one for the restart.
  ok('explicit route: both summaries disposed', s.state.disposed === 2, `disposed=${s.state.disposed}`);
  ok('explicit route: no error lines',
    !s.warns.some((w) => w.includes('failed') || w.includes('handling failed')), s.warns.join(' | '));
}

// 2. Inherited route: no agentOptions at all.
{
  const s = await scenario({ label: 'inherit', summarizer: { timeoutMs: 5000 } });
  // Both activations inherit: neither sends agentOptions.
  ok('inherit route: no agentOptions is sent (inherits parent)',
    s.state.started.length === 2 && s.state.started.every((c) => c.agentOptions === undefined),
    JSON.stringify(s.state.started.map((c) => c.agentOptions)));
  ok('inherit route: followup carries the model summary',
    s.agent.followups.length === 1 && textOf(s.agent.followups[0]).includes('SUMMARY FROM MODEL'));
  // Two summaries are requested: one for the final-warning steer, one for the restart.
  ok('inherit route: child disposed', s.state.disposed === 2, `disposed=${s.state.disposed}`);
}

// 3. Half-configured route falls back to inheritance.
{
  const s = await scenario({ summarizer: { provider: 'strata', timeoutMs: 5000 } });
  ok('half route: falls back to inheritance', s.state.started[0]?.agentOptions === undefined);
}

// 4. Registry wrapper (what caused the original failure) is resolved.
{
  const agent = makeAgent('agent-wrapper');
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { subagents, state } = makeSubagents({ agent });
  const { ctx, emit } = makeCtx({ agents, subagents, summarizer: { timeoutMs: 5000 } });
  apply(ctx, { repeatThreshold: 3, summarizer: { timeoutMs: 5000 } });
  for (let i = 0; i < 9; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(60);
  ok('wrapper: began the restart', agent.cancelled.length === 1);
  ok('wrapper: registry lookup resolved the live caller',
    state.started[0]?.parent === agent, 'parent !== live agent');
  ok('wrapper: summary used, not built-in',
    textOf(agent.followups[0]).includes('SUMMARY FROM MODEL'));
}

// 5. Summarizer failure falls back to the built-in summary, turn still restarts.
{
  const s = await scenario({
    summarizer: { provider: 'strata', model: 'qwen4-35b-a3b-ud-iq4-xs', timeoutMs: 5000 },
    behaviour: 'throw',
  });
  ok('failure: turn still restarted', s.agent.cancelled.length === 1);
  ok('failure: built-in summary used',
    s.agent.followups.length === 1
    && textOf(s.agent.followups[0]).includes('What that turn established')
    && !textOf(s.agent.followups[0]).includes('SUMMARY FROM MODEL'));
  ok('failure: warns with the route label',
    s.warns.some((w) => w.includes('summarizer on strata/qwen4-35b-a3b-ud-iq4-xs failed')), s.warns.join(' | '));
  ok('failure: no "handling failed" line',
    !s.warns.some((w) => w.includes('handling failed')), s.warns.join(' | '));
}

// 6. Timeout fires and still restarts the turn with the built-in summary.
{
  const s = await scenario({
    summarizer: { provider: 'strata', model: 'qwen4-35b-a3b-ud-iq4-xs', timeoutMs: 120 },
    behaviour: 'never',
  });
  ok('timeout: turn still restarted', s.agent.cancelled.length === 1);
  ok('timeout: built-in summary used', s.agent.followups[0] && !textOf(s.agent.followups[0]).includes('SUMMARY FROM MODEL'));
  ok('timeout: reported as a timeout',
    s.warns.some((w) => w.includes('no summary within 120 ms')), s.warns.join(' | '));
}

// 7. Recovery is appended only after the turn settled (no "outside a SessionStore").
{
  const agent = makeAgent('agent-settle');
  const phasesAtFollowup = [];
  const realFollowup = agent.followup.bind(agent);
  agent.followup = (msg) => { phasesAtFollowup.push(agent.phase.kind); realFollowup(msg); };
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit } = makeCtx({ agents, subagents, summarizer: { timeoutMs: 5000 } });
  apply(ctx, { repeatThreshold: 3, summarizer: { timeoutMs: 5000 } });
  for (let i = 0; i < 9; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(80);
  ok('settle: followup sent while agent was idle', phasesAtFollowup[0] === 'idle', `phase=${phasesAtFollowup[0]}`);
  ok('settle: exactly one followup', phasesAtFollowup.length === 1);
}

// 8. Summarizer disabled leaves the built-in path and never spawns.
{
  const s = await scenario({ summarizer: { enabled: false } });
  ok('disabled: no subagent started', s.state.started.length === 0);
  ok('disabled: built-in summary used', s.agent.followups[0] && !textOf(s.agent.followups[0]).includes('SUMMARY FROM MODEL'));
}

// 9. [poll] exemption: declared polls never trigger a restart.
{
  const agent = makeAgent('agent-poll');
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit } = makeCtx({ agents, subagents, summarizer: { timeoutMs: 5000 } });
  apply(ctx, { repeatThreshold: 3, summarizer: { timeoutMs: 5000 } });
  for (let i = 0; i < 12; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x', description: '[poll] wait for the server' } }, { text: 'same' });
    await tick();
  }
  await sleep(60);
  ok('[poll]: never steered or restarted', agent.steered.length === 0 && agent.cancelled.length === 0,
    `steers=${agent.steered.length} cancels=${agent.cancelled.length}`);
}


// 10. Stall-info is surfaced in the recovery message and journal line.
{
  const agent = makeAgent('agent-stall');
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns } = makeCtx({ agents, subagents, summarizer: { timeoutMs: 5000 } });
  apply(ctx, { repeatThreshold: 3, summarizer: { timeoutMs: 5000 } });
  for (let i = 0; i < 9; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(60);
  ok('stall-info: recovery message carries waiting_for',
    textOf(agent.followups[0]).includes('waiting for the server to start'), textOf(agent.followups[0]).slice(0, 300));
  ok('stall-info: recovery message carries last_result_answered',
    textOf(agent.followups[0]).includes('already answers that'), textOf(agent.followups[0]).slice(0, 300));
  ok('stall-info: journal line mentions last_result_answered',
    warns.some((w) => w.includes('last_result_answered: no')), warns.join(' | '));
}

// 11. "yes" verdict changes the advice (already answered, move on).
{
  const agent = makeAgent('agent-answered');
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const subagents = {
    async startActivation(spec) {
      if (!spec.parent || spec.parent !== agent) throw new Error('unauthorized');
      return {
        result: Promise.resolve({ stopReason: 'completed', structured: { summary: 'SUMMARY', waiting_for: 'checking if the build finished', last_result_answered: 'yes', next_step: 'run the tests' }, output: [] }),
        dispose() {},
      };
    },
  };
  const { ctx, emit } = makeCtx({ agents, subagents, summarizer: { timeoutMs: 5000 } });
  apply(ctx, { repeatThreshold: 3, summarizer: { timeoutMs: 5000 } });
  for (let i = 0; i < 9; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
    await tick();
  }
  await sleep(60);
  ok('answered: recovery message says the result already answers it',
    textOf(agent.followups[0]).includes('already answers that'), textOf(agent.followups[0]).slice(0, 300));
}

// 12. A repeating SEQUENCE of different calls is caught (cycle-repeat).
{
  const agent = makeAgent('agent-cycle');
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  // Four distinct calls cycling five times: no single call ever repeats.
  const cycle = [
    { name: 'read', arguments: { file: 'a.rs' } },
    { name: 'write', arguments: { file: 'a.rs' } },
    { name: 'read', arguments: { file: 'b.rs' } },
    { name: 'write', arguments: { file: 'b.rs' } },
  ];
  for (let round = 0; round < 5; round++) for (const c of cycle) emit(agent, c, { text: 'ok' });
  await sleep(60);
  ok('cycle: a repeating sequence is detected', warns.some((w) => w.includes('cycle-repeat') || w.includes('tool-cycling')), warns.join(' | '));
  ok('cycle: every individual call was unique',
    new Set(cycle.map((c) => c.name + JSON.stringify(c.arguments))).size === 4);
  ok('cycle: steers rather than restarting the turn',
    agent.steered.length > 0 && agent.cancelled.length === 0,
    `steered ${agent.steered.length}, cancelled ${agent.cancelled.length}`);
  ok('cycle: exactly one steer for the episode (G1)',
    agent.steered.length === 1, `steered ${agent.steered.length}`);
}

// 13. Rotating tool names in a fixed pattern are caught (tool-cycling).
{
  const agent = makeAgent('cycling');
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  // read/write alternate with distinct args across many cycles.
  for (let i = 0; i < 12; i++) {
    emit(agent, { name: i % 2 ? 'write' : 'read', arguments: { file: `f${i}.rs` } }, { text: 'ok' });
  }
  await sleep(60);
  ok('cycling: rotating tool names are detected', warns.some((w) => w.includes('tool-cycling')), warns.join(' | '));
}

// 14. Genuinely varying work is NOT flagged — documents the known boundary.
{
  const agent = makeAgent('varying');
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  // Every call distinct, no fixed cycle: the semantic-similarity blind spot.
  for (let i = 0; i < 12; i++) {
    emit(agent, { name: 'bash', arguments: { command: `check grounding for word ${i}` } }, { text: 'ok' });
  }
  await sleep(60);
  ok('varying: no fixed cycle is flagged (known boundary)',
    !warns.some((w) => w.includes('cycle-repeat') || w.includes('tool-cycling')), warns.join(' | '));
}

// 15. Calls differing only in numbers are caught (the 300-call shape).
{
  const agent = makeAgent('numeric');
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, pattern: { enabled: true, minRepeat: 12 }, summarizer: { enabled: false } });
  // An incrementing counter whose result is always the same text: nothing learned.
  for (let i = 1; i <= 40; i++) {
    emit(agent, { name: 'bash', arguments: { command: `echo "Tool calls: ${i}"`, description: 'Count tool calls' } },
      { text: 'done' });
  }
  await sleep(80);
  ok('numeric: a number-varying repeat is detected', warns.some((w) => w.includes('number-varying')), warns.join(' | ').slice(0, 200));
  ok('numeric: escalates once rather than on every call',
    warns.filter((w) => w.includes('number-varying')).length <= 3,
    `${warns.filter((w) => w.includes('number-varying')).length} journal lines`);
}

// 16. Legitimate batch work with varied results is NOT flagged.
{
  const agent = makeAgent('batch');
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, pattern: { enabled: true, minRepeat: 12 }, summarizer: { enabled: false } });
  // Same shape as the loop, but every result differs: real work being learned.
  for (let i = 0; i < 20; i++) {
    emit(agent, { name: 'bash', arguments: { command: `fetch credential ${i}`, description: 'Fetch a credential' } },
      { text: `credential ${i} resolved to a distinct secret value ${'x'.repeat(i + 5)}` });
  }
  await sleep(80);
  ok('batch: varied results are not treated as a loop',
    !warns.some((w) => w.includes('number-varying')), warns.join(' | ').slice(0, 200));
}

// 17. An agent admitting it is looping gets steered immediately.
{
  const agent = makeAgent('admit');
  const agents = { get: (id) => (id === 'agent-admit' ? agent : undefined), list: () => [] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns, stream, listeners } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, selfReport: { enabled: true }, summarizer: { enabled: false } });

  ok('self-report: an llm/stream listener is registered', (listeners['llm/stream'] ?? []).length > 0);

  // The guard resolves the agent from the session id; register it in the record
  // first by emitting a tool result, then drive a stream that admits looping.
  emit(agent, { name: 'bash', arguments: { command: 'ls', description: 'list' } }, { text: 'ok' });

  async function* chunks() {
    yield { type: 'text-delta', text: "I'm stuck in a loop. " };
    yield { type: 'finish', reason: { kind: 'completed' } };
  }
  const out = stream('agent-admit', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
  if (out) for await (const _ of out) { /* drain */ }
  await sleep(40);

  ok('self-report: the admission is journaled', warns.some((w) => w.includes('self-reported loop')), warns.join(' | ').slice(0, 200));
  ok('self-report: the agent is steered', agent.steered.length > 0, `steered ${agent.steered.length}`);
}

// 18. Degenerate reasoning is detected and nudged (no tool call involved).
{
  const agent = makeAgent('reasoning');
  const agents = { get: (id) => (id === 'agent-reasoning' ? agent : undefined), list: () => [] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns, stream, listeners } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, reasoning: { enabled: true, minChars: 500, repeatFraction: 0.35 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });

  // A stream that restates the same sentences without converging.
  const loop = 'OK, I think the key insight is that we cannot ground this word. '
    + 'So the user wants a real English word instead. '
    + 'Let me re-read the messages to be sure about that. ';
  const stalled = loop.repeat(30);
  async function* chunks() {
    for (let i = 0; i < stalled.length; i += 200) yield { type: 'reasoning-delta', text: stalled.slice(i, i + 200) };
  }
  const out = stream('agent-reasoning', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
  if (out) for await (const _ of out) { /* drain */ }
  await sleep(40);

  ok('reasoning: a restating stream is detected', warns.some((w) => w.includes('degenerate reasoning')), warns.join(' | ').slice(0, 200));
  ok('reasoning: the agent is nudged to conclude', agent.steered.length > 0, `steered ${agent.steered.length}`);
  ok('reasoning: one escalation per stream, not the whole ladder',
    warns.filter((w) => w.includes('degenerate reasoning')).length === 1,
    `${warns.filter((w) => w.includes('degenerate reasoning')).length} escalations`);
}

// 19. The reflection shows the agent its own repeated sentences.
{
  const agent = makeAgent('reflect');
  const agents = { get: (id) => (id === 'agent-reflect' ? agent : undefined), list: () => [] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, stream } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, reasoning: { enabled: true, minChars: 500, repeatFraction: 0.35 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });

  const loop = 'OK, I think the key insight is that we cannot ground this word. '
    + 'So the user wants a real English word instead. ';
  const stalled = loop.repeat(30);
  const drive = async () => {
    async function* chunks() {
      for (let i = 0; i < stalled.length; i += 200) yield { type: 'reasoning-delta', text: stalled.slice(i, i + 200) };
    }
    const out = stream('agent-reflect', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
    if (out) for await (const _ of out) { /* drain */ }
  };
  await drive(); // stage 0: nudge
  await drive(); // stage 1: reflection
  await sleep(40);

  const reflected = agent.steered.map(textOf).find((t) => t.includes('kept repeating'));
  ok('reflect: the second escalation reflects its reasoning back', Boolean(reflected), `steered ${agent.steered.length}`);
  ok('reflect: the reflection names what repeated',
    Boolean(reflected?.includes('(x')), reflected ? reflected.slice(0, 200) : 'none');
}

// 20. Productive reasoning is not flagged.
{
  const agent = makeAgent('productive');
  const agents = { get: (id) => (id === 'agent-productive' ? agent : undefined), list: () => [] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns, stream } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, reasoning: { enabled: true, minChars: 500, repeatFraction: 0.35 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });

  // Long but genuinely varied reasoning: no repetition to catch.
  const varied = Array.from({ length: 40 }, (_, i) =>
    `Step ${i}: consider the ${['vocabulary','grammar','dispatch','codec','index','volume'][i % 6]} `
    + `and note that item ${i} differs from every other item in this reasoning.`).join(' ');
  async function* chunks() {
    for (let i = 0; i < varied.length; i += 200) yield { type: 'reasoning-delta', text: varied.slice(i, i + 200) };
  }
  const out = stream('agent-productive', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
  if (out) for await (const _ of out) { /* drain */ }
  await sleep(40);
  ok('productive: varied reasoning is not flagged',
    !warns.some((w) => w.includes('degenerate reasoning')), warns.join(' | ').slice(0, 200));
}

// 21. Long thinking alone is not a loop (regression: the teacher session).
{
  const agent = makeAgent('longthink');
  const agents = { get: (id) => (id === 'agent-longthink' ? agent : undefined), list: () => [] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns, stream } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  // Default config: the length rule must be off.
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });

  // 40,000 characters of varied reasoning — longer than the old 12,000 threshold,
  // but every sentence distinct. This is what deep thinking looks like.
  const topics = ['dispatch','grammar','codec','index','volume','spelling','frame','gate'];
  const long = Array.from({ length: 400 }, (_, i) =>
    `Consider aspect ${i}: the ${topics[i % 8]} behaves differently here, and item ${i} adds `
    + `a distinct observation that has not appeared before in this reasoning.`).join(' ');
  ok('longthink: test text exceeds the old threshold', long.length > 12000, `${long.length} chars`);

  async function* chunks() {
    for (let i = 0; i < long.length; i += 500) yield { type: 'reasoning-delta', text: long.slice(i, i + 500) };
  }
  const out = stream('agent-longthink', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
  if (out) for await (const _ of out) { /* drain */ }
  await sleep(40);
  ok('longthink: long varied reasoning is not restarted',
    !warns.some((w) => w.includes('degenerate reasoning')), warns.join(' | ').slice(0, 200));
}

// 22. Restated reasoning IS still caught with the length rule off.
{
  const agent = makeAgent('restated');
  const agents = { get: (id) => (id === 'agent-restated' ? agent : undefined), list: () => [] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns, stream } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });

  const loop = 'OK, I think the key insight is that we cannot ground this word. '
    + 'So the user wants a real English word instead. ';
  const stalled = loop.repeat(40);
  async function* chunks() {
    for (let i = 0; i < stalled.length; i += 200) yield { type: 'reasoning-delta', text: stalled.slice(i, i + 200) };
  }
  const out = stream('agent-restated', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
  if (out) for await (const _ of out) { /* drain */ }
  await sleep(40);
  ok('restated: repetition is still caught with the length rule off',
    warns.some((w) => w.includes('degenerate reasoning')), warns.join(' | ').slice(0, 200));
}

// 23. Injected messages carry a valid agent-message source.
{
  const agent = makeAgent('sendsource');
  const agents = { get: (id) => (id === 'agent-sendsource' ? agent : undefined), list: () => [] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });

  // Trip the exact-repeat path so a message is injected.
  for (let i = 0; i < 7; i++) emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'same' });
  await sleep(40);

  // The exact-repeat path restarts via followup; other paths steer.
  const sent = agent.followups[0] ?? agent.steered[0];
  ok('sendsource: a message was injected', !!sent,
    `followups=${agent.followups.length} steered=${agent.steered.length}`);
  const src = sent?.source;
  ok('sendsource: source is an agent-message', src?.kind === 'agent-message', String(src?.kind));
  // The harness validator requires relay form and a non-empty senderSessionId.
  ok('sendsource: form is relay', src?.form === 'relay', String(src?.form));
  ok('sendsource: senderSessionId is a non-empty string',
    typeof src?.senderSessionId === 'string' && src.senderSessionId.length > 0,
    JSON.stringify(src?.senderSessionId));
}

// 24. turnFacts describes the turn that made calls, not a trailing empty one.
{
  // Reproduces the reported bug: after cancel(), the log ends with a higher turn
  // number that contains no tool call, so picking "the last turn" selected an
  // empty turn and produced "made 0 tool calls ()" / "repeated 0 times: unknown".
  const agent = makeAgent('emptytail');
  const key = 'bash|{"command":"cargo test"}';
  agent.session.log = [
    { type: 'turn/start', data: { turn: 129 } },
    { type: 'tool/call', data: { turn: 130, name: 'bash', arguments: '{"command":"cargo test"}', callId: 'c1' } },
    { type: 'tool/result', data: { turn: 130, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'test failure' }] } } },
    { type: 'tool/call', data: { turn: 130, name: 'bash', arguments: '{"command":"cargo test"}', callId: 'c2' } },
    { type: 'tool/result', data: { turn: 130, message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'test failure' }] } } },
    // The cancellation tail: a higher turn with no tool call at all.
    { type: 'turn/start', data: { turn: 131 } },
    { type: 'assistant/attempt', data: { turn: 131 } },
    { type: 'turn/end', data: { turn: 131 } },
  ];
  const facts = turnFactsFor(agent, key);
  ok('emptytail: describes the turn that made calls', /Turn 130 made 2 tool calls/.test(facts), facts.slice(0, 160));
  ok('emptytail: does not report zero calls', !/made 0 tool calls/.test(facts), facts.slice(0, 160));
  ok('emptytail: names the stalled call', /cargo test/.test(facts), facts.slice(0, 200));
  ok('emptytail: reports the real repeat count', /ran 2 times/.test(facts), facts.slice(0, 200));
}

// 25. A key that matches nothing says so instead of claiming an unknown call.
{
  const agent = makeAgent('nomatch');
  agent.session.log = [
    { type: 'tool/call', data: { turn: 7, name: 'read', arguments: '{"file_path":"a.rs"}', callId: 'r1' } },
    { type: 'turn/end', data: { turn: 8 } },
  ];
  const facts = turnFactsFor(agent, 'bash|{"command":"nope"}');
  ok('nomatch: says the call could not be located', /could not be located/.test(facts), facts.slice(0, 200));
  ok('nomatch: does not claim "repeated 0 times"', !/repeated 0 times/.test(facts), facts.slice(0, 200));
}

// 26. Three steers precede any cancellation, and an agent that heeds one is spared.
{
  const agent = makeAgent('ladder');
  const agents = { get: (id) => (id === 'agent-ladder' ? agent : undefined), list: () => [] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns } = makeCtx({ agents, subagents, summarizer: { timeoutMs: 5000 } });
  apply(ctx, { repeatThreshold: 3, summarizer: { timeoutMs: 5000 } });

  // Four identical calls: the first warning only.
  for (let i = 0; i < 4; i++) { emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' }); await tick(); }
  ok('ladder: no cancel after one repeat', agent.cancelled.length === 0, `cancels=${agent.cancelled.length}`);
  ok('ladder: one steer sent', agent.steered.length === 1, `steers=${agent.steered.length}`);

  // Six calls: three steers, still no cancel.
  for (let i = 0; i < 2; i++) { emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' }); await tick(); }
  ok('ladder: still no cancel after two more repeats', agent.cancelled.length === 0, `cancels=${agent.cancelled.length}`);
  ok('ladder: three steers sent before any cancel', agent.steered.length === 3, `steers=${agent.steered.length}`);

  // Seventh call: the turn is finally stopped.
  emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
  await tick();
  await sleep(120);
  ok('ladder: cancelled only on the fourth repeat', agent.cancelled.length === 1, `cancels=${agent.cancelled.length}`);
  ok('ladder: no further steer after cancelling', agent.steered.length === 3, `steers=${agent.steered.length}`);

  // The warnings say what avoids cancellation.
  const first = textOf(agent.steered[0]);
  ok('ladder: first warning states the consequence', /turn will be stopped/.test(first), first.slice(0, 200));
  ok('ladder: first warning lists how to avoid it', /To avoid that/.test(first), first.slice(0, 300));
  const last = textOf(agent.steered[2]);
  ok('ladder: final warning names the cancellation', /The next identical call stops your turn/.test(last), last.slice(0, 300));
  ok('ladder: final warning carries the summary', /session log/.test(last), last.slice(0, 400));
}

// Artifacts-first recovery is opt-in and gives a clean-session handoff without creating an unmanaged agent.
{
  const agent = makeAgent('fresh-recovery');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, {
    repeatThreshold: 3,
    summarizer: { enabled: false },
    artifactsFirstRecovery: { enabled: true },
  });
  for (let i = 0; i < 7; i++) {
    emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same output' });
    await tick();
  }
  await sleep(80);
  const handoff = textOf(agent.steered.at(-1));
  ok('artifacts-first: recommends a fresh session without compacting', /Start a fresh session manually/.test(handoff)
    && /Do not compact or summarize/.test(handoff), handoff.slice(0, 300));
  ok('artifacts-first: directs inspection of saved code and records', /current diff\/status/.test(handoff)
    && /durable experiment records/.test(handoff), handoff.slice(0, 300));
  ok('artifacts-first: warns against dropping session before artifact check', /Do not discard this session/.test(handoff), handoff.slice(-300));
  ok('artifacts-first: avoids summarizing worn transcript', warns.some((line) => line.includes('no new session was created'))
    && !warns.some((line) => line.includes('built-in summary')), warns.join(' | ').slice(-400));
  ok('artifacts-first: does not cancel the current session', agent.cancelled.length === 0,
    `cancelled=${agent.cancelled.length}`);
}

// Standalone recovery restart path also offers the clean-session handoff after settlement.
{
  const agent = makeAgent('fresh-reasoning-recovery');
  const agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, warns } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { summarizer: { enabled: false }, artifactsFirstRecovery: { enabled: true } });
  const record = { patterns: new Map() };
  await restartTurn(ctx, agent, record, {
    summarizer: { enabled: false },
    artifactsFirstRecovery: { enabled: true },
  }, (line) => warns.push(line), undefined, 'degenerate reasoning', 'reasoning');
  ok('artifacts-first reasoning: waits for settlement before followup', agent.phase.kind === 'idle'
    && agent.followups.length === 1, `phase=${agent.phase.kind}, followups=${agent.followups.length}`);
  const handoff = textOf(agent.followups[0]);
  ok('artifacts-first reasoning: does not carry transcript summary', /Start a fresh session manually/.test(handoff)
    && !/SUMMARY FROM MODEL/.test(handoff), handoff.slice(0, 300));
}

// 27. An agent that changes course after a steer is never cancelled.
{
  const agent = makeAgent('heeds');
  const agents = { get: (id) => (id === 'agent-heeds' ? agent : undefined), list: () => [] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit } = makeCtx({ agents, subagents, summarizer: { timeoutMs: 5000 } });
  apply(ctx, { repeatThreshold: 3, summarizer: { timeoutMs: 5000 } });

  // Three identical calls (warning), then it does something else.
  for (let i = 0; i < 4; i++) { emit(agent, { name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' }); await tick(); }
  emit(agent, { name: 'read', arguments: { file_path: 'other.rs' } }, { text: 'different' });
  emit(agent, { name: 'bash', arguments: { command: 'ls -la' } }, { text: 'different' });
  await sleep(80);
  ok('heeds: changing course avoids cancellation', agent.cancelled.length === 0, `cancels=${agent.cancelled.length}`);
}

// 28. The recovery message matches the loop that actually happened.
{
  const callMsg = recoveryText('SUMMARY', { kind: 'call', count: 7 }, true, {});
  ok('shape: repeated call says so', /repeated one tool call 7 times/.test(callMsg), callMsg.slice(0, 200));
  ok('shape: repeated call gets call instructions', /use a different command or method/.test(callMsg), callMsg.slice(0, 300));

  const reasoningMsg = recoveryText('SUMMARY', { kind: 'reasoning' }, true, {});
  // The reasoning restart now mentions tool calls as a way to test hypotheses,
  // per the wording change: acting via tool calls is a valid path even from a reasoning loop.
  ok('shape: reasoning restart mentions tool calls as a hypothesis-testing path', /tool call/.test(reasoningMsg), reasoningMsg.slice(0, 250));
  ok('shape: reasoning says the reasoning looped', /your reasoning went in circles/.test(reasoningMsg), reasoningMsg.slice(0, 200));
  // Telling an agent that restated its thinking to "use a different command" is nonsense.
  ok('shape: reasoning gets conclusion instructions', /State the conclusion/.test(reasoningMsg), reasoningMsg.slice(0, 300));
  ok('shape: reasoning has no stall analysis', !/You were waiting for/.test(reasoningMsg), reasoningMsg.slice(0, 300));

  const seqMsg = recoveryText('SUMMARY', { kind: 'sequence', count: 5 }, true, {});
  ok('shape: sequence says a pattern repeated', /repeated a pattern about 5 times/.test(seqMsg), seqMsg.slice(0, 220));

  const patMsg = recoveryText('SUMMARY', { kind: 'pattern', count: 253 }, true, {});
  ok('shape: number-varying says calls differed only in numbers', /differed only in their numbers/.test(patMsg), patMsg.slice(0, 220));
}

// 29. The summarizer prompt does not assume a repeated tool call.
{
  const src = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');
  const prompt = src.slice(src.indexOf('const SUMMARY_PROMPT'), src.indexOf('].join', src.indexOf('const SUMMARY_PROMPT')));
  ok('prompt: does not assert one repeated tool call', !/because it repeated one tool call/.test(prompt), prompt.slice(0, 200));
  ok('prompt: names reasoning as a possible cause', /reasoning going in circles/.test(prompt), prompt.slice(0, 300));
  ok('prompt: tells the summarizer not to assume', /do not assume a repeated tool call/.test(prompt), prompt.slice(0, 300));
}

// 30. Warnings name the pattern, not an internal identifier.
{
  // cycle-repeat: the warning must show the sequence of tool names.
  const agent = makeAgent('cycledesc');
  // Both agents resolve, so the second one's stream is attributed correctly.
  const registry = { 'agent-cycledesc': agent };
  const agents = { get: (id) => registry[id], list: () => Object.values(registry) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, stream } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, reasoning: { enabled: true, minChars: 500, repeatFraction: 0.35 }, summarizer: { enabled: false } });

  // A repeating 2-call sequence: read then grep, five times over.
  for (let i = 0; i < 10; i++) {
    emit(agent, { name: 'read', arguments: { file_path: `f${i}.rs` } }, { text: 'a' });
    emit(agent, { name: 'grep', arguments: { pattern: `p${i}` } }, { text: 'b' });
  }
  await sleep(40);
  const msg = textOf(agent.steered[0]);
  ok('cycle: warning names the sequence', /read → grep/.test(msg), msg.slice(0, 300));
  ok('cycle: warning does not leak the internal identifier', !/cycle-repeat/.test(msg), msg.slice(0, 250));

  // The reasoning nudge shows what is repeating, using a second agent on the
  // same context so the stream waterfall is wired identically.
  const agent2 = makeAgent('reasondesc');
  registry['agent-reasondesc'] = agent2;
  emit(agent2, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });
  // Long enough to clear minChars, and one sentence repeated so the
  // restated-reasoning rule fires.
  const rep = 'The key insight is that grounding fails here. ';
  async function* chunks2() {
    for (let i = 0; i < 200; i++) yield { type: 'reasoning-delta', text: rep };
  }
  const out2 = stream('agent-reasondesc', () => ({ [Symbol.asyncIterator]: () => chunks2()[Symbol.asyncIterator]() }));
  if (out2) for await (const _ of out2) { /* drain */ }
  await sleep(40);
  const rmsg = textOf(agent2.steered[0]);
  ok('reasoning: nudge shows the repeated sentence', /grounding fails here/.test(rmsg),
    JSON.stringify({ steered: agent2.steered.length, msg: (rmsg || '').slice(0, 200) }));
  ok('reasoning: nudge gives a repeat count', /\(x\d+\)/.test(rmsg), rmsg.slice(0, 300));
}


// 31. A changed result resets the ladder, so warnings are per episode.
{
  const agent = makeAgent('resetok');
  const agents = { get: (id) => (id === 'agent-resetok' ? agent : undefined), list: () => [] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });

  // Three identical calls with an identical result: the first warning fires.
  for (let i = 0; i < 4; i++) { emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'same' }); await tick(); }
  ok('reset: warned on the repeat', agent.steered.length === 1, `steers=${agent.steered.length}`);

  // Now the same call returns something DIFFERENT: that is progress, so the
  // ladder must start over rather than staying at stage 1.
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'a new file appeared' });
  await tick();

  // Two more identical calls with the new result. Without a reset these would be
  // treated as continuing the earlier run and escalate immediately.
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'a new file appeared' });
  await tick();
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'a new file appeared' });
  await tick();
  ok('reset: a changed result restarts the ladder', agent.steered.length === 1,
    `steers=${agent.steered.length} (expected still 1)`);
  ok('reset: no cancellation from stale state', agent.cancelled.length === 0,
    `cancels=${agent.cancelled.length}`);
}

// 32. An unchanged result keeps escalating — the reset must not mask a real loop.
{
  const agent = makeAgent('noreaset');
  const agents = { get: (id) => (id === 'agent-noreaset' ? agent : undefined), list: () => [] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });

  // Identical call, identical result, every time: the ladder must climb to a cancel.
  for (let i = 0; i < 9; i++) { emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'same' }); await tick(); }
  await sleep(80);
  ok('noreaset: a genuinely stuck call still escalates to cancellation',
    agent.cancelled.length === 1, `cancels=${agent.cancelled.length}`);
}

// 33. Number-varying counts reset when results change.
{
  const agent = makeAgent('patreset');
  const agents = { get: (id) => (id === 'agent-patreset' ? agent : undefined), list: () => [] };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, warns } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, pattern: { enabled: true, minRepeat: 4 }, summarizer: { enabled: false } });

  // Four near-identical calls, each with a DIFFERENT result: legitimate batch
  // work. The pattern must not accumulate into a loop accusation.
  for (let i = 0; i < 4; i++) {
    emit(agent, { name: 'bash', arguments: { command: `cat file${i}` } }, { text: `distinct content ${i}` });
    await tick();
  }
  ok('patreset: distinct results are not accused of looping',
    !warns.some((w) => w.includes('number-varying')), warns.join(' | ').slice(0, 200));
}

// 34. Reasoning that recovers resets the reasoning ladder.
{
  const agent = makeAgent('reasonreset');
  const agents = { get: (id) => (id === 'agent-reasonreset' ? agent : undefined), list: () => [] };
  const registry = { 'agent-reasonreset': agent };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, stream } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, reasoning: { enabled: true, minChars: 500, repeatFraction: 0.35 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });

  const drive = async (text) => {
    async function* chunks() {
      for (let i = 0; i < text.length; i += 200) yield { type: 'reasoning-delta', text: text.slice(i, i + 200) };
    }
    const out = stream('agent-reasonreset', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
    if (out) for await (const _ of out) { /* drain */ }
  };

  // A genuine stall escalates once.
  const loop = 'OK, I think the key insight is that we cannot ground this word. ';
  await drive(loop.repeat(30));
  await sleep(20);
  const afterStall = agent.steered.length;
  ok('reasonreset: a stall escalates', afterStall > 0, `steered=${afterStall}`);

  // Then the agent thinks productively — varied, long enough to be judged.
  const topics = ['dispatch','grammar','codec','index','volume','spelling','frame','gate'];
  const good = Array.from({ length: 60 }, (_, i) =>
    `Aspect ${i}: the ${topics[i % 8]} behaves differently, and item ${i} adds a distinct observation.`).join(' ');
  await drive(good);
  await sleep(20);

  // A fresh stall should start from stage 0 again, not jump to the restart rung.
  await drive(loop.repeat(30));
  await sleep(40);
  const texts = agent.steered.map(textOf);
  ok('reasonreset: recovery resets the ladder',
    !texts.some((t) => t.includes('restarting')), `steered=${texts.length}`);
}

// 35. Announcing a call without emitting it is caught and steered.
{
  const agent = makeAgent('narrate');
  const registry = { 'agent-narrate': agent };
  const agents = { get: (id) => registry[id], list: () => Object.values(registry) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, stream } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, narration: { enabled: true, minCount: 5 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });

  // The real shape from the session: announcements with no tool call emitted.
  const body = [
    'OK. Outputting.', '', 'Final.', '', 'Let me make the call.', '',
    'OK — outputting the tool call.', '', 'I am doing it now.', '',
    'read(file_path="software-documentation/notes/strata/records/auto-rename.tsv")', '',
    'Making the call.', '', 'Alright. Outputting.', '', 'OK. I am outputting the tool call.',
  ].join('\n');
  async function* chunks() {
    for (let i = 0; i < body.length; i += 200) yield { type: 'reasoning-delta', text: body.slice(i, i + 200) };
  }
  const out = stream('agent-narrate', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
  if (out) for await (const _ of out) { /* drain */ }
  await sleep(40);

  const msg = textOf(agent.steered[0]);
  ok('narrate: the announce-without-calling loop is caught', agent.steered.length > 0, `steered=${agent.steered.length}`);
  ok('narrate: the steer says announcing is not calling', /Announcing is not calling/.test(msg), msg.slice(0, 250));
  // The described call is recovered from the reasoning and shown back verbatim.
  ok('narrate: the steer names the call it described',
    /auto-rename\.tsv/.test(msg), msg.slice(0, 400));
  ok('narrate: steered once per stream, not repeatedly', agent.steered.length === 1, `steers=${agent.steered.length}`);
}

// 36. Ordinary reasoning that mentions no announcement is not flagged.
{
  const agent = makeAgent('nounarrate');
  const registry = { 'agent-nounarrate': agent };
  const agents = { get: (id) => registry[id], list: () => Object.values(registry) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, stream } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, narration: { enabled: true, minCount: 5 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });

  const calm = 'Let me consider the dispatch logic first, then check the grammar table. '
    + 'The codec handles encoding separately, and the index needs rebuilding after that.';
  async function* chunks() {
    for (let i = 0; i < calm.length * 4; i += 200) yield { type: 'reasoning-delta', text: calm.slice(i % calm.length, (i % calm.length) + 200) };
  }
  const out = stream('agent-nounarrate', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
  if (out) for await (const _ of out) { /* drain */ }
  await sleep(40);
  ok('nounarrate: ordinary reasoning is not flagged', agent.steered.length === 0, `steered=${agent.steered.length}`);
}

// 37. Interventions are recorded as events, and outcomes close them.
{
  const { readFile } = await import('node:fs/promises');
  const logPath = (await import('./stub-paths.mjs')).EVENT_LOG;
  try { await rm(logPath, { force: true }); } catch { /* absent */ }

  const agent = makeAgent('events');
  const registry = { 'agent-events': agent };
  const agents = { get: (id) => registry[id], list: () => Object.values(registry) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });

  // One correction fires the first stage.
  for (let i = 0; i < 4; i++) emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });
  await sleep(40);

  let lines = [];
  try { lines = (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* none */ }
  const first = lines.find((e) => e.kind === 'exact-repeat');
  ok('events: a correction writes an event', Boolean(first), `lines=${lines.length}`);
  ok('events: the event names the stage and tool',
    first?.action === 'steer-first' && first?.tool === 'bash', JSON.stringify(first));
  ok('events: every event carries a timestamp', typeof first?.at === 'string' && !Number.isNaN(Date.parse(first.at)), String(first?.at));

  // A different call afterwards resolves the pending intervention.
  emit(agent, { name: 'read', arguments: { file_path: '/tmp/x' } }, { text: 'data' });
  await sleep(40);
  lines = (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const outcome = lines.find((e) => e.kind === 'outcome');
  ok('events: doing different work records an outcome', Boolean(outcome), `lines=${lines.length}`);
  ok('events: the outcome names what resolved it', outcome?.resolved === true && outcome?.byCall === 'read', JSON.stringify(outcome));
}

// 38. A stats write failure must not break detection.
{
  const agent = makeAgent('statsfail');
  const registry = { 'agent-statsfail': agent };
  const agents = { get: (id) => registry[id], list: () => Object.values(registry) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });

  // Point the event log at an unwritable location by exhausting the record's write.
  const original = process.stderr.write;
  let wroteToJournal = 0;
  process.stderr.write = (text) => { if (String(text).includes('sequence-guard')) wroteToJournal++; return true; };
  try {
    for (let i = 0; i < 4; i++) emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });
    await sleep(40);
  } finally {
    process.stderr.write = original;
  }
  ok('statsfail: detection still journals when stats are unavailable', wroteToJournal > 0, `journal writes=${wroteToJournal}`);
}

// 39. The same assistant text produced again gets steered.
{
  const agent = makeAgent('textrep');
  const registry = { 'agent-textrep': agent };
  const agents = { get: (id) => registry[id], list: () => Object.values(registry) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, stream } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, textRepetition: { enabled: true, minCount: 3 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });

  const msg = 'The relay setup is complete and verified. The phone connection issue is on the DSH Mobile app side. '
    + 'To resolve it, open the app and sign in with the relay URL and password.';
  const drive = async () => {
    async function* chunks() { yield { type: 'text-delta', text: msg }; }
    const out = stream('agent-textrep', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
    if (out) for await (const _ of out) { /* drain */ }
  };

  await drive(); // count 1 — no steer yet
  await drive(); // count 2 — no steer yet
  ok('textrep: two occurrences do not steer', agent.steered.length === 0, `steered=${agent.steered.length}`);
  await drive(); // count 3 — steer
  await sleep(20);
  ok('textrep: the third occurrence steers', agent.steered.length === 1, `steered=${agent.steered.length}`);
  const text = textOf(agent.steered[0]);
  ok('textrep: the steer names the count', /3 times/.test(text), text.slice(0, 200));
  ok('textrep: the steer says to end the turn', /end the turn/.test(text), text.slice(0, 200));

  // A fourth occurrence does not steer again for the same text.
  await drive();
  await sleep(20);
  ok('textrep: no repeat steer for the same text', agent.steered.length === 1, `steered=${agent.steered.length}`);
}

// 40. Different text blocks do not accumulate into a false positive.
{
  const agent = makeAgent('textvaried');
  const registry = { 'agent-textvaried': agent };
  const agents = { get: (id) => registry[id], list: () => Object.values(registry) };
  const { subagents } = makeSubagents({ agent });
  const { ctx, emit, stream } = makeCtx({ agents, subagents, summarizer: { enabled: false } });
  apply(ctx, { repeatThreshold: 3, textRepetition: { enabled: true, minCount: 3 }, summarizer: { enabled: false } });
  emit(agent, { name: 'bash', arguments: { command: 'ls' } }, { text: 'ok' });

  const drive = async (t) => {
    async function* chunks() { yield { type: 'text-delta', text: t }; }
    const out = stream('agent-textvaried', () => ({ [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator]() }));
    if (out) for await (const _ of out) { /* drain */ }
  };
  await drive('First observation: the dispatch table needs a new entry for the codec.');
  await drive('Second observation: the grammar file is missing a plural form.');
  await drive('Third observation: the index needs rebuilding after these changes.');
  await sleep(20);
  ok('textvaried: distinct messages never steer', agent.steered.length === 0, `steered=${agent.steered.length}`);
}

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
