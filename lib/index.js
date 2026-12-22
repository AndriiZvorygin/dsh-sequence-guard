/**
 * Sequence Loop Guard
 *
 * Watches the tool results of every agent and recovers it from repetitive
 * call patterns without ending its work. Nothing here closes a session.
 *
 * An exact repeat that was not declared with `[poll]` is handled in stages:
 *   1. a short correction is steered into the next step;
 *   2. if the repeat continues, a firmer correction is steered;
 *   3. if it still continues, the turn is aborted and immediately restarted
 *      with a recovery message. That message carries a summary of what the
 *      turn established, written by a subagent on the configured model when
 *      one is set and available, otherwise by the built-in template.
 * After the restart the exact call that caused it is refused by a tool guard
 * for a while, which forces a different command without stopping the agent.
 * An opt-in artifacts-first mode instead advises creating a clean session in
 * the same workspace; it never creates that session or changes the default.
 *
 * A call whose `description` contains `[poll]` is intentional waiting: it is
 * left alone, and only gets one notice after `maxPolls` repeats.
 *
 * Hooks: `tools/result` is a plain emit observer (exec, result). Agent calls
 * are `steer(message)`, `cancel(cause, { keepInbox })` and `followup(message)`;
 * `followup` queues a message for the next turn and wakes the driver. The
 * summarizer is started through `subagents.startActivation` with
 * `delivery: "caller"`, the same call the workflow runtime makes, so its
 * result comes back here instead of being injected into the parent.
 */

import { appendFileSync } from 'node:fs';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';

let eventCounter = 0;

/**
 * Append one JSON line to the guard's event log.
 *
 * The journal already carries every detection, but reading statistics out of it
 * means parsing prose. This writes a machine-readable record beside it: which
 * detection fired, at what stage, whether the summarizer succeeded, and — the part
 * that matters for judging the guard — what happened next.
 *
 * Failures are silent by design: a stats write must never break detection.
 *
 * Every row written from here carries an opaque correlation id (`iv`) and the
 * session it belongs to (`session`), never user content. An outcome row carries
 * `oid` naming the intervention it closes and a `terminal` class:
 * 'recurrence' (the loop kept firing with the same key and unchanged result),
 * 'observed-change' (different work followed, or the same key with a new result).
 * An intervention that nothing was ever observed for is not written at all —
 * the stats reader reports it as `unknown` from the absence of an outcome.
 * @param event the record to append
 */
function recordEvent(event, record) {
  // The internal tracking fields (matchKey/matchKind/matchKeys/resultText) never
  // reach the journal: they carry call arguments and result text, which is user
  // content. Only the published shape is written.
  const { matchKey, matchKind, matchKeys, resultText, ...pub } = event;
  // Every row carries the session it belongs to. Only interventions carry an
  // `iv`; an outcome row references its intervention through `oid` instead.
  const row = { ...pub, session: pub.session ?? record?.sessionId };
  if (row.session === undefined) delete row.session;
  // Opaque and unique across process restarts: wall clock, pid, and a
  // per-process counter. A bare counter restarts at 1 and collides with the
  // previous process's rows in the same journal.
  if (pub.kind !== 'outcome') row.iv = `${Date.now()}-${process.pid}-${++eventCounter}`;
  try {
    const line = JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n';
    appendFileSync(dshHomePath('sequence-guard-events.jsonl'), line);
  } catch {
    // Statistics are optional; detection is not.
  }
  // Note the intervention so the next different call can be recorded as its
  // outcome. Only the most recent matters: if two fire in a row, the second
  // supersedes the first. An outcome event closes the pending one instead.
  // Detail rows — the restart/cancel companion, the announced-call steer, the
  // artifacts-first handoff — describe an intervention rather than being one:
  // they carry no loop handle and must not take the pending slot, or the row
  // they accompany could never be resolved.
  if (!record) return;
  if (pub.kind === 'outcome') {
    record.pending = undefined;
    return;
  }
  // The restart/cancel companion is a detail of the restart row, not an
  // intervention of its own: it must not take the pending slot, or the restart
  // row it accompanies could never be resolved.
  const isCompanion = pub.kind === 'restart' && pub.action === 'cancel';
  if (!isCompanion && (matchKey !== undefined || matchKind !== undefined || pub.loopKey !== undefined)) {
    record.pending = { kind: pub.kind, action: pub.action, loopKey: pub.loopKey,
      matchKind, matchKey, matchKeys, resultText, iv: row.iv };
  }
}

export const name = 'sequence-guard';
export const inject = ['tools'];

const SOURCE = { kind: 'sequence-guard' };
const POLL_TAG = /\[(poll|polling|wait|waiting)\]/i;
const LOG = '[sequence-guard]';
const BLOCK_FOR_CALLS = 40;
const SUMMARY_LIMIT = 2500;
const SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    waiting_for: {
      type: 'string',
      description: 'What the repeated call was trying to find out, in one sentence.',
    },
    last_result_answered: {
      type: 'string',
      enum: ['yes', 'no', 'unclear'],
      description: 'Whether the final result of that call already settles what it was waiting for.',
    },
    next_step: {
      type: 'string',
      description: 'One concrete action that is not the same call again.',
    },
  },
  required: ['summary'],
  additionalProperties: false,
};
const SUMMARY_PROMPT = [
  'You are writing a hand-off note for another AI agent whose turn was stopped by a loop guard.',
  'The facts below say what looped. It may have been one tool call repeated, a repeating sequence of',
  'calls, calls differing only in their numbers, or the agent\'s own reasoning going in circles without',
  'producing an answer. Describe whichever of these it actually was; do not assume a repeated tool call.',
  'Using only these facts, write a summary of at most 180 words, in plain prose addressed to that agent as "you".',
  'Structure the summary as a compact recovery handoff with these six bullets, in this order: Objective, Completed work, Files changed / artifacts, Verified results, Remaining blocker, Next executable action. Write "unknown" for any bullet the facts do not support; do not invent results.',
  'Then answer three questions about the repeated work:',
  '- waiting_for: what the repeated work was trying to find out, in one sentence;',
  '- last_result_answered: whether the final result already settles it ("yes", "no", or "unclear"); for a reasoning loop with no tool result, use "unclear";',
  '- next_step: one concrete action that is not the same thing again.',
  'Do not invent results. If the facts do not say, write that it is unknown or unclear.',
  '',
  'Facts:',
  '',
].join('\n');

function normalizeArgs(args) {
  if (typeof args === 'string') return args.slice(0, 400);
  if (args === null || args === undefined) return '';
  try {
    return JSON.stringify(args).slice(0, 400);
  } catch {
    return String(args).slice(0, 400);
  }
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/** The tag is looked up in `description` first, then anywhere in the arguments. */
function declaresPolling(exec) {
  const description = exec?.arguments?.description;
  if (typeof description === 'string' && POLL_TAG.test(description)) return true;
  return POLL_TAG.test(normalizeArgs(exec?.arguments));
}

/**
 * Build an injected user message.
 *
 * The source is an `agent-message` in relay form with a sender session id, which
 * is what the harness expects for a message sent on the agent's behalf. Without
 * it the web UI falls back to its generic "Execution requested" label; with it
 * the turn reads as a task message from the session itself, which is accurate —
 * the guard runs inside that session.
 * @param text the message body
 * @param summary short journal summary for the inbox entry
 * @param senderSessionId the session the message originates from
 */
function message(text, summary, senderSessionId) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: senderSessionId
      ? { kind: 'agent-message', form: 'relay', senderSessionId, summary }
      : { ...SOURCE, form: 'notice', summary },
  });
}

/** Resolve the session id to attribute an injected message to. */
function senderOf(agent) {
  return agent?.session?.id ?? undefined;
}

function keyOf(name, args) {
  return `${name}|${normalizeArgs(args)}`;
}

/**
 * A coarser key for calls that differ only in their numbers. `echo "count: 47"`
 * and `echo "count: 48"` are the same call as far as a loop is concerned, but
 * exact matching sees two different strings. Digits collapse to `#`, and runs of
 * whitespace collapse too so re-indentation does not hide a repeat.
 * @param name the tool name
 * @param args the raw argument string or object
 * @returns the normalized key
 */
function patternKeyOf(name, args) {
  return `${name}|${normalizeArgs(args).replace(/\d+/g, '#').replace(/\s+/g, ' ').trim()}`;
}

/**
 * Phrases an agent uses when it notices it is going in circles. Matching is on
 * the assistant's own text and reasoning, so a model that can see its own state
 * gets helped before the call counter would have caught it.
 */
