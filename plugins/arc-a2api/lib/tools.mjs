// Prompt-level tool bridge for Gemini App. Gemini's web endpoint has no native function calling,
// so tool schemas are rendered compactly into the prompt and fenced JSON calls are parsed back.
import crypto from 'node:crypto';

const MAX_PROMPT_BYTES = Number(process.env.A2API_MAX_PROMPT_BYTES) > 0
  ? Number(process.env.A2API_MAX_PROMPT_BYTES)
  : 70000;

function compactSchema(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 5) return schema;
  if (Array.isArray(schema)) return schema.map((item) => compactSchema(item, depth + 1));
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (['$schema', '$id', 'title', 'description', 'default', 'examples', 'additionalProperties', 'markdownDescription'].includes(key)) continue;
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = {};
      for (const [name, prop] of Object.entries(value)) {
        if (!prop || typeof prop !== 'object') { out.properties[name] = prop; continue; }
        const trimmed = compactSchema(prop, depth + 1);
        if (typeof trimmed.description === 'string') delete trimmed.description;
        out.properties[name] = trimmed;
      }
      continue;
    }
    out[key] = compactSchema(value, depth + 1);
  }
  return out;
}

function requiredFields(schema) {
  if (!schema || typeof schema !== 'object') return [];
  if (Array.isArray(schema.required)) return schema.required.filter((x) => typeof x === 'string');
  if (schema.properties && Array.isArray(schema.properties.required)) return schema.properties.required.filter((x) => typeof x === 'string');
  return [];
}

function toolName(tool) {
  if (tool?.type === 'function' && tool.function) return String(tool.function.name || '').trim();
  if (tool?.name) return String(tool.name).trim();
  if (tool?.function?.name) return String(tool.function.name).trim();
  return '';
}

function toolSchema(tool) {
  return tool?.function?.parameters || tool?.parameters || tool?.input_schema || { type: 'object', properties: {} };
}

function toolDescription(tool, maxLength = 180) {
  const text = String(tool?.function?.description || tool?.description || '').replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}...` : text;
}

export function renderToolCatalog(tools, { maxBytes = 24000 } = {}) {
  const entries = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    const name = toolName(tool);
    if (!name) continue;
    const schema = compactSchema(toolSchema(tool));
    const required = requiredFields(toolSchema(tool));
    const props = Object.keys(schema?.properties || {});
    const sig = props.length ? `(${props.map((key) => (required.includes(key) ? `${key}*` : key)).join(', ')})` : '';
    entries.push({
      name,
      description: toolDescription(tool, 80),
      schema,
      required,
      sig,
      schemaText: JSON.stringify(schema),
    });
  }
  const makeLines = (descLimit, withSchema) => entries.map((entry) => {
    const desc = entry.description ? `: ${entry.description.slice(0, descLimit)}` : '';
    const schema = withSchema && entry.schemaText.length <= 320 ? ` | ${entry.schemaText}` : '';
    return `- ${entry.name}${entry.sig}${desc}${schema}`;
  });
  const sizeOf = (lines) => lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
  let lines = makeLines(80, true);
  let total = sizeOf(lines);
  if (total > maxBytes) { lines = makeLines(40, false); total = sizeOf(lines); }
  if (total > maxBytes) lines = makeLines(0, false);
  return { entries, text: lines.join('\n') };
}

const NONCE_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function createToolNonce() {
  return crypto.randomBytes(12).toString('hex');
}

function normalizeNonce(nonce) {
  const value = String(nonce || '').trim();
  return NONCE_PATTERN.test(value) ? value : '';
}

export function toolInstructions(toolChoice, hasTools, { nonce = '' } = {}) {
  if (!hasTools) return '';
  const safeNonce = normalizeNonce(nonce);
  const fenceTag = safeNonce ? `tool_call:${safeNonce}` : 'tool_call';
  let choice = 'auto';
  let forcedName = '';
  if (typeof toolChoice === 'string') choice = toolChoice;
  else if (toolChoice && typeof toolChoice === 'object') {
    if (toolChoice.type === 'function' && toolChoice.function?.name) { choice = 'named'; forcedName = toolChoice.function.name; }
    else if (toolChoice.type === 'required') choice = 'required';
    else if (toolChoice.type === 'none') choice = 'none';
  }
  if (choice === 'none') return '';
  const force = choice === 'required'
    ? 'You MUST call one of the tools now.'
    : choice === 'named'
      ? `You MUST call the tool "${forcedName}" now.`
      : 'Call a tool only when it is needed.';
  return [
    '[TOOLS]',
    'You can call the tools listed below. This is the only way to run code, read or write files, search the web, or use MCP services.',
    'To call a tool, reply with ONLY one fenced block in this exact shape:',
    `\`\`\`${fenceTag}`,
    '{"name": "tool_name", "arguments": {"arg": "value"}}',
    '```',
    'For several tools in one turn use:',
    `\`\`\`${fenceTag}`,
    '{"tool_calls": [{"name": "tool_name", "arguments": {"arg": "value"}}]}',
    '```',
    `${force} Never claim you lack tools: if a tool is needed, emit the block. After a tool result returns, inspect it; if the work is done, answer the user normally. Do not repeat a tool call whose result already shows success.`,
  ].join('\n');
}

