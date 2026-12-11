// Stub for @deepseek-ai/dsh-home-paths: events go to a temp file the tests can
// read back, so the stats path is exercised without touching a real DSH home.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const EVENT_LOG = process.env.SEQUENCE_GUARD_EVENT_LOG
  ?? join(tmpdir(), `sequence-guard-events-${process.pid}.jsonl`);

export function dshHomePath(...segments) {
  if (segments[0] === 'sequence-guard-events.jsonl') return EVENT_LOG;
  return join(tmpdir(), ...segments);
}
