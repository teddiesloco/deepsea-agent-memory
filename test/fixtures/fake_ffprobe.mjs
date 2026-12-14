#!/usr/bin/env node
// Fake ffprobe for tests: reads "duration=<seconds>" from the input file and prints it. Exits 1 when the file has no marker.
import { appendFileSync, readFileSync } from 'node:fs';

if (process.env.FAKE_TOOL_LOG) appendFileSync(process.env.FAKE_TOOL_LOG, `${JSON.stringify(['ffprobe', ...process.argv.slice(2)])}\n`);

const file = process.argv[process.argv.length - 1];
const match = /duration=(\d+(?:\.\d+)?)/.exec(readFileSync(file, 'latin1'));
if (!match) {
  process.stderr.write('invalid data found when processing input\n');
  process.exit(1);
}
process.stdout.write(`${match[1]}\n`);