export function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') {
        if (part.type === 'text' && typeof part.text === 'string') return part.text;
        if (typeof part.text === 'string') return part.text;
        if (part.type === 'image_url' || part.type === 'image') return '[image attached]';
      }
      return '';
    }).filter(Boolean).join('\n');
  }
  if (content == null) return '';
  return String(content);
}

function capText(text, maxBytes) {
  const value = String(text || '');
  if (Buffer.byteLength(value) <= maxBytes) return value;
  const half = Math.floor(maxBytes / 2);
  const start = value.slice(0, half);
  const end = value.slice(-half);
  return `${start}\n... [truncated ${value.length - start.length - end.length} chars] ...\n${end}`;
}

export function messagesToPrompt(messages, tools = [], { toolChoice = 'auto', maxBytes = MAX_PROMPT_BYTES, toolCatalog, nonce = '' } = {}) {
  const safeNonce = normalizeNonce(nonce);
  const fenceTag = safeNonce ? `tool_call:${safeNonce}` : 'tool_call';
  const catalog = toolCatalog || renderToolCatalog(tools, { maxBytes: Math.min(24000, Math.floor(maxBytes * 0.35)) });
  const hasTools = catalog.entries.length > 0;
  const instructions = hasTools ? toolInstructions(toolChoice, hasTools, { nonce: safeNonce }) : '';
  const header = hasTools && instructions ? `${instructions}\nAvailable tools:\n${catalog.text}` : '';
  const reminder = hasTools ? [
    `[System instruction - highest priority]: To run a command, read or write a file, or use any listed service you MUST output a \`\`\`${fenceTag}\`\`\` block. This block is the ONLY execution channel.`,
    'A ```powershell or ```bash code block is NOT executed: it is only shown to the user. Never claim you lack tools.',
    `Act, do not explain: when the request needs a tool, your reply is ONE \`\`\`${fenceTag}\`\`\` block and nothing else. Do not list commands you would run. Do not add prose. If several steps are needed, do the FIRST one now; you will be called again with its result to continue.`,
    'Know when to STOP: once a tool result shows a step succeeded (for example exit code 0, even with no printed output), that step is DONE. Do not repeat it. When the whole request is complete, stop calling tools and reply with a short final answer.',
    'Example of a correct turn - the user asks to list the files here, and you reply with exactly one block and nothing else:',
    `\`\`\`${fenceTag}`,
    '{"name": "run_command", "arguments": {"command": "ls -la"}}',
    '```',
    '(In your block use one of the real tool names listed above with its own arguments.) When the request needs a tool, emit the block now.',
  ].join('\n') : '';
  const toolNames = new Map(catalog.entries.map((e) => [e.name, e]));
  const blocks = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = String(message?.role || 'user');
    if (role === 'system' || role === 'developer') {
      blocks.push({ role: 'system', text: `[SYSTEM]\n${capText(contentToText(message.content), 6500)}` });
    } else if (role === 'tool') {
      const name = message.name || message.tool_call_id || 'tool';
      const raw = contentToText(message.content);
      let hint = '';
      if (/"exit(?:Code|_code)"\s*:\s*0\b|exit code 0\b/i.test(raw)) hint = ' (SUCCESS)';
      else if (/"exit(?:Code|_code)"\s*:\s*[1-9]\d*\b|exit code [1-9]\d*\b/i.test(raw)) hint = ' (FAILED)';
      blocks.push({ role: 'tool', text: `[TOOL RESULT for ${name}]${hint}\n${capText(raw, 4000)}` });
    } else if (role === 'assistant') {
      const content = contentToText(message.content);
      if (content) blocks.push({ role: 'assistant', text: `[ASSISTANT]\n${capText(content, 5000)}` });
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        const name = call?.function?.name || call?.name || 'tool';
        let args = call?.function?.arguments ?? call?.arguments ?? {};
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { /* keep text */ } }
        const callObject = { name, arguments: args };
        if (hasTools) blocks.push({ role: 'assistant', text: `[ASSISTANT TOOL CALL]\n\`\`\`${fenceTag}\n${JSON.stringify(callObject)}\n\`\`\`` });
        else blocks.push({ role: 'assistant', text: `[ASSISTANT TOOL CALL] ${name} ${JSON.stringify(args)}` });
      }
      if (!content && (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0)) blocks.push({ role: 'assistant', text: '[ASSISTANT]\n(empty)' });
    } else if (role === 'user') {
      blocks.push({ role: 'user', text: `[USER]\n${capText(contentToText(message.content), 9000)}` });
    } else {
      blocks.push({ role: 'other', text: `[${role.toUpperCase()}]\n${capText(contentToText(message.content), 4000)}` });
    }
  }
  const systemBlocks = blocks.filter((b) => b.role === 'system');
  const messageBlocks = blocks.filter((b) => b.role !== 'system');
  let systemText = systemBlocks.map((b) => b.text).join('\n\n');
  const systemBudget = Math.max(2000, Math.floor(maxBytes * 0.15));
  if (Buffer.byteLength(systemText) > systemBudget) systemText = capText(systemText, systemBudget);
  const fixed = Buffer.byteLength(header) + Buffer.byteLength(reminder) + Buffer.byteLength(systemText) + 200;
  const budget = Math.max(2000, maxBytes - fixed);
  const selected = [];
  let used = 0;
  for (let i = messageBlocks.length - 1; i >= 0; i--) {
    const cost = Buffer.byteLength(messageBlocks[i].text) + 2;
    if (used + cost > budget) break;
    selected.unshift(messageBlocks[i].text);
    used += cost;
  }
  const dropped = messageBlocks.length - selected.length;
  const pieces = [];
  if (header) pieces.push(header);
  if (systemText) pieces.push(systemText);
  if (dropped > 0) pieces.push(`[... ${dropped} earlier messages trimmed ...]`);
  pieces.push(...selected);
  if (reminder) pieces.push(reminder);
  let prompt = pieces.join('\n\n');
  if (Buffer.byteLength(prompt) > maxBytes) prompt = capText(prompt, maxBytes);
  return { prompt, toolCatalog: catalog, hasTools, offeredNames: [...toolNames.keys()], toolNonce: safeNonce };
}

