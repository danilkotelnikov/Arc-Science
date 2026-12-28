#!/usr/bin/env node
// Independent reviewer entry for hoh_gate when a subagent cannot call tools.
// Usage:
//   $env:ARC_HOH_REVIEWER_ID='rev-gemini'
//   $env:ARC_HOH_REVIEWER_MODEL='gemini-4-carbon'
//   node plugins/arc-hoh/bin/hoh-gate.mjs --file gate-args.json
import { readGateArgs, runReviewerGate } from '../lib/reviewer-gate.js';

const fileFlag = process.argv.indexOf('--file');
const file = fileFlag >= 0 ? process.argv[fileFlag + 1] : null;

try {
  const args = await readGateArgs(file);
  const result = await runReviewerGate(args);
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exit(result.verdict === 'accepted' ? 0 : 2);
} catch (err) {
  process.stderr.write(String((err && err.message) || err) + '\n');
  process.exit(1);
}
