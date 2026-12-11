#!/usr/bin/env node
/**
 * Summarise the sequence guard's event log.
 *
 * The plugin appends one JSON line per detection, intervention and outcome to
 * `$DSH_HOME/sequence-guard-events.jsonl`. This folds that into the numbers worth
 * looking at: what fires, how far up the ladder it gets, whether interventions
 * resolve, and where they do not.
 *
 * Usage:
 *   node tools/stats.mjs              # all recorded events
 *   node tools/stats.mjs --since 24h  # only the last 24 hours
 *   node tools/stats.mjs --json       # machine-readable output
 */

import { readFileSync, existsSync } from 'node:fs';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';

const LOG = dshHomePath('sequence-guard-events.jsonl');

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
function readEvents(cutoff) {
  if (!existsSync(LOG)) return null;
  const events = [];
  let malformed = 0;
  for (const line of readFileSync(LOG, 'utf8').split('\n')) {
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
  const read = readEvents(cutoff);

  if (read === null) {
    console.log(`No event log at ${LOG}.`);
    console.log('It is created on the first detection.');
    return;
  }

  const { events, malformed } = read;
  const interventions = events.filter((e) => e.kind !== 'outcome');
  const outcomes = events.filter((e) => e.kind === 'outcome');
  const resolved = outcomes.filter((o) => o.resolved).length;

  // An intervention with no recorded outcome means the agent never did different
  // work afterwards — either the turn ended or it kept looping. That is the number
  // worth watching, not the raw fire count.
  const byKind = tally(interventions, (e) => e.kind);
  const byAction = tally(interventions, (e) => `${e.kind}/${e.action}`);
  const restarts = interventions.filter((e) => e.action === 'restart' || e.action === 'cancel');
  // Only the cancel record carries a summary source; count those and report the
  // rest as unattributed rather than inventing a bucket.
  const withSource = restarts.filter((e) => e.source);
  const summaries = tally(withSource, (e) => e.source);

  if (asJson) {
    console.log(JSON.stringify({
      log: LOG,
      window: cutoff === null ? 'all' : `since ${new Date(cutoff).toISOString()}`,
      total: events.length,
      malformed,
      byKind: Object.fromEntries(byKind),
      byAction: Object.fromEntries(byAction),
      outcomes: { recorded: outcomes.length, resolved },
      restarts: restarts.length,
      summarySources: Object.fromEntries(summaries),
    }, null, 2));
    return;
  }

  const span = events.length > 0
    ? `${events[0].at} → ${events[events.length - 1].at}`
    : 'no events';
  console.log(`Sequence guard events — ${LOG}`);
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
  if (outcomes.length === 0) {
    console.log('  none recorded — no intervention was followed by different work');
  } else {
    const rate = Math.round((resolved / outcomes.length) * 100);
    console.log(`  ${resolved}/${outcomes.length} interventions resolved (${rate}%)`);
    console.log(`  ${interventions.length - outcomes.length} had no recorded follow-up`);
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