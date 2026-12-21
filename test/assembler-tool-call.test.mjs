// A stream can carry a tool call with an empty id, an empty placeholder name, or no name at all.
// The assembler must drop a call that cannot be dispatched and give every other call a stable id.
// Run: node test/assembler-tool-call.test.mjs [build/app.asar]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openAsar } from "../lib/asar.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const a = openAsar(path.resolve(process.argv[2] || path.join(root, "build", "app.asar")));
const bundle = a.read(a.byPath.get("arc/node_modules/@arc-harness/arc-llm/lib/index.js")).toString("utf8");
const parserPath = "arc/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js";
const parser = a.byPath.has(parserPath) ? a.read(a.byPath.get(parserPath)).toString("utf8") : "";

const start = bundle.indexOf("var BlockAssembler = class {");
const end = bundle.indexOf("\n\t}\n};", bundle.indexOf("message(source) {"));
if (start < 0 || end < 0) throw new Error("BlockAssembler missing from the built archive");

const brandString = (value) => value;
const assertNever = (chunk) => { throw new Error(`unexpected chunk ${JSON.stringify(chunk)}`); };
const createAssistantMessage = ({ content, source: attribution }) => ({ role: "assistant", content, source: attribution });
const code = bundle.slice(start, end) + "\n\t}\n};";
const BlockAssembler = new Function("brandString", "assertNever", "createAssistantMessage", `${code}\nreturn BlockAssembler;`)(brandString, assertNever, createAssistantMessage);

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name} :: ${error.message}`);
  }
}
function expect(actual, wanted, label) {
  const a = JSON.stringify(actual);
  const w = JSON.stringify(wanted);
  if (a !== w) throw new Error(`${label}: got ${a}, want ${w}`);
}

check("a placeholder tool call produces no tool-call block", () => {
  const assembler = new BlockAssembler();
  assembler.push({ type: "block-start", index: 0, blockType: "text" });
  assembler.push({ type: "text-delta", index: 0, text: "hello" });
  assembler.push({ type: "block-start", index: 1, blockType: "tool-call" });
  assembler.push({ type: "tool-call-delta", index: 1, id: "", name: "", argumentsDelta: "{}" });
  assembler.push({ type: "block-end", index: 1, block: { type: "tool-call", id: "", name: "", arguments: "{}" } });
  assembler.push({ type: "finish", reason: { kind: "tool-calls" }, replayState: { response: { stopReason: "toolUse" }, blocks: [{ type: "text" }, { type: "tool-call" }] } });
  expect(assembler.blocks(), [{ type: "text", text: "hello" }], "blocks");
  expect(assembler.message({ provider: "p", model: "m" }).content, [{ type: "text", text: "hello" }], "message");
  expect(assembler.replayState.blocks, [{ type: "text" }], "replay entries pruned with the block");
});

check("a named call without an id keeps the name and gets a stable id", () => {
  const assembler = new BlockAssembler();
  assembler.push({ type: "block-start", index: 0, blockType: "tool-call" });
  assembler.push({ type: "tool-call-delta", index: 0, id: "", name: "pwsh", argumentsDelta: '{"command":"ls"}' });
  assembler.push({ type: "block-end", index: 0, block: { type: "tool-call", id: "", name: "pwsh", arguments: '{"command":"ls"}' } });
  const blocks = assembler.blocks();
  expect(blocks.length, 1, "one block");
  expect(blocks[0].name, "pwsh", "name");
  if (typeof blocks[0].id !== "string" || !blocks[0].id.startsWith("call-0")) throw new Error(`id ${blocks[0].id}`);
});

check("an assembled call without an id gets a stable id", () => {
  const assembler = new BlockAssembler();
  assembler.push({ type: "block-start", index: 0, blockType: "tool-call" });
  assembler.push({ type: "tool-call-delta", index: 0, id: "", name: "read", argumentsDelta: "{}" });
  const blocks = assembler.blocks();
  expect(blocks.length, 1, "one block");
  if (typeof blocks[0].id !== "string" || !blocks[0].id.startsWith("call-0")) throw new Error(`id ${blocks[0].id}`);
});

check("a call that carries an id keeps it", () => {
  const assembler = new BlockAssembler();
  assembler.push({ type: "block-start", index: 0, blockType: "tool-call" });
  assembler.push({ type: "tool-call-delta", index: 0, id: "call_x", name: "pwsh", argumentsDelta: "{}" });
  assembler.push({ type: "block-end", index: 0, block: { type: "tool-call", id: "call_x", name: "pwsh", arguments: "{}" } });
  expect(assembler.blocks(), [{ type: "tool-call", id: "call_x", name: "pwsh", arguments: "{}" }], "call");
});

check("max-token truncation still drops every tool call", () => {
  const assembler = new BlockAssembler();
  assembler.push({ type: "block-start", index: 0, blockType: "tool-call" });
  assembler.push({ type: "tool-call-delta", index: 0, id: "call_x", name: "pwsh", argumentsDelta: "{}" });
  assembler.push({ type: "finish", reason: { kind: "max-tokens" } });
  expect(assembler.blocks(), [], "dropped");
});

check("the provider stream skips an empty placeholder until a real delta arrives", () => {
  const markers = [
    "// An empty placeholder carries no call; only a real delta may open a tool call block.",
    "if (!toolCall.id && !toolCall.function?.name && !toolCall.custom?.name && !toolCall.function?.arguments && !toolCall.custom?.input) continue;"
  ];
  for (const marker of markers) if (!parser.includes(marker)) throw new Error("missing: " + marker);
});

a.close();
if (failures > 0) process.exit(1);
