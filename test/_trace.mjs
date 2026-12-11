import { readFile } from 'node:fs/promises';
import { EVENT_LOG } from './test/stub-paths.mjs';
const lines = (await readFile(EVENT_LOG,'utf8')).trim().split('\n').filter(Boolean).map(l=>JSON.parse(l));
// Show the last 6 events to see the sequence.
for (const e of lines.slice(-6)) console.log(JSON.stringify(e));