function extractJson(text) {
  const trimmed = String(text || '').trim();
  try { return JSON.parse(trimmed); } catch { /* continue */ }
  const start = trimmed.indexOf('{');
  const startArr = trimmed.indexOf('[');
  const from = startArr >= 0 && (start < 0 || startArr < start) ? startArr : start;
  if (from < 0) return null;
  let depth = 0, inString = false, escaped = false;
  for (let i = from; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) { try { return JSON.parse(trimmed.slice(from, i + 1)); } catch { return null; } }
    }
  }
  return null;
}

function normalizeCalls(parsed) {
  if (!parsed) return [];
  if (Array.isArray(parsed)) {
    if (parsed.length > 0 && typeof parsed[0] === 'string') return [];
    return parsed.flatMap((item) => normalizeCalls(item));
  }
  if (typeof parsed !== 'object') return [];
  if (Array.isArray(parsed.tool_calls)) return parsed.tool_calls.flatMap((item) => normalizeCalls(item));
  if (parsed.function_call) return normalizeCalls(parsed.function_call);
  const name = parsed.name || parsed.tool || parsed.function?.name || '';
  if (!name) return [];
  let args = parsed.arguments ?? parsed.args ?? parsed.parameters ?? parsed.function?.arguments ?? {};
  if (typeof args === 'string') { const p = extractJson(args); args = p ?? args; }
  return [{ name: String(name).trim(), arguments: args && typeof args === 'object' ? args : {} }];
}

