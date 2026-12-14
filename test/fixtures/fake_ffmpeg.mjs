#!/usr/bin/env node
// Fake ffmpeg for tests: writes a dummy frame (.jpg) or audio (.wav) to the last argument. The input file may contain
// "noaudio" to make audio extraction fail like a video without a sound track.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (process.env.FAKE_TOOL_LOG) appendFileSync(process.env.FAKE_TOOL_LOG, `${JSON.stringify(['ffmpeg', ...args])}\n`);
const out = args[args.length - 1];
const input = args[args.indexOf('-i') + 1];
if (out.endsWith('.wav')) {
  if (readFileSync(input, 'latin1').includes('noaudio')) {
    process.stderr.write('output file does not contain any stream\n');
    process.exit(1);
  }
  writeFileSync(out, 'RIFFfakeWAVE');
} else {
  writeFileSync(out, 'fake-jpeg-frame');
}
