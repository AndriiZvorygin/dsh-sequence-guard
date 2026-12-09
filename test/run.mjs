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

const BARE_IMPORT = "from '@deepseek-ai/dsh-llm'";
const STUB_IMPORT = "from './stub.mjs'";

const source = await readFile(join(root, 'lib', 'index.js'), 'utf8');
if (!source.includes(BARE_IMPORT)) {
  console.error(`test/run.mjs: expected the plugin to import ${BARE_IMPORT}`);
  process.exit(1);
}
await writeFile(built, source.replace(BARE_IMPORT, STUB_IMPORT));

const code = await new Promise((resolve) => {
  const child = spawn(process.execPath, [join(here, 'test.mjs')], {
    cwd: here,
    stdio: 'inherit',
  });
  child.on('close', resolve);
});

await rm(built, { force: true });
process.exit(code ?? 1);