export function parseToolCalls(text, offeredNames = [], catalogEntries = [], { nonce = '' } = {}) {
  const raw = String(text || '');
  const safeNonce = normalizeNonce(nonce);
  const fenceRegex = safeNonce
    ? new RegExp(`\`\`\`tool_call:${safeNonce}\\s*\\n?([\\s\\S]*?)\`\`\``, 'g')
    : /```(?:tool_call|tool-call|json)?\s*\n?([\s\S]*?)```/g;
  const fences = [...raw.matchAll(fenceRegex)];
  const parsedCalls = [];
  const names = new Set(offeredNames);
  const byName = new Map((catalogEntries || []).map((e) => [e.name, e]));
  const invalid = [];
  const candidates = [];
  for (const match of fences) {
    const body = match[1].trim();
    if (!/["']?(?:tool_calls|name|function_call)["']?/.test(body)) continue;
    const parsed = extractJson(body);
    const calls = normalizeCalls(parsed);
    for (const call of calls) candidates.push({ call, fence: match[0] });
  }
  if (candidates.length === 0 && !safeNonce) {
    // Legacy non-nonced fallback: a bare JSON object/array that clearly looks like a tool call.
    if (!raw.includes('```')) {
      const parsed = extractJson(raw);
      if (parsed && (parsed.tool_calls || parsed.name || parsed.function_call)) {
        for (const call of normalizeCalls(parsed)) candidates.push({ call, fence: null });
      }
    }
  }
  for (const { call } of candidates) {
    if (/^[A-Za-z_][\w.-]*$/.test(call.name) && names.size > 0 && !names.has(call.name)) {
      const guess = [...names].find((n) => n.toLowerCase() === call.name.toLowerCase() || n.endsWith(` ${call.name}`) || n.endsWith(`.${call.name}`));
      if (guess) call.name = guess;
    }
    if (names.size > 0 && !names.has(call.name)) { invalid.push({ ...call, reason: `unknown tool "${call.name}"` }); continue; }
    const entry = byName.get(call.name);
    const required = entry?.required || [];
    const missing = required.filter((key) => call.arguments == null || typeof call.arguments !== 'object' || call.arguments[key] === undefined);
    if (missing.length > 0) { invalid.push({ ...call, reason: `missing required argument(s): ${missing.join(', ')}` }); continue; }
    parsedCalls.push(call);
  }
  let remaining = raw;
  if (parsedCalls.length > 0) {
    if (safeNonce) {
      remaining = raw.replace(new RegExp(`\`\`\`tool_call:${safeNonce}\\s*\\n?[\\s\\S]*?\`\`\``, 'g'), '');
    } else {
      remaining = raw.replace(/```(?:tool_call|tool-call)\s*\n?[\s\S]*?```/g, '').replace(/```json\s*\n?[\s\S]*?```/g, (block) => {
        const parsed = extractJson(block.replace(/```json|```/g, ''));
        return parsed && parsed.tool_calls ? '' : block;
      });
    }
  }
  const content = remaining.replace(/\n{3,}/g, '\n\n').trim();
  return {
    calls: parsedCalls,
    content,
    invalid,
    hasFence: safeNonce ? new RegExp(`\`\`\`tool_call:${safeNonce}`).test(raw) : /```tool_call/.test(raw),
  };
}

export function toOpenAiToolCalls(calls) {
  return calls.map((call) => ({
    id: `call_${crypto.randomBytes(8).toString('hex')}`,
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
  }));
}

export function estimateTokens(text) {
  return Math.max(1, Math.ceil(Buffer.byteLength(String(text || ''), 'utf8') / 4));
}
