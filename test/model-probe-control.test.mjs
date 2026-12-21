import { readColour, reasoningText } from '../lib/model-probe.mjs';

const checks = [];
const check = (name, run) => checks.push([name, run]);

check('a right colour answer is accepted', () => {
  if (readColour('Green', 'green') !== true) throw new Error('missed a right answer');
});
check('a wrong colour answer is rejected', () => {
  if (readColour('Black', 'green') !== false) throw new Error('accepted a wrong answer');
});
check('a refusal is read as no image channel', () => {
  if (readColour('I cannot see the image', 'green') !== false) throw new Error('accepted a refusal');
});
check('reasoning_content is found', () => {
  if (reasoningText({ reasoning_content: 't' }) !== 't') throw new Error('missed reasoning_content');
});
check('reasoning is found', () => {
  if (reasoningText({ reasoning: 'h' }) !== 'h') throw new Error('missed reasoning');
});
check('content alone is not reasoning', () => {
  if (reasoningText({ content: 'a' }) !== '') throw new Error('mistook content for reasoning');
});

let bad = 0;
for (const [name, run] of checks) {
  try {
    run();
    console.log(`ok   ${name}`);
  } catch (error) {
    bad += 1;
    console.error(`FAIL ${name}: ${error.message}`);
  }
}
console.log(`\n${checks.length - bad}/${checks.length} control checks passed`);
process.exitCode = bad > 0 ? 1 : 0;