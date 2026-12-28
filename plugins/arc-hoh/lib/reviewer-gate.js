// Reviewer CLI path for runtimes whose subagents cannot call tools.
// The builder session still cannot accept its own freeze: the caller id and model come from the reviewer process environment.
import { readFile } from 'node:fs/promises';
import { makeTools, callerFamilyOf, callerOf } from './register.js';

export function reviewerExec(env = process.env) {
  const id = typeof env.ARC_HOH_REVIEWER_ID === 'string' ? env.ARC_HOH_REVIEWER_ID.trim() : '';
  const model = typeof env.ARC_HOH_REVIEWER_MODEL === 'string' ? env.ARC_HOH_REVIEWER_MODEL.trim() : '';
  if (!id) throw new Error('ARC_HOH_REVIEWER_ID is required');
  if (!model) throw new Error('ARC_HOH_REVIEWER_MODEL is required');
  const exec = { agent: { id, model } };
  if (!callerOf(exec) || !callerFamilyOf(exec)) throw new Error('reviewer id and a known model family are both required');
  return exec;
}

export async function runReviewerGate(args, { env = process.env, retain } = {}) {
  const exec = reviewerExec(env);
  const tools = makeTools((def) => def, env, retain ? { retain } : {});
  const gate = tools.find((t) => t.name === 'hoh_gate');
  return gate.execute(args, exec);
}

export async function readGateArgs(file) {
  const raw = file ? await readFile(file, 'utf8') : await new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(chunks.join('')));
    process.stdin.on('error', reject);
  });
  return JSON.parse(raw);
}
