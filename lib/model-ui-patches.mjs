/**
 * Model list, subagent, coding-view, and command-run UI patches.
 * Applied from tools/build.mjs against pristine @deepseek-ai paths.
 */

const DS = 'dsh/node_modules/@deepseek-ai/';

function replaceOnce(code, find, repl, what) {
  const n = code.split(find).length - 1;
  if (n !== 1) throw new Error(`model-ui-patches: ${what}: expected 1 match, found ${n}`);
  return code.replace(find, () => repl);
}

const FAMILY_HELPERS = `
		function _arcStripSettings(name) {
			return String(name || "").replace(/\\s*\\([^)]*\\)/g, "").replace(/\\s{2,}/g, " ").trim();
		}
		function _arcCatalogFamily(modelId) {
			let raw = String(modelId || "").trim().toLowerCase();
			if (raw.startsWith("agy:")) raw = raw.slice(4);
			raw = raw.replace(/^(boundless|obscurify|refuseless-ai|crow-llm|numes|coarena|cammut-router|openrouter|litellm|meta|antigravity|a2api|subq|fortytwo|hinoki|aq|astorias|lyber|tee)\\//, "");
			if (/hinoki|\\bho1\\b/.test(raw)) return "Hinoki";
			if (/laser[-_]?blue|\\blaser\\b|fortytwo/.test(raw)) return "Laser Blue";
			if (/orcacyber/.test(raw)) return "OrcaCyber";
			if (/cyber-v1|cyberheabsy|cybersecurity/.test(raw)) return "Cyber";
			if (/abliterat/.test(raw) && !/deepseek|kimi|qwen|glm|ergo/.test(raw)) return "Abliteration";
			if (/\\bergo\\b|ergo-1/.test(raw)) return "Ergo";
			if (/deepseek|large-flash|lossless-csf/.test(raw)) return "DeepSeek";
			if (/\\bglm\\b|glm-5|glm-4|apex/.test(raw)) return "GLM";
			if (/kimi|k3\\.1|k3-1/.test(raw)) return "Kimi";
			if (/minimax|m3\\.1|m4/.test(raw)) return "MiniMax";
			if (/qwen/.test(raw)) return "Qwen";
			if (/gemma/.test(raw)) return "Gemma";
			if (/gemini/.test(raw)) return "Gemini";
			if (/claude|sonnet|opus|haiku|fable/.test(raw)) return "Claude";
			if (/muse|wonder|spark|ember/.test(raw)) return "Muse";
			if (/gpt-|openai/.test(raw)) return "GPT";
			return "Other";
		}
		function _arcFamilyOrder(label) {
			return ["Hinoki","Laser Blue","OrcaCyber","Cyber","GLM","DeepSeek","Qwen","Kimi","MiniMax","Ergo","Abliteration","Gemma","Claude","GPT","Gemini","Muse","Other"].indexOf(label);
		}
		function _arcRegroupByFamily(groups) {
			const buckets = new Map();
			for (const group of groups) {
				for (const model of group.models) {
					const family = _arcCatalogFamily(model.id);
					if (!buckets.has(family)) buckets.set(family, []);
					buckets.get(family).push({
						...model,
						name: _arcStripSettings(model.name || model.id),
						providerId: group.id,
						providerName: group.provider?.name || group.name || group.id
					});
				}
			}
			return [...buckets.entries()].sort((a, b) => _arcFamilyOrder(a[0]) - _arcFamilyOrder(b[0])).map(([family, models]) => ({
				id: "family:" + family,
				name: family,
				provider: { id: "family:" + family, name: family },
				models
			}));
		}
`;

