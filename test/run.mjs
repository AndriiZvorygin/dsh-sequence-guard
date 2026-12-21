// Build a testable copy of the plugin and run the suite.
//
// The plugin imports `createUserMessage` from @deepseek-ai/dsh-llm, which is not
// resolvable outside a Harness profile. This script rewrites that bare import to
// a local stub so the guard can be exercised in isolation. Everything else — the
// escalation ladder, restart path, summarizer wiring — is the real source.
import { readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const built = join(here, '.guard.mjs');

// Bare package imports resolve inside a Harness profile but not here, so each
// is rewritten to a local stub.
const STUBS = [
  ["from '@deepseek-ai/dsh-llm'", "from './stub.mjs'"],
  ["from '@deepseek-ai/dsh-home-paths'", "from './stub-paths.mjs'"],
];

const source = await readFile(join(root, 'lib', 'index.js'), 'utf8');
let built_source = source;
for (const [bare, stub] of STUBS) {
  if (!built_source.includes(bare)) {
    console.error(`test/run.mjs: expected the plugin to import ${bare}`);
    process.exit(1);
  }
built_source = built_source.replace(bare, stub);
}
// Expose the recovery function for direct testing of its cancel/settle/followup
// ordering without widening the production API.
built_source = built_source.replace(
  'async function restartTurn(ctx, agent, record, cfg, warn, stalledKey, reason, kind = \'call\', journal = {}) {',
  'export async function restartTurn(ctx, agent, record, cfg, warn, stalledKey, reason, kind = \'call\', journal = {}) {',
);
await writeFile(built, built_source);

const code = await new Promise((resolve) => {
  const child = spawn(process.execPath, [join(here, 'test.mjs')], {
    cwd: here,
    stdio: 'inherit',
  });
  child.on('close', resolve);
});

await rm(built, { force: true });
process.exit(code ?? 1);
