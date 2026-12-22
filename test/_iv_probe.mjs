// Helper for G6.1: build the stubbed guard, drive one exact-repeat steer
// (run of 4), and print the intervention id of the journal row. Run as its
// own process so the module-level counter starts fresh, exactly as after a
// guard restart. The journal path comes from SEQUENCE_GUARD_EVENT_LOG.
import { readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const built = join(here, `.iv-probe-${process.pid}.mjs`);
const STUBS = [
  ["from '@deepseek-ai/dsh-llm'", "from './stub.mjs'"],
  ["from '@deepseek-ai/dsh-home-paths'", "from './stub-paths.mjs'"],
];
let builtSource = await readFile(join(root, 'lib', 'index.js'), 'utf8');
for (const [bare, stub] of STUBS) builtSource = builtSource.replace(bare, stub);
await writeFile(built, builtSource);
const { apply } = await import(pathToFileURL(built).href);
const { EVENT_LOG } = await import('./stub-paths.mjs');

const agent = {
  id: 'agent-iv-probe',
  session: { id: 'agent-iv-probe', header: { origin: 'root', cwd: '/workspace/project' }, isOwnSeq: () => false, log: [] },
  model: { current: () => ({ provider: 'test-provider', model: 'test-model' }), select() {} },
  phase: { kind: 'working' },
  steered: [], cancelled: [], followups: [],
  steer(msg) { this.steered.push(msg); },
  cancel(cause, opts) { this.cancelled.push({ cause, opts }); setTimeout(() => { this.phase = { kind: 'idle' }; }, 20); },
  followup(msg) { this.followups.push(msg); },
};
const listeners = {};
const ctx = {
  logger: { warn() {} },
  systemPrompt: { section() {} },
  on(ev, fn) { (listeners[ev] ??= []).push(fn); },
  inject(_deps, fn) { fn({ systemPrompt: { section() {} } }); },
  tools: { guard() {} },
  get(name) { if (name === 'agents') return { get: (id) => (id === agent.id ? agent : undefined) }; return undefined; },
};
apply(ctx, { repeatThreshold: 3, summarizer: { enabled: false } });
for (let i = 0; i < 4; i++) {
  for (const fn of listeners['tools/result'] ?? []) {
    fn({ agent, name: 'bash', arguments: { command: 'cat x' } }, { text: 'same' });
  }
  await new Promise((r) => setTimeout(r, 0));
}
await new Promise((r) => setTimeout(r, 40));
const rows = (await readFile(EVENT_LOG, 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
console.log(rows.find((e) => e.kind === 'exact-repeat')?.iv ?? '');
await rm(built, { force: true });