export function applyModelUiPatches({ text, put, must, mustParse, report }) {
  {
    const p = DS + 'dsh-client-ui-model-selection/lib/client.js';
    let s = text(p);
    s = replaceOnce(
      s,
      '\t\tfunction orderModelProviders(groups) {',
      `${FAMILY_HELPERS}\n\t\tfunction orderModelProviders(groups) {`,
      'model-selection family helpers',
    );
    s = replaceOnce(
      s,
      `\t\t\tconst filteredGroups = (0, react.useMemo)(() => groups.map((group) => ({\n\t\t\t\t...group,\n\t\t\t\tmodels: (0, _deepseek_ai_dsh_client_ui_primitives.rankByName)(group.models, showSearch ? query.trim() : "")\n\t\t\t})).filter((group) => group.models.length > 0), [`,
      `\t\t\tconst filteredGroups = (0, react.useMemo)(() => _arcRegroupByFamily(groups.map((group) => ({\n\t\t\t\t...group,\n\t\t\t\tmodels: (0, _deepseek_ai_dsh_client_ui_primitives.rankByName)(group.models, showSearch ? query.trim() : "")\n\t\t\t}))).filter((group) => group.models.length > 0), [`,
      'model-selection regroup by family',
    );
    s = replaceOnce(
      s,
      'onClick: () => {\n\t\t\t\t\t\t\t\t\t\t\t\t\t\tchoose({\n\t\t\t\t\t\t\t\t\t\t\t\t\t\t\tprovider: group.id,\n\t\t\t\t\t\t\t\t\t\t\t\t\t\t\tmodel: model.id\n\t\t\t\t\t\t\t\t\t\t\t\t\t\t});',
      'onClick: () => {\n\t\t\t\t\t\t\t\t\t\t\t\t\t\tchoose({\n\t\t\t\t\t\t\t\t\t\t\t\t\t\t\tprovider: model.providerId || group.id,\n\t\t\t\t\t\t\t\t\t\t\t\t\t\t\tmodel: model.id\n\t\t\t\t\t\t\t\t\t\t\t\t\t\t});',
      'model-selection choose uses original provider id',
    );
    s = replaceOnce(
      s,
      'const selected = state.current?.provider === group.id && state.current.model === model.id;',
      'const selected = state.current?.provider === (model.providerId || group.id) && state.current.model === model.id;',
      'model-selection selected uses original provider id',
    );
    s = replaceOnce(
      s,
      'pending?.provider === group.id && pending.model === model.id',
      'pending?.provider === (model.providerId || group.id) && pending.model === model.id',
      'model-selection pending uses original provider id',
    );
    mustParse(s, p);
    put(p, s);
  }

  {
    const p = DS + 'dsh-tool-subagent/lib/index.js';
    let s = text(p);
    s = replaceOnce(
      s,
      'text: `started subagent ${value.subagentId}`',
      'text: `started subagent ${value.subagentId} | caller ${value.callerProvider || "inherit"}/${value.callerModel || "inherit"} | model ${value.provider || args.provider || "inherit"}/${value.model || args.model || "inherit"} | role ${value.role || args.agent_preset || args.description || "worker"} | context ${String(value.context || args.prompt || "").slice(0, 240)}`',
      'subagent output shows caller, model, role, and context',
    );
    s = replaceOnce(s, 'render: (_args, value) => [{', 'render: (args, value) => [{', 'subagent render receives args');
    s = replaceOnce(
      s,
      `\t\t\t\t\t\tproperties: {\n\t\t\t\t\t\t\tkind: {\n\t\t\t\t\t\t\t\ttype: "string",\n\t\t\t\t\t\t\t\trequired: true,\n\t\t\t\t\t\t\t\tconst: "activation"\n\t\t\t\t\t\t\t},\n\t\t\t\t\t\t\tsubagentId: {\n\t\t\t\t\t\t\t\ttype: "string",\n\t\t\t\t\t\t\t\trequired: true\n\t\t\t\t\t\t\t}\n\t\t\t\t\t\t}`,
      `\t\t\t\t\t\tproperties: {\n\t\t\t\t\t\t\tkind: {\n\t\t\t\t\t\t\t\ttype: "string",\n\t\t\t\t\t\t\t\trequired: true,\n\t\t\t\t\t\t\t\tconst: "activation"\n\t\t\t\t\t\t\t},\n\t\t\t\t\t\t\tsubagentId: {\n\t\t\t\t\t\t\t\ttype: "string",\n\t\t\t\t\t\t\t\trequired: true\n\t\t\t\t\t\t\t},\n\t\t\t\t\t\t\tcallerProvider: { type: "string" },\n\t\t\t\t\t\t\tcallerModel: { type: "string" },\n\t\t\t\t\t\t\tprovider: { type: "string" },\n\t\t\t\t\t\t\tmodel: { type: "string" },\n\t\t\t\t\t\t\trole: { type: "string" },\n\t\t\t\t\t\t\tcontext: { type: "string" }\n\t\t\t\t\t\t}`,
      'subagent output schema allows caller and child route fields',
    );
    s = replaceOnce(
      s,
      '})).childId\n\t\t\t\t\t};',
      '})).childId,\n\t\t\t\t\t\tcallerProvider: parentOptions.provider,\n\t\t\t\t\t\tcallerModel: parentOptions.model,\n\t\t\t\t\t\tprovider: requestedChildAgentOptions?.provider || parentOptions.provider,\n\t\t\t\t\t\tmodel: requestedChildAgentOptions?.model || parentOptions.model,\n\t\t\t\t\t\trole: args.agent_preset || args.description || "worker",\n\t\t\t\t\t\tcontext: String(args.prompt || "").slice(0, 240)\n\t\t\t\t\t};',
      'subagent execute returns caller, model, role, and context',
    );
    mustParse(s, p);
    put(p, s);
  }

  {
    const p = DS + 'dsh-client-ui-tool/lib/client.js';
    let s = text(p);
    s = replaceOnce(
      s,
      'const started = /^started (background subagent job|subagent) (\\S+)$/u.exec(text);',
      'const started = /^started (background subagent job|subagent) (\\S+)(?: \\| caller ([^|]+) \\| model ([^|]+) \\| role ([^|]+) \\| context ([\\s\\S]*))?$/u.exec(text);',
      'tool UI parse subagent caller model role context',
    );
    s = replaceOnce(
      s,
      'label: t(started[1] === "subagent" ? "detail.field.agent" : "detail.field.job"),\n\t\t\t\t\t\tvalue: started[2] ?? ""\n\t\t\t\t\t}]);',
      'label: t(started[1] === "subagent" ? "detail.field.agent" : "detail.field.job"),\n\t\t\t\t\t\tvalue: started[2] ?? ""\n\t\t\t\t\t}, {\n\t\t\t\t\t\tlabel: "Caller",\n\t\t\t\t\t\tvalue: (started[3] || "inherit").trim()\n\t\t\t\t\t}, {\n\t\t\t\t\t\tlabel: "Model",\n\t\t\t\t\t\tvalue: (started[4] || ((arg(args, "provider") || "inherit") + "/" + (arg(args, "model") || "inherit"))).trim()\n\t\t\t\t\t}, {\n\t\t\t\t\t\tlabel: "Role",\n\t\t\t\t\t\tvalue: (started[5] || arg(args, "agent_preset") || arg(args, "description") || "worker").trim()\n\t\t\t\t\t}, {\n\t\t\t\t\t\tlabel: "Context",\n\t\t\t\t\t\tvalue: (started[6] || arg(args, "prompt") || "").trim()\n\t\t\t\t\t}]);',
      'tool UI show subagent caller model role context',
    );
    s = replaceOnce(
      s,
      'const split = line.indexOf(" — ");',
      'const split = line.indexOf(" — ") >= 0 ? line.indexOf(" — ") : line.indexOf(", ");',
      'tool UI list_subagent_models accepts comma separator',
    );
    mustParse(s, p);
    put(p, s);
  }

  {
    const p = DS + 'dsh-client-ui-trajectory/lib/client.js';
    let s = text(p);
    s = replaceOnce(
      s,
      `\t\t\t\t\t(0, react_jsx_runtime.jsx)(InspectorCopyButton, {\n\t\t\t\t\t\ttext: showJson ? program.rawInput : program.source,\n\t\t\t\t\t\tlabel: t(showJson ? "copy.json" : "code.copySource"),\n\t\t\t\t\t\tt\n\t\t\t\t\t})`,
      `\t\t\t\t\t(0, react_jsx_runtime.jsx)(InspectorCopyButton, {\n\t\t\t\t\t\ttext: showJson ? program.rawInput : program.source,\n\t\t\t\t\t\tlabel: t(showJson ? "copy.json" : "code.copySource"),\n\t\t\t\t\t\tt\n\t\t\t\t\t}),\n\t\t\t\t\t(0, react_jsx_runtime.jsx)("button", {\n\t\t\t\t\t\ttype: "button",\n\t\t\t\t\t\tclassName: TrajectoryTable_module_css_default.programAction,\n\t\t\t\t\t\t"data-arc-run-command": "true",\n\t\t\t\t\t\t"aria-label": "Run",\n\t\t\t\t\t\ttitle: "Run",\n\t\t\t\t\t\tonClick: () => {\n\t\t\t\t\t\t\tconst command = showJson ? program.rawInput : program.source;\n\t\t\t\t\t\t\tglobalThis.__ARC_RUN_COMMAND__?.(command, program.language || "");\n\t\t\t\t\t\t},\n\t\t\t\t\t\tchildren: "Run"\n\t\t\t\t\t})`,
      'trajectory code view Run button',
    );
    mustParse(s, p);
    put(p, s);
  }

  {
    const p = DS + 'dsh-web-app/cordis.patch.yml';
    let s = text(p);
    const re = /(\n {4}- id: ui-settings-subagent\r?\n {6}name: [^\r\n]+(\r?\n))( {6}disabled: true\r?\n)?/;
    must(re.test(s), 'ui-settings-subagent row missing');
    s = s.replace(re, (m, a) => a);
    put(p, s);
  }

  report.push('model list grouped by family; labels keep the average; subagent cards show caller, model, role, and context; coding view Run is wired');
}
