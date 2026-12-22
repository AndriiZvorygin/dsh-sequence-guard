#!/usr/bin/env node
/**
 * Summarise the sequence guard's event log.
 *
 * The plugin appends one JSON line per detection, intervention and outcome to
 * `$DSH_HOME/sequence-guard-events.jsonl`. This folds that into the numbers worth
 * looking at: what fires, how far up the ladder it gets, whether interventions
 * resolve, and where they do not.
 *
 * Rows written since the outcome-accounting change carry an opaque correlation
 * id (`iv`, referenced by outcomes through `oid`) and a session; older rows
 * carry neither. The two generations cannot be correlated with each other, so
 * they are reported separately and legacy rows are never counted as unknowns.
 *
 * Usage:
 *   node tools/stats.mjs                        # default journal, all events
 *   node tools/stats.mjs --journal <path>       # an explicit journal file
 *   node tools/stats.mjs --since 24h            # only the last 24 hours
 *   node tools/stats.mjs --json                 # machine-readable output
 */

import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Resolve the journal without importing @deepseek-ai/dsh-home-paths, so the
// tool runs straight from the checkout. --journal overrides the location.
function defaultLog() {
  return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sequence-guard-events.jsonl');
}

function journalArg(argv) {
  const index = argv.indexOf('--journal');
  if (index === -1) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    console.error('--journal expects a path to the event log');
    process.exit(1);
  }
  return value;
}

/** Parse the `--since` window into a cutoff timestamp. */
function sinceCutoff(argv) {
  const index = argv.indexOf('--since');
  if (index === -1) return null;
  const match = /^(\d+)([mhd])$/.exec(argv[index + 1] ?? '');
  if (!match) {
    console.error(`--since expects something like 24h, 7d or 30m, got "${argv[index + 1]}"`);
    process.exit(1);
  }
  const units = { m: 60_000, h: 3_600_000, d: 86_400_000 };
  return Date.now() - Number(match[1]) * units[match[2]];
}

/** Read the log, skipping lines that are not valid JSON. */
function readEvents(cutoff, logPath) {
  if (!existsSync(logPath)) return null;
  const events = [];
  let malformed = 0;
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      malformed++;
      continue;
    }
    if (cutoff !== null && Date.parse(event.at) < cutoff) continue;
    events.push(event);
  }
  return { events, malformed };
}

/** Count occurrences by a key function. */
function tally(events, keyOf) {
  const counts = new Map();
  for (const event of events) {
    const key = keyOf(event);
    if (key === undefined) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

function main() {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');
  const cutoff = sinceCutoff(argv);
  const log = journalArg(argv) ?? defaultLog();
  const read = readEvents(cutoff, log);

  if (read === null) {
    console.log(`No event log at ${log}.`);
    console.log('It is created on the first detection.');
    return;
  }

  const { events, malformed } = read;
  // Generation split: an intervention carries an opaque `iv` since the
  // outcome-accounting change; an outcome names its intervention through
  // an `oid`. Rows without them are legacy and cannot be correlated.
  const interventions = events.filter((e) => e.kind !== 'outcome');
  const modernInterventions = interventions.filter((e) => e.iv !== undefined);
  const legacyInterventions = interventions.filter((e) => e.iv === undefined);
  const outcomes = events.filter((e) => e.kind === 'outcome');
  const modernOutcomes = outcomes.filter((e) => e.oid !== undefined);
  const legacyOutcomes = outcomes.filter((e) => e.oid === undefined);
  const resolved = outcomes.filter((o) => o.resolved).length;

  // An intervention with no recorded outcome means the agent never did different
  // work afterwards — either the turn ended or it kept looping. That is the number
  // worth watching, not the raw fire count. Only modern rows can be correlated;
  // legacy rows are reported as uncorrelatable and never counted as unknowns.
  const byKind = tally(interventions, (e) => e.kind);
  const byAction = tally(interventions, (e) => `${e.kind}/${e.action}`);
  // A restart is a ladder rung. The restart/cancel companion records the summary
  // source of a restart, not a restart of its own, so it is not counted here.
  const restarts = interventions.filter((e) => e.action === 'restart');
  const withSource = restarts.filter((e) => e.source);
  const summaries = tally(withSource, (e) => e.source);
  const outcomeOids = new Set(outcomes.map((o) => o.oid));
  const unknown = modernInterventions.filter((e) => !outcomeOids.has(e.iv)).length;

  if (asJson) {
    console.log(JSON.stringify({
      log,
      window: cutoff === null ? 'all' : `since ${new Date(cutoff).toISOString()}`,
      total: events.length,
      malformed,
      byKind: Object.fromEntries(byKind),
      byAction: Object.fromEntries(byAction),
      interventions: interventions.length,
      legacy: { interventions: legacyInterventions.length, outcomes: legacyOutcomes.length },
      modern: { interventions: modernInterventions.length, outcomes: modernOutcomes.length },
      restarts: restarts.length,
      unknown,
      // The denominator is every modern intervention, not just the ones
      // with an outcome: reporting resolved/outcomes alone makes an
      // intervention nobody ever observed look like a 100% resolution rate.
      outcomeRate: { denominator: modernInterventions.length, resolved, unknown },
      summarySources: Object.fromEntries(summaries),
    }, null, 2));
    return;
  }

  const span = events.length > 0
    ? `${events[0].at} → ${events[events.length - 1].at}`
    : 'no events';
  console.log(`Sequence guard events — ${log}`);
  console.log(`Window: ${cutoff === null ? 'all time' : `last ${argv[argv.indexOf('--since') + 1]}`}`);
  console.log(`Span:   ${span}`);
  if (malformed > 0) console.log(`(${malformed} malformed lines skipped)`);
  console.log('');

  if (events.length === 0) {
    console.log('Nothing recorded in this window.');
    return;
  }

  console.log('By detection:');
  for (const [kind, count] of byKind) console.log(`  ${String(count).padStart(5)}  ${kind}`);

  console.log('\nBy stage:');
  for (const [action, count] of byAction) console.log(`  ${String(count).padStart(5)}  ${action}`);

  const resolvedByKind = tally(outcomes.filter((o) => o.resolved), (o) => o.detected);
  console.log('\nOutcomes:');
  if (modernInterventions.length === 0) {
    console.log('  none recorded — no modern intervention was followed by different work');
  } else {
    const rate = Math.round((resolved / modernInterventions.length) * 100);
    console.log(`  ${resolved}/${modernInterventions.length} modern interventions resolved (${rate}%)`);
    console.log(`  ${unknown} modern interventions had no terminal observation (unknown)`);
    console.log(`  ${legacyInterventions.length} legacy interventions are uncorrelatable (no ids)`);
    if (resolvedByKind.length > 0) {
      console.log('  resolved by detection:');
      for (const [kind, count] of resolvedByKind) console.log(`    ${String(count).padStart(4)}  ${kind}`);
    }
  }

  if (withSource.length > 0) {
    console.log('\nRestarts by summary source:');
    for (const [source, count] of summaries) console.log(`  ${String(count).padStart(5)}  ${source}`);
    if (restarts.length > withSource.length) {
      console.log(`  (${restarts.length - withSource.length} restart records carry no source)`);
    }
  }
}

main();