const LOOP_ADMISSIONS = [
  /i(?:'|\u2019)m (?:stuck|looping|going in circles|spinning)/i,
  /\b(?:caught|trapped) in a loop\b/i,
  /\brepeating myself\b/i,
  /\bsame (?:thing|call|command|approach) (?:over and over|again and again)\b/i,
  /\bi(?:'|\u2019)ve (?:been )?going in circles\b/i,
];

/**
 * Phrases that announce an imminent tool call without making it.
 *
 * This is a distinct failure from every other shape the guard detects: the model
 * deliberates about calling, says it will, and never emits the call. No tool
 * result arrives, so nothing reaches the call counter, and the text does not
 * repeat verbatim — each announcement is rephrased. Measured in one session: 197
 * reasoning blocks with five or more such announcements, one reaching 48,268
 * characters across 21 of them, each ending mid-intent rather than on a result.
 */
const CALL_NARRATIONS = [
  /\bhere (?:it is|goes)\b/i,
  /\bmaking the (?:tool )?call\b/i,
  /\boutputting(?: the tool call)?\b/i,
  /\bi(?:'|\u2019)m (?:going to |about to )?(?:make|emit|output|run) the (?:tool )?call\b/i,
  /\blet me (?:make|do|run|emit|output) (?:it|the call|the tool call)\b/i,
  /\bfinal\.?\s*$/im,
];

/**
 * Count announcement phrases in a text.
 * @param text the reasoning or message to inspect
 * @returns how many announcements it contains
 */
function narrationCount(text) {
  let count = 0;
  for (const pattern of CALL_NARRATIONS) {
    const matches = String(text ?? '').match(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`));
    if (matches) count += matches.length;
  }
  return count;
}

/**
 * The tool call a text describes but never emits.
 *
 * Models in this state often write the call out in prose before failing to make
 * it, so the intended call can be recovered from the reasoning itself and shown
 * back to the agent verbatim.
 * @param text the reasoning to search
 * @returns a one-line rendering of the described call, or undefined
 */
function announcedCall(text) {
  const src = String(text ?? '');
  // `read(file_path="x")`, `bash(command="y")` — the shapes models write out.
  const shaped = src.match(/\b(read|write|edit|bash|grep|glob|web_fetch|webFetch)\s*\(\s*[^)]{0,200}\)/i);
  if (shaped) return shaped[0].replace(/\s+/g, ' ').trim().slice(0, 200);
  // A bare path or command on its own line after an announcement.
  const bare = src.match(/(?:^|\n)\s*([~/\w.-]+\/[\w./-]+\.\w{1,6})\s*(?:\n|$)/);
  if (bare) return `read(file_path="${bare[1]}")`;
  return undefined;
}

/** Does this text admit to looping? @returns the matched phrase or undefined */
function loopAdmission(text) {
  for (const re of LOOP_ADMISSIONS) {
    const m = text.match(re);
    if (m) return m[0];
  }
  return undefined;
}

/**
 * A reasoning loop: the model deliberating in circles instead of acting.
 *
 * This is a different failure from a repeated tool call. The agent never calls a
 * tool, so nothing reaches `tools/result` and the call-pattern guard cannot see
 * it. What happens instead is that the thinking stream grows without converging:
 * the same conclusions restated, the same decision re-opened, "OK, I think I
 * understand now" appearing over and over. Observed in practice at 18,861 and
 * 25,705 characters of reasoning with no output.
 *
 * Detection is on the stream itself rather than across calls, because a single
 * call can contain the whole loop — that is the shape seen above.
 */

/** Longest repeated run of sentences, used to measure how much is spinning. */
function repeatedFraction(text) {
  const lines = text.split(/(?<=[.!?])\s+|\n+/).map((line) => line.trim()).filter((line) => line.length > 12);
  if (lines.length < 6) return 0;
  const counts = new Map();
  let repeatedChars = 0;
  for (const line of lines) {
    const seen = counts.get(line) ?? 0;
    counts.set(line, seen + 1);
    if (seen > 0) repeatedChars += line.length;
  }
  const total = lines.reduce((sum, line) => sum + line.length, 0);
  return total === 0 ? 0 : repeatedChars / total;
}

/**
 * Is this reasoning stream going in circles?
 * @param text the accumulated reasoning or text deltas
 * @param cfg the guard config
 * @returns a reason string, or undefined when the stream is making progress
 */
function degenerateReasoning(text, cfg) {
  const rule = cfg.reasoning;
  if (text.length < (rule?.minChars ?? 4000)) return undefined;
  // A high share of repeated sentences means the model is restating itself. This
  // is the only rule that distinguishes spinning from thinking hard, and it is
  // the one worth keeping: measured across a long teacher session it never
  // false-fired, while length alone did (see below).
  const fraction = repeatedFraction(text);
  if (fraction >= (rule?.repeatFraction ?? 0.35)) return 'restated reasoning';
  // Long reasoning with no output is NOT evidence of a loop on its own. A model
  // asked to reason deeply produces very long thinking as normal work: one
  // session measured a median block of 4,269 characters, p90 of 28,303 and a
  // maximum of 311,457, with 31% of blocks over the old 12,000 threshold. Acting
  // on length alone restarted a third of that session's turns and the agent
  // reported being unable to act at all. The rule is therefore off unless a
  // profile explicitly asks for it, and even then needs a high bar.
  if (rule?.silentChars && rule.silentEnabled === true && text.length >= rule.silentChars) {
    return 'reasoning-only';
  }
  return undefined;
}

function callLabel(name, args) {
  const a = parseArgs(args);
  const shown = typeof a?.description === 'string' && a.description.trim() ? a.description : (a?.command ?? normalizeArgs(args));
  return `${name} \u2014 ${String(shown).replace(/\s+/g, ' ').slice(0, 240)}`;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n');
}

/**
 * Repetitive patterns that are weaker evidence than an exact repeat:
 * 1. cycle-repeat: one subsequence of 2..5 calls appears `repeatThreshold` + 2
 *    times inside the window;
 * 2. tool-cycling: two or more tool names rotate in a fixed pattern for 4+
 *    full cycles.
 * These occur in legitimate exploration, so they only ever steer, once.
 */
/**
 * Calls that differ only in their numbers, repeated enough to be a loop.
 *
 * Exact matching misses `echo "Tool calls: N"` incremented 253 times: every call
 * is unique. Normalizing digits catches it, but naive normalization also matches
 * legitimate batch work — fetching 51 different credentials looks identical once
 * the values become `#`. So a pattern only counts when its results are also
 * alike: if the agent gets a different answer each time, the variety is real and
 * the calls are doing something. When every result is the same (or trivially
 * derived from the call itself), nothing is being learned and it is a loop.
 * @param record the agent's guard record
 * @param minRepeat how many near-identical calls before it counts
 * @returns the pattern key, or undefined
 */
function detectPattern(record, minRepeat) {
  for (const [key, count] of record.patterns) {
    if (count < minRepeat) continue;
    const results = record.patternResults.get(key);
    const distinct = results ? results.size : 0;
    // One distinct result across the whole pattern: nothing is being learned.
    if (distinct <= 1) return key;
    // Many calls but few distinct results means the answers barely vary — an
    // incrementing counter echoes its own input, which is the loop shape.
    const ratio = distinct / count;
    if (ratio <= 0.25 && count >= minRepeat * 2) return key;
  }
  return undefined;
}

function detectCycle(calls, repeatThreshold) {
  if (calls.length < 8) return null;
  const recent = calls.slice(-20);
  for (let len = 2; len <= 5; len++) {
    const counts = new Map();
    for (let i = 0; i + len <= recent.length; i++) {
      const key = recent.slice(i, i + len).map((c) => c.key).join('||');
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const [key, count] of counts) {
      if (count >= repeatThreshold + 2) {
        // Keep the calls themselves so the warning can name the sequence rather
        // than reporting an internal identifier like "cycle-repeat".
        const seq = key.split('||').map((k) => k.split('|')[0]);
        return { type: 'cycle-repeat', key: `cycle:${key}`, count, sequence: seq };
      }
    }
  }
  for (let len = 2; len <= 4; len++) {
    const names = recent.slice(0, len).map((c) => c.name);
    if (new Set(names).size < 2) continue;
    const pattern = names.join(',');
    let cycles = 1;
    for (let i = len; i + len <= recent.length; i += len) {
      if (recent.slice(i, i + len).map((c) => c.name).join(',') === pattern) cycles++;
      else break;
    }
    if (cycles >= 4) return { type: 'tool-cycling', key: `cycling:${pattern}`, cycles, sequence: names };
  }
  return null;
}

/**
 * Facts about the current turn, read from the session's own event log: the
 * tool counts, files read and changed, the agent's own notes, and the state
 * of the call that stalled it.
 * @returns the facts as text, or an empty string when the log cannot be read.
 */
/**
 * Exported for the test suite: the facts builder is pure and worth testing
 * directly, since a wrong turn selection produces a useless recovery message.
 */
/** Exported for tests: the recovery wording depends on the loop shape. */
export { recoveryText };

export function turnFacts(agent, stalledKey) {
  try {
    const log = agent?.session?.log;
    if (!Array.isArray(log) || log.length === 0) return '';
    // The turn to describe is the one that made the calls, not simply the highest
    // turn number in the log. This runs after `agent.cancel()`, which closes the
    // looped turn and may append a trailing event with a higher number — so
    // taking the last integer turn selects an empty turn and reports "made 0 tool
    // calls" with an unknown stalled call. Pick the highest turn that actually
    // contains a tool call, falling back to the last known turn when none do.
    let turn;
    let fallback;
    for (let i = log.length - 1; i >= 0; i--) {
      const data = log[i]?.data;
      if (!Number.isInteger(data?.turn)) continue;
      if (fallback === undefined) fallback = data.turn;
      if (log[i].type === 'tool/call') {
        turn = data.turn;
        break;
      }
    }
    if (turn === undefined) turn = fallback;
    if (turn === undefined) return '';

    const counts = new Map();
    const changed = new Set();
    const examined = new Set();
    const notes = [];
    const stalledCallIds = new Set();
    let stalledLabel = '';
    let stalledResult = '';
    // Distinct non-error results observed in the turn: what actually worked.
    const verified = [];
    const seenResults = new Set();
    // The original objective is the first user message anywhere in the log,
    // not necessarily in the selected turn.
    let objective = '';
    for (const event of log) {
      if (event?.data?.message?.role === 'user') {
        objective = textOf(event.data.message.content).trim().replace(/\s+/g, ' ').slice(0, 200);
        break;
      }
    }
    // Counted across the whole log rather than only the selected turn: the loop
    // may span a turn boundary, and the guard's own count is what matters here.
    let stalledCount = 0;
    for (const event of log) {
      const data = event?.data;
      if (data?.turn !== turn) continue;
      if (event.type === 'tool/call') {
        const args = parseArgs(data.arguments);
        counts.set(data.name, (counts.get(data.name) ?? 0) + 1);
        const path = typeof args?.file_path === 'string' ? args.file_path : undefined;
        if (data.name === 'write' || data.name === 'edit') {
          if (path) changed.add(path);
          for (const edit of Array.isArray(args?.edits) ? args.edits : []) {
            if (typeof edit?.file_path === 'string') changed.add(edit.file_path);
          }
        } else if ((data.name === 'read' || data.name === 'grep' || data.name === 'glob') && path) {
          examined.add(path);
        }
        if (stalledKey && keyOf(data.name, data.arguments) === stalledKey) {
          stalledLabel = callLabel(data.name, data.arguments);
          stalledCallIds.add(data.callId);
          stalledCount++;
        }
      } else if (event.type === 'tool/result' && data?.message?.role === 'tool') {
        if (stalledCallIds.has(data.message.toolCallId)) {
          stalledResult = textOf(data.message.content).trim().replace(/\s+/g, ' ').slice(0, 200);
        }
        const observed = textOf(data.message.content).trim().replace(/\s+/g, ' ').slice(0, 120);
        if (observed && !isErrorResult(observed) && !seenResults.has(observed) && verified.length < 3) {
          seenResults.add(observed);
          verified.push(observed);
        }
      } else if (event.type === 'assistant/message') {
        for (const block of data?.message?.content ?? []) {
          if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            notes.push(block.text.trim().replace(/\s+/g, ' ').slice(0, 220));
          }
        }
      }
    }

    const lines = [];
    const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
    const byTool = [...counts].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} ${n}`).join(', ');
    lines.push(`Turn ${turn} made ${total} tool calls (${byTool}).`);
    if (changed.size) lines.push(`Files changed: ${[...changed].slice(0, 12).join(', ')}${changed.size > 12 ? ', ...' : ''}`);
    if (examined.size) lines.push(`Files examined: ${[...examined].slice(0, 8).join(', ')}${examined.size > 8 ? ', ...' : ''}`);
    if (notes.length) {
      lines.push('The agent\'s own notes from that turn, oldest first:');
      for (const note of notes.slice(-6)) lines.push(`- "${note}"`);
    }
    if (stalledCount > 0) {
      lines.push(`The call that stalled the turn (${stalledLabel}) ran ${stalledCount} times in this turn.`);
    } else if (stalledKey) {
      // The key did not match anything in the log. Say so plainly instead of
      // reporting a confident "repeated 0 times: unknown".
      lines.push('The repeated call could not be located in the session log.');
    }
    if (stalledResult) lines.push(`Its last result: "${stalledResult}"`);
    // Compact recovery handoff (G3): the six facts a resumed turn needs to
    // continue without losing completed work. Only what the log actually
    // shows — a missing objective is omitted, never invented.
    lines.push('Recovery handoff:');
    if (objective) lines.push(`- Objective: "${objective}"`);
    lines.push(`- Completed work: Turn ${turn} made ${total} tool calls (${byTool}).`);
    lines.push(changed.size ? `- Files changed / artifacts: ${[...changed].slice(0, 12).join(', ')}${changed.size > 12 ? ', ...' : ''}`
      : '- Files changed / artifacts: none recorded');
    lines.push(`- Verified results: ${verified.length ? verified.map((v) => `"${v}"`).join('; ') : 'none recorded'}`);
    lines.push(stalledCount > 0
      ? `- Remaining blocker: ${stalledLabel}${stalledResult ? ` (last result: "${stalledResult}")` : ''}`
      : '- Remaining blocker: the repeated call could not be located in the session log.');
    lines.push('- Next executable action: change the repeated call — a different command, argument, or method. If you are waiting for something to change, mark the call with `[poll]` in its description.');
    return lines.join('\n').slice(0, SUMMARY_LIMIT);
  } catch {
    return '';
  }
}

/**
 * Ask a subagent to turn the facts into a hand-off note. The child inherits the
 * parent's route unless `summarizer.provider` and `summarizer.model` name one
 * explicitly; inheritance needs no extra authorization, so it always works.
 * Returns `{ summary, verdict }`; any failure, including a timeout, returns an
 * empty summary so the caller falls back to the facts themselves.
 */
async function modelSummary(ctx, agent, facts, summarizer, warn) {
  if (!summarizer || summarizer.enabled === false) return { summary: '', verdict: undefined };
  // A route needs both halves; a half-configured route falls back to inheritance.
  const route = summarizer.provider && summarizer.model
    ? { provider: summarizer.provider, model: summarizer.model }
    : undefined;
  const label = route ? `${route.provider}/${route.model}` : 'the parent route';
  const subagents = typeof ctx.get === 'function' ? ctx.get('subagents') : undefined;
  if (!subagents?.startActivation) {
    warn(`summarizer (${label}): the subagents service is unavailable; using the built-in summary`);
    return { summary: '', verdict: undefined };
  }
  // The subagent service authorizes against the exact live Agent instance in
  // the agents registry, and the guard may be holding a wrapper, so look the
  // caller up by identity before delegating.
  const registry = typeof ctx.get === 'function' ? ctx.get('agents') : undefined;
  const caller = (typeof registry?.get === 'function' ? registry.get(agent?.id) : undefined) ?? agent;
  if (caller?.id !== agent?.id || !caller?.session) {
    warn(`summarizer (${label}): the live caller could not be resolved; using the built-in summary`);
    return { summary: '', verdict: undefined };
  }
  const controller = new AbortController();
  const allowed = summarizer.timeoutMs ?? 60000;
  let run;
  let timer;
  // One deadline for the whole operation: a slow start is as much a failure as
  // a slow answer, and neither may hold up the restart past `allowed`.
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      // Abort first: the child stops, and the rejection below is then the
      // error the caller reports rather than the abort's own.
      reject(new Error(`no summary within ${allowed} ms`));
      controller.abort();
    }, allowed);
  });
  try {
    run = await Promise.race([
      subagents.startActivation({
        provider: summarizer.spawnProvider ?? 'spawn',
        label: 'sequence-guard turn summary',
        delivery: 'caller',
        signal: controller.signal,
        parent: caller,
        prompt: [{ type: 'text', text: SUMMARY_PROMPT + (facts || 'No facts could be read from the turn.') }],
        outputSchema: SUMMARY_SCHEMA,
        ...(route ? { agentOptions: route } : {}),
      }),
      timeout,
    ]);
    const result = await Promise.race([run.result, timeout]);
    if (result?.stopReason !== 'completed') throw new Error(`the summarizer stopped: ${result?.stopReason}`);
    const structured = result.structured ?? {};
    const text = String(structured.summary ?? textOf(result.output)).trim();
    const waitingFor = typeof structured.waiting_for === 'string' ? structured.waiting_for : undefined;
    const lastResultAnswered = typeof structured.last_result_answered === 'string' ? structured.last_result_answered : undefined;
    const nextStep = typeof structured.next_step === 'string' ? structured.next_step : undefined;
    return { summary: text ? text.slice(0, SUMMARY_LIMIT) : '', waitingFor, lastResultAnswered, nextStep };
  } catch (error) {
    warn(`summarizer on ${label} failed (${error?.message ?? error}); using the built-in summary`);
    controller.abort();
    return { summary: '', waitingFor: undefined, lastResultAnswered: undefined, nextStep: undefined };
  } finally {
    clearTimeout(timer);
    try {
      Promise.resolve(run?.dispose?.()).catch(() => {});
    } catch {
      // The child is abandoned either way.
    }
  }
}

/**
 * The final warning, sent as a steer while the turn is still alive.
 *
 * It says what the pattern was, carries the summary the restart would have used,
 * and states the consequence — so an agent that changes course here gets the same
 * information without losing its in-flight work.
 * @param summary the summarizer's hand-off note, or the built-in facts
 * @param run how many identical calls have run in a row
 * @param byModel whether `summary` came from the summarizer subagent
 * @param stallInfo structured fields from the summarizer, when available
 */
function finalWarningText(summary, run, byModel, stallInfo, callDesc) {
  const { waitingFor, lastResultAnswered, nextStep } = stallInfo || {};
  const analysis = waitingFor && lastResultAnswered && lastResultAnswered !== 'unclear'
    ? [`- You were waiting for: ${waitingFor}`, `- Your last result already answers that: **${lastResultAnswered}**.`, nextStep ? `- Next step: ${nextStep}` : ''].filter(Boolean).join('\n')
    : '';
  return [
    `[Sequence Guard] You have now called ${callDesc || 'with identical arguments'} ${run} times in a row, after two warnings.`,
    '',
    'The next identical call stops your turn: it is cancelled and restarted. You keep everything already committed but lose the work in flight.',
    '',
    'So you have the summary now, while your turn is still alive:',
    byModel
      ? 'Written from your session log:'
      : 'From your session log:',
    summary || '(The turn could not be summarised; refer to the earlier messages in this session.)',
    analysis ? `\n${analysis}` : '',
    '',
    'Do one of these instead of calling it again:',
    '- Change the call: a different command, argument, or method.',
    '- If you are genuinely waiting for something to change, repeat it with `[poll]` at the start of its `description`; declared polls are exempt.',
    '- Or end the turn with a short status report saying what blocks you.',
  ].join('\n');
}

/**
 * Build the message that opens the restarted turn.
 *
 * The wording depends on what actually looped. A repeated tool call, a repeating
 * sequence of calls, and degenerate reasoning are different failures and need
 * different instructions — telling an agent that restated its own thinking to go
 * "use a different command" is nonsense.
 * @param summary the summarizer's hand-off note, or the built-in facts
 * @param cause describes what looped; `kind` selects the wording
 * @param byModel whether `summary` came from the summarizer subagent
 * @param stallInfo structured fields from the summarizer, when available
 */
function recoveryText(summary, run, byModel, stallInfo) {
  const { waitingFor, lastResultAnswered, nextStep } = stallInfo || {};
  const kind = typeof run === 'object' && run !== null ? run.kind : 'call';
  const count = typeof run === 'object' && run !== null ? run.count : undefined;

  // What stopped the turn, in terms of the failure that actually occurred.
  let opening;
  if (kind === 'reasoning') {
    opening = '[Sequence Guard: turn restarted] Your previous turn was stopped because your reasoning '
      + 'went in circles without producing an answer. Nothing was lost: this is the same session and '
      + 'your earlier work still stands.';
  } else if (kind === 'sequence') {
    opening = `[Sequence Guard: turn restarted] Your previous turn was stopped because your tool calls `
      + `repeated a pattern${count ? ` about ${count} times` : ''}, and the results were not advancing. `
      + 'Nothing was lost: this is the same session and your earlier work still stands.';
  } else if (kind === 'pattern') {
    opening = '[Sequence Guard: turn restarted] Your previous turn was stopped because you ran calls that '
      + 'differed only in their numbers many times over, and each result was the same or trivially derived '
      + `from the call itself${count ? ` (about ${count} times)` : ''}. Nothing was lost: this is the same `
      + 'session and your earlier work still stands.';
  } else {
    opening = `[Sequence Guard: turn restarted] Your previous turn was stopped because you repeated one tool `
      + `call ${count ?? run} times in a row and its results were not advancing. Nothing was lost: this is `
      + 'the same session and your earlier work still stands.';
  }

  // The stall analysis only exists for call-shaped loops; reasoning has no result
  // to have already answered the question.
  const stallLine = kind !== 'reasoning' && waitingFor && lastResultAnswered && lastResultAnswered !== 'unclear'
    ? `\n\nThe summarizer's analysis of the repeated work:\n- You were waiting for: ${waitingFor}\n- Your last result already answers that: **${lastResultAnswered}**.\n${nextStep ? `- Next step: ${nextStep}` : ''}`
    : '';

  // Instructions matched to the failure.
  const steps = kind === 'reasoning'
    ? [
        '1. State the conclusion you were circling toward, even if it is provisional. A wrong answer you can correct beats no answer.',
        '2. Then act on it: make the call or write the output that follows from that conclusion.',
        '3. If the decision is genuinely open, pick any option and act on it — testing a hypothesis with a tool call is a more sure path to a good solution than deliberating.',
      ]
    : [
        '1. State in one line what the repeated work was meant to find out, and whether its last result already answers that.',
        '2. If it does, move to the next step of your task. If it does not, use a different command or method. '
          + 'Do not run that same call again; it is refused for a while.',
        '3. If you are waiting for something to change, mark the waiting call with `[poll]` in its description. '
          + 'If you are blocked, write what blocks you to a notes file and end your turn with a short status report.',
      ];

  return [
    opening,
    '',
    byModel
      ? 'A summary of what that turn established, written from your session log:'
      : 'What that turn established:',
    summary || '(The turn could not be summarised; refer to the earlier messages in this session.)',
    stallLine,
    '',
    'Do now, in this order:',
    ...steps,
  ].join('\n');
}

/**
 * Wait for the agent to leave its current phase, up to about a second. The
 * inbox only accepts appends once the cancelled turn has settled.
 */
async function settled(agent) {
  for (let i = 0; i < 50; i++) {
    try {
      if (agent?.phase?.kind === 'idle') return;
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export function apply(ctx, config) {
  const cfg = {
    windowSize: config?.windowSize ?? 30,
    repeatThreshold: config?.repeatThreshold ?? 3,
    maxPolls: config?.maxPolls ?? 80,
    // The recovery message is prose, not a state dump: it has to tell the agent
    // what the turn established and why it stopped. A local template can only
    // restate counters, so a summarizer subagent is used by default and the
    // built-in facts are the fallback when it is unavailable or times out. Set
    // `summarizer: { enabled: false }` to skip the model call entirely.
    //
    // No route is set here on purpose: with provider/model omitted the summary
    // inherits the parent session's route, which is whatever that session is
    // already allowed to use. A profile that wants a specific summarizer model —
    // for example a local one when the parent runs elsewhere — sets both halves.
    summarizer: config?.summarizer ?? { enabled: true, timeoutMs: 60000 },
    // A call pattern that differs only in its numbers (`echo "count: N"`) is a
    // loop even though no two calls are byte-identical. `patternMin` is how many
    // such near-identical calls before it counts as stuck; the identical-result
    // test below is what keeps legitimate batch work from tripping it.
    pattern: config?.pattern ?? { enabled: true, minRepeat: 12 },
    // When the agent says out loud that it is looping, nudge it rather than
    // waiting for the call counter to notice.
    selfReport: config?.selfReport ?? { enabled: true },
    // Announcing a tool call without emitting it is its own failure: no result
    // arrives, so the call counters never see it. Counted per stream and steered
    // once, with the described call recovered from the reasoning when possible.
    narration: config?.narration ?? { enabled: true, minCount: 5 },
    // The same assistant text produced again and again while tool calls vary by
    // timestamp or count. Call-based detectors are blind to this shape.
    textRepetition: config?.textRepetition ?? { enabled: true, minCount: 3 },
    // Degenerate reasoning: the model deliberating in circles without acting.
    // No tool call is involved, so this watches the stream itself.
    reasoning: config?.reasoning ?? {
      enabled: true,
      minChars: 4000,        // below this, thinking is too short to judge
      repeatFraction: 0.35,  // share of repeated sentences that means spinning
      // Length alone is not evidence of a loop — deep reasoning legitimately runs
      // to tens of thousands of characters. Off by default; set silentEnabled with
      // a high silentChars if a profile specifically wants length-based detection.
      silentEnabled: false,
      silentChars: 60000,
      maxEscalations: 3,     // nudge, reflect, then restart the turn
    },
    // Progress-aware advisories (G2): activity that changes nothing. Advisory
    // only — these shapes steer once per episode and never restart a turn.
    progress: config?.progress ?? { enabled: true, minRepeat: 3 },
    // Context hygiene (G5): the guard never edits history or the stream —
    // pruning stays with the mounted tool-result pruner and compaction
    // packages. The guard only steers once when a window accumulates many
    // redundant short acknowledgements, so the agent stops generating them.
    context: config?.context ?? { enabled: true, minRedundant: 8 },
    // Experimental escape hatch: stop summarizing the worn transcript at the
    // final escalation. Instead offer a clean-session, artifacts-first handoff
    // in the current session. This does not create a new Session: the guard
    // cannot own a registry-created handle or transfer the UI/inbox safely.
    artifactsFirstRecovery: config?.artifactsFirstRecovery ?? { enabled: false },
  };
  const warn = (text) => {
    process.stderr.write(`${LOG} ${text}\n`);
    try {
      ctx.logger?.warn?.(text);
    } catch {
      // The journal line above is the record that matters.
    }
  };
  const summarizerLabel = !cfg.summarizer || cfg.summarizer.enabled === false
    ? 'built-in'
    : cfg.summarizer.provider && cfg.summarizer.model
      ? `${cfg.summarizer.provider}/${cfg.summarizer.model}`
      : 'inherits the parent route';
  process.stderr.write(`${LOG} watching tool results (exact repeat >= ${cfg.repeatThreshold + 4} triggers final recovery, [poll] cap ${cfg.maxPolls}, `
    + `summarizer ${summarizerLabel})\n`);

  // One record per agent: the call window, how far each key has been handled
  // (1 corrected, 2 corrected firmly, 3 restarted), the poll count of each
  // declared-poll key, and the refused keys.
  const records = new WeakMap();

  ctx.inject(['systemPrompt'], (scoped) => {
    scoped.systemPrompt.section({
      name: 'sequence-guard:polling',
      order: 2950,
      text: [
        '## Repeating a tool call on purpose',
        `Repeating an identical tool call ${cfg.repeatThreshold + 1} or more times in a row with unchanged results is treated as being stuck in a loop. You are warned three times first; if it continues, ${cfg.artifactsFirstRecovery?.enabled === true ? 'the guard recommends starting a clean session and leaves this exact-repeat turn running' : 'your turn is cancelled and restarted with a summary of what you had done'}.`,
        'If you are repeating a call because you are waiting for its result to change (a build, a service starting, a background job), say so by putting `[poll]` at the start of the tool call\'s `description`, for example `"[poll] wait for the test server to listen"`. Declared polls are allowed to repeat.',
        '',
        '## Other things that count as a loop',
        '- A short sequence of calls that keeps recurring, or tool names rotating in a fixed pattern: you are warned once to change approach.',
        '- Calls that differ only in their numbers (`echo "count: 47"`, then 48, 49…) when each result is the same or trivially derived from the call. Escalates like a repeated call.',
        '- Your own reasoning going in circles without producing an answer. Long thinking alone is normal and is not flagged; repeating the same points can be detected. Length-only detection is disabled by default.',
        '- Activity that changes nothing — note-only task updates with a frozen result, repeated validation failures, or re-reading unchanged material — gets one advisory pointing at the underlying work. Many identical short acknowledgements also get one advisory; the guard never edits your history, pruning is left to compaction.',
        'Responses escalate gradually: first a redirect to one concrete next action, then a requirement to change strategy (a different method or tool, not a tweaked argument), then a compact recovery handoff that preserves your objective, completed work, changed files, verified results, blocker, and next action. Restarting the turn is the last resort, not the first response.',
        'Responses depend on the signal: short cycles and self-reports get a steer; persistent exact and number-varying loops may trigger recovery; repetitive reasoning can be nudged, reflected back, and then recovered.',
        '',
        '## Emitting a tool call',
        'A tool call goes in the tool-call channel, not in your reply text. Writing "making the call", "outputting", "here it is" or "final" does not emit anything — those sentences are just text, and a turn that only announces a call ends without doing the work.',
        'Decide the call, emit it, then read the result. If you have deliberated at length about which call to make, stop deliberating and emit the smallest one that advances the task.',
      ].join('\n'),
    });
  });

  // After a restart, the call that caused it is refused instead of run. The
  // refusal is a tool error, so the agent keeps working and must vary the call.
  ctx.tools.guard((exec) => {
    const record = exec?.agent ? records.get(exec.agent) : undefined;
    if (!record || record.blocked.size === 0) return undefined;
    const left = record.blocked.get(keyOf(exec.name, exec.arguments));
    if (left === undefined) return undefined;
    return 'Sequence Guard: this exact call was repeated in a loop and its turn was restarted. '
      + 'Do not run it again unchanged: change the command, or take a different approach.';
  });

  ctx.on('tools/result', (exec, result) => {
    const agent = exec?.agent;
    if (!agent) return;
    let record = records.get(agent);
    if (!record) {
      record = { calls: [], stage: new Map(), polls: new Map(), blocked: new Map(), patterns: new Map(), patternResults: new Map(), lastResult: new Map(), admitted: false, reasoningEscalated: false, reasoningStage: 0, promiseCounts: new Map(), promiseSteered: new Set(), episode: undefined, pending: undefined, textHistory: [], textSteered: new Set(), sessionId: agent?.session?.id ?? undefined, outcomesSeen: new Set(), redundantAdvised: undefined };
      records.set(agent, record);
    }

    // A tool result means a call was actually emitted, so any announcement
    // episode ends here: promise counts and steers reset, or one narrated
    // episode would silence every later one for the life of the agent.
    record.promiseCounts.clear();
    record.promiseSteered.clear();

    const key = keyOf(exec.name, exec.arguments);
    // Pattern counts are kept for the whole turn rather than only the sliding
    // window: a counter incremented 253 times never has 253 calls in view at
    // once, so counting inside `record.calls` alone would miss exactly the loop
    // this is meant to catch.
    const patternKey = patternKeyOf(exec.name, exec.arguments);
    let patternCount = record.patterns.get(patternKey) ?? 0;
    patternCount++;
    record.patterns.set(patternKey, patternCount);

    const resultText = resultToText(result);
    // Track how varied the results of this pattern are. Legitimate batch work
    // (fetching many different credentials) produces many distinct results; a
    // loop produces one, or results trivially derived from the call itself.
    let patternResults = record.patternResults.get(patternKey);
    if (!patternResults) {
      patternResults = new Set();
      record.patternResults.set(patternKey, patternResults);
    }
    if (patternResults.size < 32) patternResults.add(resultText.slice(0, 200));

    record.calls.push({ name: exec.name, key, patternKey, resultText, args: parseArgs(exec.arguments) });
    if (record.calls.length > cfg.windowSize * 2) record.calls = record.calls.slice(-cfg.windowSize);

    // Progress resets the ladder. Without this the counters are lifetime totals:
    // an agent warned once kept its stage position forever, so a later unrelated
    // run of the same call jumped straight to the final warning, and a pattern
    // counted across hours of legitimate work stayed accumulated. A result that
    // differs from the last one for this key means the call is doing something,
    // so its escalation state is cleared.
    const previous = record.lastResult.get(key);
    if (previous !== undefined && previous !== resultText) {
      record.stage.delete(key);
      record.patterns.delete(patternKey);
      record.patternResults.delete(patternKey);
      record.polls.delete(key);
    }
    // Only the most recent few results are kept; enough to detect change without
    // growing for the life of the agent.
    if (record.lastResult.size > 64) record.lastResult = new Map();
    record.lastResult.set(key, resultText.slice(0, 200));

    // Outcome tracking: did the last intervention actually work? An intervention
    // is closed by the next observation of its own shape, or — when its shape is
    // a name set (cycles) or a different call entirely — by any observation.
    // Ladder rungs below the terminal one are superseded by the next rung, so
    // only terminal rungs (steer-final / restart / recommend-fresh-session) and
    // non-laddered kinds record a recurrence; a rung that is simply replaced
    // records nothing. Without this there is no way to tell a guard that breaks
    // loops from one that merely fires often.
    const pending = record.pending;
    if (pending && !record.outcomesSeen.has(pending.iv)) {
      // How the next call relates to the pending intervention:
      // - cycle rows carry the tool names of the loop, not one key: any next
      //   call is an observed change (the agent left the cycle);
      // - pattern rows match the normalized pattern, so a continuing pattern
      //   is a recurrence candidate and a different pattern is movement;
      // - exact-repeat and restart rows match their one key;
      // - unkeyed rows (polls by loopKey) match only their own key.
      let matches;
      // Cycle rows carry the tool names of the loop: a next call whose name
      // is one of them is still inside the cycle, not movement away from it.
      // Treating every next call as a change misclassified a continuing
      // cycle as resolved.
      if (pending.matchKind === 'cycleNames') matches = pending.matchKeys?.includes(exec.name) ?? false;
      else if (pending.matchKind === 'anyNext') matches = false;
      else if (pending.matchKind === 'patternKey') matches = pending.matchKey === patternKey;
      else if (pending.matchKey !== undefined) matches = pending.matchKey === key;
      else matches = false;
      // A poll row (loopKey only) matches nothing: a poll's "loop" is not one call
      // key, so its recurrence stays unobservable and it never closes.
      const movedOn = !matches && (pending.matchKey !== undefined || pending.matchKind !== undefined);
      const sameShape = (pending.loopKey !== undefined && pending.loopKey === key)
        || (pending.matchKind === 'patternKey' && pending.matchKey === patternKey)
        || (pending.matchKind === 'cycleNames' && pending.matchKeys?.includes(exec.name));
      const sameCallNewResult = matches && sameShape && previous !== undefined && previous !== resultText;
      const terminalRung = pending.action === 'steer-final' || pending.action === 'restart' || pending.action === 'recommend-fresh-session';
      const laddered = pending.kind === 'exact-repeat' || pending.kind === 'pattern';
      const recurrence = matches && sameShape && previous === resultText && (!laddered || terminalRung);
      if (movedOn || sameCallNewResult || recurrence) {
        // `detected` rather than `kind`: this record's own kind is 'outcome', and a
        // duplicate key would silently overwrite it. Passing the record clears
        // `pending`, so an outcome cannot be recorded twice for one intervention.
        record.outcomesSeen.add(pending.iv);
        recordEvent({ kind: 'outcome', oid: pending.iv, detected: pending.kind, action: pending.action,
          resolved: !recurrence, terminal: recurrence ? 'recurrence' : 'observed-change',
          byCall: exec.name, via: movedOn ? 'different-call' : recurrence ? 'same-call' : 'result-changed' }, record);
      }
    }

    for (const [blockedKey, left] of record.blocked) {
      if (blockedKey !== key) {
        if (left <= 1) record.blocked.delete(blockedKey);
        else record.blocked.set(blockedKey, left - 1);
      }
    }

    void handle(ctx, agent, record, key, exec, cfg, warn, resultText).catch((error) => {
      warn(`handling failed for "${exec.name}": ${error?.message ?? error}`);
    });
  });

  // An agent that notices it is looping and says so gets help immediately,
  // rather than waiting for the call counter to reach its threshold. This reads
  // both the assistant's text and its reasoning, since a model with thinking on
  // often sees the repetition there first.
  if (cfg.selfReport.enabled !== false) {
    ctx.on('llm/stream', (options, next) => {
      const sessionId = options?.sessionId;
      const agent = sessionId ? findAgent(ctx, sessionId) : undefined;
      if (!agent) return next();
      const record = records.get(agent);
      if (!record) return next();

      let text = '';
      let reasoning = '';
      let checkedAt = 0;
      // Announcements counted so far in this stream, so only new ones add
      // to the per-agent promise totals below.
      let lastNarration = 0;
      // Stage already escalated for this stream; see the check below.
      let escalatedAt = -1;
      const stream = next();
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') return stream;
      return (async function* observed() {
        for await (const chunk of stream) {
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
          else if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string') reasoning += chunk.text;

          // Check after accumulating, on every delta: the loop may complete
          // mid-stream, and waiting for a terminal chunk would miss it. Throttled
          // by character count so a long stream is not scanned per token — but the
          // first delta always checks, or a short stream never would.
          const accumulated = (reasoning || text).length;
          if ((chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta')
            && (checkedAt === 0 || accumulated - checkedAt >= 512)) {
            checkedAt = accumulated;

            // 1. The agent said it is looping. One nudge per turn.
            if (!record.admitted && cfg.selfReport.enabled !== false) {
              const phrase = loopAdmission(reasoning || text);
              if (phrase) {
                record.admitted = true;
                warn(`self-reported loop: agent said "${phrase.slice(0, 60)}"; steering`);
                recordEvent({ kind: 'self-report', action: 'steer', phrase: phrase.slice(0, 60), matchKind: 'anyNext', session: senderOf(agent) }, record);
                agent.steer(message(
                  [
                    '[Sequence Guard] You said you appear to be looping. That observation is worth acting on.',
                    'Stop the current approach rather than continuing it. If you are waiting for something to change, say so and check whether your last result already answers it. Otherwise report what is blocking you, or try a genuinely different method.',
                  ].join('\n'),
                  `self-reported loop: ${phrase.slice(0, 60)}`,
                  senderOf(agent),
                ));
              }
            }

            // 2. The reasoning itself is going in circles. Escalate: nudge, then
            //    reflect its own thinking back at it, then restart the turn.
            // Re-checked on every throttled delta so the ladder can advance across
            // model calls, but escalated at most once per stream: without that, a
            // single long stall walks the whole ladder before the agent gets a
            // chance to respond. `escalatedAt` is the stage this stream has used.
            const stageNow = record.reasoningStage ?? 0;
            if (cfg.reasoning.enabled !== false && escalatedAt < stageNow) {
              // Only judge once there is enough text to judge: an early delta of a
              // fresh stream is short, and treating that as "no loop" would clear a
              // legitimate escalation before the stall has developed.
              const accumulated = (reasoning || text).length;
              const reason = accumulated >= (cfg.reasoning.minChars ?? 4000)
                ? degenerateReasoning(reasoning || text, cfg)
                : undefined;
              if (reason) {
                await escalateReasoning(ctx, agent, record, cfg, warn, reasoning || text, reason);
                // Record the stage this stream has now used, so it does not walk
                // the ladder again before the agent can respond.
                escalatedAt = record.reasoningStage ?? 0;
              } else if (stageNow > 0 && accumulated >= (cfg.reasoning.minChars ?? 4000)) {
                // This stream grew past the judging threshold and still produced no
                // degenerate pattern, so the earlier escalation is stale: reset the
                // reasoning ladder rather than carrying a stage forward into
                // unrelated later thinking.
                record.reasoningStage = 0;
                record.admitted = false;
              }
            }

            // 3. The agent keeps announcing a tool call without emitting it. This
            //    is its own failure: no result arrives, so the call counters never
            //    see it, and the announcements are rephrased rather than repeated.
            //    Promises accumulate per described call across streams until a
            //    tool result lands, so repeating the same promise in short
            //    bursts is caught the same as one long burst. Steer once per
            //    described call per episode, with the call spelled out — a
            //    steer lands at the next step boundary, which is the earliest
            //    point anything can be injected mid-turn.
            if (cfg.narration?.enabled !== false) {
              const min = cfg.narration?.minCount ?? 5;
              const body = reasoning || text;
              const count = narrationCount(body);
              const fresh = count - lastNarration;
              lastNarration = count;
              if (fresh > 0) {
                const described = announcedCall(body);
                const promiseKey = described ?? '__undetermined__';
                const total = (record.promiseCounts.get(promiseKey) ?? 0) + fresh;
                record.promiseCounts.set(promiseKey, total);
                if (total >= min && !record.promiseSteered.has(promiseKey)) {
                  record.promiseSteered.add(promiseKey);
                  warn(`announced-call loop: ${total} announcements of the same call without emitting it; steering`);
                  recordEvent({ kind: 'announced-call', action: 'steer', count: total,
                    callRecovered: Boolean(described), matchKind: 'anyNext', session: senderOf(agent) }, record);
                  agent.steer(message(
                    narrationText(described, total),
                    `announced a tool call ${min}+ times without emitting it`,
                    senderOf(agent),
                  ));
                }
              }
            }
          }
          yield chunk;
        }

        // 4. The agent produced the same text block again. This is the shape that
        //    defeated every call-based detector: the assistant text repeats verbatim
        //    while the tool calls vary by timestamp or count, so no exact-repeat or
        //    sequence rule fires. Measured in one session: the same 772-character
        //    message produced 26 times across steps 59-85 of a single turn while the
        //    agent cycled four "final summary" bash variants.
        if (cfg.textRepetition?.enabled !== false && text.trim().length >= 40) {
          const norm = text.trim().replace(/\s+/g, ' ');
          const hist = record.textHistory ?? (record.textHistory = []);
          const entry = hist.find((h) => h.norm === norm);
          if (entry) {
            entry.count++;
            const min = cfg.textRepetition?.minCount ?? 3;
            if (entry.count >= min && !record.textSteered?.has(norm)) {
              if (!record.textSteered) record.textSteered = new Set();
              record.textSteered.add(norm);
              warn(`repeated text: same ${norm.length}-char message produced ${entry.count} times; steering`);
              recordEvent({ kind: 'repeated-text', action: 'steer', count: entry.count, chars: norm.length, matchKind: 'anyNext', session: senderOf(agent) }, record);
              agent.steer(message(
                [
                  `[Sequence Guard] You have produced this same message ${entry.count} times.`,
                  '',
                  'If your work is complete, end the turn with this message — do not make more tool calls. The turn ends when you stop producing output.',
                  'If something is still outstanding, say what and do it. Repeating the same summary is not progress.',
                ].join('\n'),
                `repeated the same ${norm.length}-char message ${entry.count} times`,
                senderOf(agent),
              ));
            }
          } else {
            hist.push({ norm, count: 1 });
            if (hist.length > 12) hist.shift();
          }
        }
      })();
    }, { global: true });
  }
}

/**
 * The steer for an agent that keeps announcing a call without making it.
 * @param described the tool call recovered from its reasoning, if any
 * @param count how many announcements were counted
 */
function narrationText(described, count) {
  return [
    '[Sequence Guard] Execute the pending tool call now. Do not describe it again. Announcing is not calling.',
    '',
    described
      ? `The call you described was:\n\n${described}\n\nEmit it in the tool-call channel, not as text.`
      : 'Emit the call you had settled on in the tool-call channel, not as text.',
    '',
    'If you cannot decide, make the smallest call that advances the task.',
  ].join('\n');
}

/**
 * Escalate a degenerate-reasoning stall through three stages.
 *
 * 1. Nudge it to finish thinking and respond — the cheapest intervention, and
 *    often enough on its own.
 * 2. Reflect its own reasoning back: what it was deciding, where it circled, and
 *    a short sample of how it could phrase an answer. Seeing its own loop is
 *    what breaks it, because the model cannot judge the repetition from inside.
 * 3. Restart the turn with a summary, as for a repeated tool call.
 *
 * @param stalledText the reasoning or text that went in circles
 * @param reason why it was judged degenerate
 */
async function escalateReasoning(ctx, agent, record, cfg, warn, stalledText, reason) {
  const max = cfg.reasoning.maxEscalations ?? 3;
  const stage = record.reasoningStage ?? 0;
  if (stage >= max - 1) {
    record.reasoningStage = max;
    warn(`degenerate reasoning (${reason}) after ${stage} nudges; restarting the turn`);
    recordEvent({ kind: 'reasoning', reason, stage, action: 'restart', chars: stalledText.length, matchKind: 'anyNext' }, record);
    await restartTurn(ctx, agent, record, cfg, warn, 'reasoning', `reasoning went in circles (${reason})`, 'reasoning', { skipRow: true });
    return;
  }
  record.reasoningStage = stage + 1;
  if (stage === 0) {
    warn(`degenerate reasoning: ${reason} at ${stalledText.length} chars; nudging to conclude`);
    recordEvent({ kind: 'reasoning', reason, stage, action: 'nudge', chars: stalledText.length, matchKind: 'anyNext' }, record);
    // Name what actually looped, so the agent can see it rather than being told
    // abstractly that it is going in circles.
    const repeated = topRepeatedLines(stalledText, 2);
    agent.steer(message(
      [
        `[Sequence Guard] Your thinking has been going in circles for a while without producing an answer${reason ? ` (${reason})` : ''}.`
          + (repeated.length ? `\n\nThe part that is repeating:\n${repeated.map((r) => `- ${r}`).join('\n')}` : ''),
        'Finish the thought you are on and respond. If the decision is genuinely open, pick any option and act on it — testing a hypothesis with a tool call is a more sure path to a good solution than deliberating.',
        '',
        'To act: emit a tool call in the tool-call channel, not as text. Writing "Final.", "Let me run.", or "Making the call" does not emit anything. A tool call looks like this:',
        '',
        '  {"type": "tool-call", "name": "bash", "arguments": {"command": "ls -la", "description": "list the working directory"}}',
        '',
        'Decide the call, emit that structure, then read the result.',
      ].join('\n'),
      `reasoning stall: ${reason}`,
      senderOf(agent),
    ));
    return;
  }
  // Stage 1: reflect its own reasoning back at it.
  warn(`degenerate reasoning: ${reason} persists at ${stalledText.length} chars; reflecting it back`);
  recordEvent({ kind: 'reasoning', reason, stage, action: 'reflect', chars: stalledText.length, matchKind: 'anyNext' }, record);
  agent.steer(message(
    reflectionText(stalledText, reason),
    `reasoning reflected after ${stage + 1} nudges`,
    senderOf(agent),
  ));
}

/**
 * Build the reflection: what it was working on, where it circled, and a sample of
 * how it could phrase a response. Built from the stream itself, so no model call
 * is involved and nothing can fail here.
 * @param stalledText the reasoning that went in circles
 * @param reason why it was judged degenerate
 * @returns the message text
 */
/**
 * The most-repeated lines of a text, as `"<line>" (xN)`.
 * @param text the reasoning or message to inspect
 * @param limit how many to return
 */
function topRepeatedLines(text, limit = 3) {
  const lines = String(text ?? '').split(/(?<=[.!?])\s+|\n+/).map((l) => l.trim()).filter(Boolean);
  const counts = new Map();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([line, count]) => `"${line.slice(0, 160)}" (x${count})`);
}

function reflectionText(stalledText, reason) {
  const lines = stalledText.split(/(?<=[.!?])\s+|\n+/).map((line) => line.trim()).filter(Boolean);
  // The most-repeated sentences are the loop itself; showing them is the point.
  const counts = new Map();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  const repeated = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([line, count]) => `"${line.slice(0, 160)}" (x${count})`);
  // The last thing it said is where it actually got to.
  const tail = lines.slice(-3).join(' ').slice(0, 400);

  return [
    '[Sequence Guard] Your reasoning has been going in circles and no answer was produced.',
    '',
    'What you kept repeating:',
    ...(repeated.length ? repeated.map((line) => `- ${line}`) : ['- (no exact repeats; the same idea was restated in different words)']),
    '',
    `Where you actually got to: ${tail || '(nothing conclusive)'}`,
    '',
    'You have enough to answer. State the conclusion in one or two sentences, then act on it.',
    'If you are still deciding between options, say which one and why — that is a valid answer, and',
    'continuing to weigh them is not progress.',
  ].join('\n');
}

/** Flatten a tool result to comparable text. @returns a short string */
function resultToText(result) {
  if (result === undefined || result === null) return '';
  if (typeof result === 'string') return result.slice(0, 400);
  const content = result?.content ?? result;
  if (typeof content === 'string') return content.slice(0, 400);
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : (part?.text ?? ''))).join(' ').slice(0, 400);
  }
  try {
    return JSON.stringify(content).slice(0, 400);
  } catch {
    return '';
  }
}

/** Resolve an agent from a session id via the agents registry. */
function findAgent(ctx, sessionId) {
  try {
    const agents = ctx.get?.('agents');
    if (!agents || typeof agents.get !== 'function') return undefined;
    // The registry is keyed by agent id; sessions expose their agent through it.
    for (const candidate of agents.list?.() ?? []) {
      if (candidate?.session?.id === sessionId) return candidate;
    }
    return agents.get(sessionId);
  } catch {
    return undefined;
  }
}

/**
 * One corrective intervention per detected episode. The sliding window
 * makes the cycle detector report the same loop under different keys (the
 * first matching subsequence shifts as the window slides), and the cycle
 * and number-varying-pattern detectors can fire on the same calls. An
 * episode is claimed by the first detector to steer; further stage-0
 * steers are suppressed while every call since the claim still belongs
 * to the episode. A call outside the episode is new evidence and lets a
 * detector claim again.
 * @param member whether a recorded call belongs to the episode being claimed
 * @returns false when an active episode suppresses this steer
 */
const READ_TOOLS = new Set(['read', 'grep', 'glob']);

function readTarget(call) {
  const a = call.args;
  if (!a || typeof a !== 'object') return undefined;
  if (typeof a.file_path === 'string') return a.file_path;
  if (typeof a.pattern === 'string') return a.pattern;
  if (typeof a.path === 'string') return a.path;
  return undefined;
}

function isErrorResult(text) {
  // Plain result text starts with `error`; a result flattened from a
  // `{text: ...}` wrapper starts with `{"text":"error...`. Both count.
  return /(^|["'{]\s*)error\b/i.test(String(text ?? '').trim());
}

/** A task update that changes only explanatory notes: no status change. */
function isNoteOnlyUpdate(call) {
  const a = call.args;
  return call.name === 'task' && a?.action === 'update' && typeof a.taskId === 'string'
    && typeof a.note === 'string' && !('status' in a);
}

/** Length of the trailing run of `record.calls` matching `predicate`. */
function trailingRun(record, predicate) {
  let run = 0;
  for (let i = record.calls.length - 1; i >= 0 && predicate(record.calls[i]); i--) run++;
  return run;
}

function claimEpisode(record, member) {
  // The call that triggers the steer must itself belong to the episode:
  // a lone different call that still leaves the pattern in the window is
  // new evidence, not a new loop.
  if (!member(record.calls[record.calls.length - 1])) return false;
  const ep = record.episode;
  if (ep && !record.calls.slice(ep.startIndex).some((c) => !ep.member(c))) return false;
  record.episode = { member, startIndex: record.calls.length - 1 };
  return true;
}

async function handle(ctx, agent, record, key, exec, cfg, warn, resultText) {
  const label = `"${exec.name}"`;
  const done = (stage) => (record.stage.get(key) ?? 0) >= stage;
  const mark = (stage) => record.stage.set(key, stage);

  // A declared poll: count it, and send one notice when it has gone on long.
  if (declaresPolling(exec)) {
    const count = (record.polls.get(key) ?? 0) + 1;
    record.polls.set(key, count);
    if (count < cfg.maxPolls || done(1)) return;
    mark(1);
    warn(`long poll: ${label} declared [poll] repeated ${count} times; one notice`);
    recordEvent({ kind: 'poll', action: 'notice', count, loopKey: key }, record);
    agent.steer(message(
      `[Sequence Guard] You have repeated the call "${callLabel(exec.name, exec.arguments).slice(0, 200)}" ${count} times as a poll. `
        + 'If what you are waiting for has not changed by now, check why instead of polling again, '
        + 'or move on to other work and come back to it.',
      `polled ${exec.name} ${count} times`,
      senderOf(agent),
    ));
    return;
  }

  // An undeclared exact repeat: the length of the trailing run of this key whose
  // results are also unchanged. Counting identical calls alone would treat a long
  // batch of `cat file1`, `cat file2` … as one run, and would keep escalating a
  // call that has since started returning different results. A call whose result
  // changed is doing work, so the run stops there.
  let run = 0;
  for (let i = record.calls.length - 1; i >= 0 && record.calls[i].key === key; i--) {
    const next = record.calls[i + 1];
    if (next && next.resultText !== record.calls[i].resultText) break;
    run++;
  }
  const limit = cfg.repeatThreshold + 1;

  // Fourth rung: three steers have already been sent and the repeat continued.
  // Only now is the turn cancelled in the default mode, so an agent that
  // responds to a warning never loses its in-flight work.
  if (run >= limit + 3) {
    if (done(4)) return;
    mark(4);
    record.blocked.set(key, BLOCK_FOR_CALLS);
    const artifactsFirst = cfg.artifactsFirstRecovery?.enabled === true;
    warn(`exact repeat: ${label} repeated ${run} times after three corrections; ${artifactsFirst ? 'recommending fresh-session recovery' : 'restarting the turn'}`);
    recordEvent({ kind: 'exact-repeat', action: artifactsFirst ? 'recommend-fresh-session' : 'restart', run, tool: exec.name, loopKey: key, matchKey: key, resultText }, record);
      if (artifactsFirst) {
      // Preserve completed work before handing off: the structured facts
      // (objective, completed work, files, verified results, blocker, next
      // action) travel with the recommendation, not just a pointer at them.
      const facts = turnFacts(agent, key);
      const handoff = [
        ...(facts ? [facts, ''] : []),
        'This transcript is worn. Do not compact or summarize it into another recovery attempt.',
        'Start a fresh session manually in this same workspace, keeping the saved code and experiment logs but not importing this conversation.',
        'In that new session, inspect the current diff/status, durable experiment records, and test results; independently state the current state and one concrete next action.',
        'This guard cannot safely transfer this live session, its pending inbox, or ownership of a new session. Do not discard this session until you have confirmed the durable artifacts are sufficient.',
      ].join('\n\n');
      recordEvent({ kind: 'artifacts-first-recovery', action: 'recommended', run, tool: exec.name, session: senderOf(agent) }, record);
      warn('artifacts-first fresh-session recovery recommended; no new session was created');
      agent.steer(message(handoff, `artifacts-first handoff after repeating ${exec.name} ${run} times`, senderOf(agent)));
      if (agent?.status === 'idle' && agent?.phase?.kind === 'idle') {
        agent.followup(message(handoff, `artifacts-first handoff after repeating ${exec.name} ${run} times`, senderOf(agent)));
      }
      return;
    }
    // End the looped turn but keep the inbox. The inbox may not be appended
    // while the cancelled turn is still settling ("cannot append outside a
    // SessionStore"), so the recovery message is queued after that settles,
    // and only if the agent is still running this session.
    const facts = turnFacts(agent, key);
    // A failed summary must not cost the agent its correction, so the wait for
    // the summarizer is capped and a rejection degrades to the built-in facts.
    const { summary: modelText, waitingFor, lastResultAnswered, nextStep } = await modelSummary(ctx, agent, facts, cfg.summarizer, warn).catch(() => ({ summary: '', waitingFor: undefined, lastResultAnswered: undefined, nextStep: undefined }));
    const usedModel = Boolean(modelText);
    const summary = modelText || facts;
    const stallInfo = { waitingFor, lastResultAnswered, nextStep };
    warn(`turn restarted with ${usedModel ? 'a summarizer' : 'the built-in'} summary (${summary.length} chars${lastResultAnswered ? `, last_result_answered: ${lastResultAnswered}` : ''})`);
    recordEvent({ kind: 'restart', action: 'cancel', source: usedModel ? 'summarizer' : 'built-in',
      summaryChars: summary.length, run, tool: exec.name, session: senderOf(agent) }, record);
    const recovery = message(recoveryText(summary, { kind: 'call', count: run }, usedModel, stallInfo), `turn restarted after repeating ${exec.name} ${run} times`, senderOf(agent));
    agent.cancel({ kind: 'hook', reason: 'sequence-guard: restarting the turn after a repeated-call loop' }, { keepInbox: true });
    await settled(agent);
    agent.followup(recovery);
    return;
  }

  // Third rung: the last steer before cancellation. It carries the summary too, so
  // an agent that changes course here still learns what the turn established —
  // the same information it would have got from the restart, delivered while the
  // turn is still alive and its work intact.
  if (run >= limit + 2) {
    if (done(3)) return;
    mark(3);
    warn(`exact repeat: ${label} repeated ${run} times after two corrections; final warning with summary`);
    recordEvent({ kind: 'exact-repeat', action: 'steer-final', run, tool: exec.name, loopKey: key, matchKey: key, resultText }, record);
    const facts = turnFacts(agent, key);
    const { summary: modelText, waitingFor, lastResultAnswered, nextStep } = await modelSummary(ctx, agent, facts, cfg.summarizer, warn).catch(() => ({ summary: '', waitingFor: undefined, lastResultAnswered: undefined, nextStep: undefined }));
    const usedModel = Boolean(modelText);
    const summary = modelText || facts;
    const stallInfo = { waitingFor, lastResultAnswered, nextStep };
    agent.steer(message(
      finalWarningText(summary, run, usedModel, stallInfo, label),
      `final warning with summary after repeating ${exec.name} ${run} times`,
      senderOf(agent),
    ));
    return;
  }

  if (run >= limit + 1) {
    if (done(2)) return;
    mark(2);
    warn(`exact repeat: ${label} repeated ${run} times; firm correction`);
    recordEvent({ kind: 'exact-repeat', action: 'steer-firm', run, tool: exec.name, loopKey: key, matchKey: key, resultText }, record);
    agent.steer(message(
      [
        `[Sequence Guard] You have now called ${label} with identical arguments ${run} times in a row, after a warning. Its results are not advancing, so repeating it will not help.`,
        '',
        'This is your last chance before the turn is stopped. One more identical call ends it: the turn is cancelled and restarted with a written summary of what it established, so you lose the in-flight work but keep everything already committed.',
        '',
        'To avoid that, do one of these now:',
        '- Change strategy: use a different method or tool. Do not just tweak an argument and retry the same approach.',
        '- If you are genuinely waiting for something to change, repeat it with `[poll]` at the start of its `description`; declared polls are exempt.',
        '- Or end the turn with a short status report saying what blocks you.',
      ].join('\n'),
      `repeated ${exec.name} ${run} times`,
      senderOf(agent),
    ));
    return;
  }

  if (run >= limit) {
    if (done(1)) return;
    mark(1);
    warn(`exact repeat: ${label} repeated ${run} times in a row; correction`);
    recordEvent({ kind: 'exact-repeat', action: 'steer-first', run, tool: exec.name, loopKey: key, matchKey: key, resultText }, record);
    agent.steer(message(
      [
        `[Sequence Guard] You have called ${label} with identical arguments ${run} times in a row and the results are not advancing.`,
        '',
        'This is the first warning. Your turn will be stopped if the next calls keep repeating it.',
        '',
        'To avoid that, do one of these:',
        '- If you are waiting for something to change, repeat the call with `[poll]` at the start of its `description`. Declared polls are allowed and are not counted as a loop.',
        '- Otherwise change the call: a different command, argument, or method. Repeating it exactly cannot produce a new result.',
        '- Or stop calling tools and report what is blocking you.',
      ].join('\n'),
      `repeated ${exec.name} ${run} times`,
      senderOf(agent),
    ));
    return;
  }

  // Weaker patterns steer once and never restart a turn on their own.
  const cycle = detectCycle(record.calls, cfg.repeatThreshold);
  if (cycle && !record.stage.has(cycle.key)
    && claimEpisode(record, (c) => (cycle.sequence ?? []).includes(c.name))) {
    record.stage.set(cycle.key, 1);
    warn(`${cycle.type}: steering once`);
    recordEvent({ kind: cycle.type, action: 'steer', type: cycle.type, count: cycle.count ?? cycle.cycles, matchKind: 'cycleNames', matchKeys: cycle.sequence, resultText }, record);
    // Name the actual sequence, so the agent can see what it is doing rather than
    // reading an internal identifier.
    const seq = (cycle.sequence ?? []).join(' → ');
    agent.steer(message(
      [
        `[Sequence Guard] Your recent tool calls are repeating a pattern${seq ? `: ${seq}` : ''}.`
          + (cycle.count ? ` That sequence has run about ${cycle.count} times.` : cycle.cycles ? ` It has cycled ${cycle.cycles} times.` : ''),
        'The results are not advancing, so continuing will not help.',
        'If this is intentional waiting, mark the repeated call with `[poll]` in its `description`. Otherwise change approach, or report what is blocking you.',
      ].join('\n'),
      `repetitive pattern: ${cycle.type}`,
      senderOf(agent),
    ));
  }

  // Calls that differ only in their numbers. This escalates like an exact
  // repeat, because a counter incremented hundreds of times is the same failure
  // as calling one command repeatedly — but it starts at the correction stage
  // and only restarts if the agent keeps going.
  if (cfg.pattern.enabled !== false) {
    const pattern = detectPattern(record, cfg.pattern.minRepeat ?? 12);
    if (pattern) {
      // One escalation ladder per pattern, exactly as for an exact repeat: the
      // stage counter is what stops a detected loop from restarting on every
      // subsequent call. Without it a 253-call loop restarts 124 times.
      const stageKey = `${pattern}:stage`;
      const stage = record.stage.get(stageKey) ?? 0;
      // A pattern episode is calls returning the same result; a changed
      // result is new evidence that the loop has broken.
      if (stage === 0 && claimEpisode(record, (c) => c.resultText === resultText)) {
        record.stage.set(stageKey, 1);
        const count = record.patterns.get(pattern) ?? 0;
        warn(`number-varying repeat: "${pattern.slice(0, 80)}" ran ${count} times with near-identical results; correcting`);
        recordEvent({ kind: 'pattern', action: 'steer-first', count, loopKey: pattern, matchKind: 'patternKey', matchKey: pattern, resultText }, record);
        agent.steer(message(
          [
            `[Sequence Guard] You have run a call that differs only in its numbers about ${count} times, and each result was the same or trivially derived from the call itself.`
              + (pattern ? ` The pattern is: ${pattern.slice(0, 160)}` : ''),
            'Nothing new is being learned by running it again. Stop incrementing, change what you are measuring, or report what is blocking you.',
          ].join('\n'),
          `number-varying repeat x${count}`,
          senderOf(agent),
        ));
      } else if (stage === 1) {
        record.stage.set(stageKey, 2);
        const count = record.patterns.get(pattern) ?? 0;
        warn(`number-varying repeat: "${pattern.slice(0, 80)}" still running at ${count}; firm correction`);
        recordEvent({ kind: 'pattern', action: 'steer-firm', count, loopKey: pattern, matchKind: 'patternKey', matchKey: pattern, resultText }, record);
        agent.steer(message(
          [
            '[Sequence Guard] You are still running a call that differs only in its numbers after being corrected.',
            'Change strategy now: use a different method or tool, not a tweaked number on the same call. If you are waiting for something to change, put `[poll]` in the description instead; otherwise report what is blocking you.',
          ].join('\n'),
          `number-varying repeat x${count}, firm`,
          senderOf(agent),
        ));
      } else if (stage === 2) {
        record.stage.set(stageKey, 3);
        const count = record.patterns.get(pattern) ?? 0;
        warn(`number-varying repeat: "${pattern.slice(0, 80)}" ran ${count} times after two corrections; restarting the turn`);
        await restartTurn(ctx, agent, record, cfg, warn, pattern, `a call differing only in its numbers ran about ${count} times`, 'pattern', { row: { kind: 'pattern', action: 'restart', count, loopKey: pattern, matchKey: pattern, resultText } });
      }
    }
  }

  // Progress-aware advisories (G2): deterministic, tool-specific shapes of
  // activity without accomplishment. Each needs several supporting signals —
  // the same target, an unchanged result, and no intervening work — before
  // it steers once per episode. Never restarts a turn.
  if (cfg.progress?.enabled !== false) {
    const min = cfg.progress?.minRepeat ?? 3;
    const args = parseArgs(exec.arguments);
    const advise = ({ rule, count, text }) => {
      warn(`progress: ${rule} x${count}; advising`);
      recordEvent({ kind: 'progress', action: 'advisory', rule, count, tool: exec.name, matchKind: 'anyNext', session: senderOf(agent) }, record);
      agent.steer(message(text, `progress advisory: ${rule} x${count}`, senderOf(agent)));
    };

    // Note-only task updates on one task with a frozen result: the note
    // changes, the work does not.
    if (isNoteOnlyUpdate({ name: exec.name, args })) {
      const count = trailingRun(record, (c) => isNoteOnlyUpdate(c) && c.args.taskId === args.taskId && c.resultText === resultText);
      if (count >= min && claimEpisode(record, (c) => isNoteOnlyUpdate(c) && c.args.taskId === args.taskId && c.resultText === resultText)) {
        advise({
          rule: 'note-only-updates', count,
          text: `[Sequence Guard] You have updated the note on task ${args.taskId} ${count} times without changing its status, and the progress result has not changed. Updating the note is not doing the work: do the underlying work next (edit the code, run the command), and only update the task after the work is done.`,
        });
      }
    }

    // The same tool failing validation again and again with varying
    // arguments. Identical calls are the exact-repeat ladder's job, so this
    // only fires when the run mixes at least two distinct keys.
    if (isErrorResult(resultText)) {
      const runCalls = [];
      for (let i = record.calls.length - 1; i >= 0 && record.calls[i].name === exec.name && isErrorResult(record.calls[i].resultText); i--) runCalls.push(record.calls[i]);
      if (runCalls.length >= min && new Set(runCalls.map((c) => c.key)).size >= 2
        && claimEpisode(record, (c) => c.name === exec.name && isErrorResult(c.resultText))) {
        advise({
          rule: 'repeated-validation-failure', count: runCalls.length,
          text: `[Sequence Guard] ${exec.name} has failed validation ${runCalls.length} times in a row. The required correction is: ${resultText.slice(0, 200)}. Apply that fix before calling again; do not retry the same call unchanged.`,
        });
      }
    }

    // The same target re-read with an unchanged result and no intervening
    // work: the agent already has this content.
    const target = readTarget({ args });
    if (READ_TOOLS.has(exec.name) && target !== undefined) {
      const count = trailingRun(record, (c) => READ_TOOLS.has(c.name) && readTarget(c) === target && c.resultText === resultText);
      if (count >= min && claimEpisode(record, (c) => READ_TOOLS.has(c.name) && readTarget(c) === target && c.resultText === resultText)) {
        advise({
          rule: 'unchanged-read', count,
          text: `[Sequence Guard] You have read ${target} ${count} times with an unchanged result and no work in between. You already have this content: use the context you have and act on it instead of re-reading.`,
        });
      }
    }
  }

  // Context hygiene (G5): a trailing run of many short, identical,
  // non-error acknowledgements over distinct calls adds no information —
  // each result says exactly what the previous one did. The guard never
  // rewrites history; it steers once so the agent moves to distinct next
  // work instead of accumulating more of the same acknowledgement. An
  // intervening error breaks the run (the latest error is the signal that
  // matters, and its correction is what should follow).
  if (cfg.context?.enabled !== false && resultText.length <= 40 && !isErrorResult(resultText)) {
    const min = cfg.context?.minRedundant ?? 8;
    const runCalls = [];
    for (let i = record.calls.length - 1; i >= 0 && record.calls[i].resultText === resultText
      && record.calls[i].resultText.length <= 40 && !isErrorResult(record.calls[i].resultText); i--) runCalls.push(record.calls[i]);
    if (runCalls.length < min) record.redundantAdvised = undefined;
    else if (record.redundantAdvised !== resultText
      && new Set(runCalls.map((c) => c.key)).size >= min - 2) {
      // Own once-per-episode tracking: claiming the shared episode here
      // would suppress the pattern detector on the same calls.
      record.redundantAdvised = resultText;
      warn(`context: ${runCalls.length} redundant acknowledgements; advising`);
      recordEvent({ kind: 'context', action: 'advisory', rule: 'redundant-acknowledgements', count: runCalls.length, tool: exec.name, matchKind: 'anyNext', session: senderOf(agent) }, record);
      agent.steer(message(
        `[Sequence Guard] The last ${runCalls.length} tool results are the same short acknowledgement, each adding no new information. Stop re-confirming work this way: proceed to the next distinct step, and if the conversation is getting long, compact it before continuing.`,
        `redundant acknowledgements x${runCalls.length}`,
        senderOf(agent),
      ));
    }
  }
}

/**
 * End a looped turn and resume it with a summary of what that turn established.
 * The inbox is kept, but in-flight work may be lost; the recovery message is queued
 * only after the cancelled turn settles, because the inbox cannot be appended
 * while it is still running.
 * @param reason short human-readable cause for the journal and recovery text
 * @param journal `{ row }` writes one journal row for this restart (callers that
 *   already journaled it pass `{ skipRow: true }` instead); `resultText` is the
 *   last observed result, so the recurrence check can compare against it.
 */
async function restartTurn(ctx, agent, record, cfg, warn, stalledKey, reason, kind = 'call', journal = {}) {
  const lastResult = [...(record.lastResult?.values() ?? [])].pop();
  if (journal.row) recordEvent({ ...journal.row, resultText: journal.row.resultText ?? lastResult }, record);
  else if (!journal.skipRow) recordEvent({ kind, action: 'restart', loopKey: stalledKey, matchKey: stalledKey, resultText: lastResult }, record);
  if (cfg.artifactsFirstRecovery?.enabled === true) {
    const facts = turnFacts(agent, stalledKey);
    const handoff = [
      ...(facts ? [facts, ''] : []),
      'This transcript is worn. Do not compact or summarize it into another recovery attempt.',
      'Start a fresh session manually in this same workspace, keeping the saved code and experiment logs but not importing this conversation.',
      'In that new session, inspect the current diff/status, durable experiment records, and test results; independently state the current state and one concrete next action.',
      'This guard cannot safely transfer this live session, its pending inbox, or ownership of a new session. Do not discard this session until you have confirmed the durable artifacts are sufficient.',
    ].join('\n\n');
    const queued = agent?.inbox?.nextTurn?.length ?? 0;
    recordEvent({ kind: 'artifacts-first-recovery', action: 'recommended', reason, session: senderOf(agent), queuedNextTurn: queued }, record);
    warn('artifacts-first fresh-session recovery recommended; no new session was created');
    agent.cancel({ kind: 'hook', reason: `sequence-guard: artifacts-first recovery recommended after ${reason}` }, { keepInbox: true });
    await settled(agent);
    agent.followup(message(handoff, `artifacts-first handoff after ${reason}`, senderOf(agent)));
    return;
  }
  const facts = turnFacts(agent, stalledKey);
  // A failed summary must not cost the agent its correction, so the wait for
  // the summarizer is capped and a rejection degrades to the built-in facts.
  const { summary: modelText, waitingFor, lastResultAnswered, nextStep } = await modelSummary(ctx, agent, facts, cfg.summarizer, warn).catch(() => ({ summary: '', waitingFor: undefined, lastResultAnswered: undefined, nextStep: undefined }));
  const usedModel = Boolean(modelText);
  const summary = modelText || facts;
  const stallInfo = { waitingFor, lastResultAnswered, nextStep };
  warn(`turn restarted with ${usedModel ? 'a summarizer' : 'the built-in'} summary (${summary.length} chars${lastResultAnswered ? `, last_result_answered: ${lastResultAnswered}` : ''})`);
  const count = stalledKey ? (record.patterns.get(stalledKey) ?? undefined) : undefined;
  const recovery = message(recoveryText(summary, { kind, count }, usedModel, stallInfo), `turn restarted after ${reason}`, senderOf(agent));
  agent.cancel({ kind: 'hook', reason: `sequence-guard: restarting the turn after ${reason}` }, { keepInbox: true });
  await settled(agent);
  agent.followup(recovery);
}
