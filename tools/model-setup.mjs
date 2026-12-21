// Set up one model from its id alone.
//   node tools/model-setup.mjs --provider crowllm --base-url https://crowllm.com/v1 --key-env CROW_LLM_API_KEY \
//        --model <id> [--model <id> ...] [--display "CrowLLM"] [--dry]
//
// A person pastes an id. This tool asks the endpoint what the id can do, prints what it measured, and (unless --dry is
// given) prints the provider block to paste into cordis.patch.yml. It writes no file: the profile is the app's, and the
// person or the agent applies the block. Reading a profile needs no network; the probe is the only part that does.
//
// The credential is read from the named environment variable or, when that is unset, from ~/.arc/.credentials.yaml. A
// secret is never printed: the report names the variable, not its value.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { probeModel } from '../lib/model-probe-run.mjs';
import { routeFor, describe } from '../lib/model-autosetup.mjs';
import { prettyName } from '../lib/model-autofetch.mjs';

const require = createRequire(import.meta.url);

/** The YAML writer. The profile ships `yaml`, so the tool borrows it instead of hand-rolling a serialiser. */
let stringifyYaml;
try {
  ({ stringify: stringifyYaml } = require('yaml'));
} catch {
  // the profile copy is the one the app itself loads; it is used when this folder has no package of its own
  const installed = path.join(os.homedir(), '.arc', 'profiles', 'desktop', 'node_modules', 'yaml');
  ({ stringify: stringifyYaml } = require(installed));
}

/**
 * Read the command line into the facts a setup needs.
 * @param argv - the arguments after the script name.
 * @returns the request.
 */
function parseArgs(argv) {
  const request = { models: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    const take = () => {
      index += 1;
      return value;
    };
    if (flag === '--provider') request.provider = take();
    else if (flag === '--base-url') request.baseURL = take();
    else if (flag === '--key-env') request.keyEnv = take();
    else if (flag === '--display') request.displayName = take();
    else if (flag === '--api') request.api = take();
    else if (flag === '--model') request.models.push(take());
    else if (flag === '--dry') request.dry = true;
    else if (flag === '--help' || flag === '-h') request.help = true;
    else throw new Error(`unknown option: ${flag}`);
  }
  return request;
}

/**
 * The credential for a route: the environment first, then the credential store the app reads.
 *
 * The store keeps a `refs` map from variable name to the secret, and that is the only shape read here. A secret is
 * never printed: the report names the variable, not its value.
 * @param keyEnv - the variable name the profile points at.
 * @returns the secret, or `undefined` when no place has it.
 */
function credential(keyEnv) {
  const fromEnv = process.env[keyEnv];
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  const file = path.join(os.homedir(), '.arc', '.credentials.yaml');
  if (!fs.existsSync(file)) return undefined;
  let store;
  try {
    store = require(path.join(os.homedir(), '.arc', 'profiles', 'desktop', 'node_modules', 'yaml')).parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  const ref = store?.refs?.[keyEnv];
  if (typeof ref === 'string' && ref.length > 0) return ref;
  const record = store?.records?.[keyEnv];
  const secret = record?.payload?.value ?? record?.payload?.secret ?? record?.payload?.token ?? record?.value;
  return typeof secret === 'string' && secret.length > 0 ? secret : undefined;
}

/**
 * The context window and owner an OpenAI-style listing states for an id, when it states any.
 * @param baseURL - the route being set up.
 * @param key - the credential.
 * @param model - the id.
 * @returns the stated facts, possibly empty.
 */
async function listingFacts(baseURL, key, model) {
  try {
    const response = await fetch(`${String(baseURL).replace(/\/+$/, '')}/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {}
    });
    if (!response.ok) return {};
    const body = await response.json();
    const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
    const row = rows.find((entry) => entry?.id === model) ?? rows.find((entry) => String(entry?.id ?? '').toLowerCase() === model.toLowerCase());
    if (row === undefined) return {};
    return {
      contextWindow: Number.isInteger(row.context_length) ? row.context_length : Number.isInteger(row.context_window) ? row.context_window : undefined,
      owner: typeof row.owned_by === 'string' ? row.owned_by : undefined
    };
  } catch {
    // a listing that does not load takes no fact away from the probe
    return {};
  }
}

/** Print the usage text. */
function usage() {
  console.log(`Set up a model from its id.

  node tools/model-setup.mjs --base-url <url> --key-env <VAR> --model <id> [options]

  --base-url   the route, for example https://crowllm.com/v1
  --key-env    the credential variable, for example CROW_LLM_API_KEY
  --model      a model id; repeat it for several models on one route
  --display    the provider name a person reads; default: the host name
  --api        the wire protocol; default: openai-completions
  --dry        measure and report, then stop before the YAML block
`);
}

const request = parseArgs(process.argv.slice(2));
if (request.help === true) {
  usage();
  process.exit(0);
}
if (request.baseURL === undefined || request.keyEnv === undefined || request.models.length === 0) {
  usage();
  process.exit(2);
}

const key = credential(request.keyEnv);
if (key === undefined) {
  console.error(`no credential in ${request.keyEnv} and none in ~/.arc/.credentials.yaml; the probe needs one`);
  process.exit(1);
}

const displayName = request.displayName ?? new URL(request.baseURL).hostname;
const rows = [];
let failures = 0;
/** The route switches the first measured model produced, shared by every row on the route. */
let routeCompat;

for (const model of request.models) {
  const listed = await listingFacts(request.baseURL, key, model);
  console.log(`\n${model}`);
  const facts = await probeModel({ baseURL: request.baseURL, apiKey: key, model, contextWindow: listed.contextWindow });
  if (facts.failed === true) {
    failures += 1;
    console.log(`  the endpoint answered no completion (status ${facts.status}); nothing was measured`);
    continue;
  }
  for (const line of describe(facts)) console.log(`  ${line}`);
  const route = routeFor({
    displayName,
    apiKeyEnv: request.keyEnv,
    baseURL: request.baseURL,
    api: request.api,
    facts,
    name: prettyName(model)
  });
  rows.push(route.models[0]);
  // the route switches are the same for every model on a route, so the first measured model states them
  if (routeCompat === undefined) routeCompat = route.compat;
}

if (rows.length === 0) {
  console.error('\nnothing was measured, so no route is written');
  process.exit(1);
}

const block = {
  [request.provider ?? new URL(request.baseURL).hostname.split('.')[0]]: {
    displayName,
    apiKeyEnv: request.keyEnv,
    api: request.api ?? 'openai-completions',
    baseURL: request.baseURL,
    // the switches come from the measurement, so a pasted block carries the token field and the reasoning switch the
    // probe proved rather than the two defaults alone
    compat: routeCompat ?? {},
    models: rows
  }
};

if (request.dry !== true) {
  console.log('\nPaste this under llm-pi-ai -> config -> providers:\n');
  console.log(stringifyYaml(block, { lineWidth: 0 }));
}
if (failures > 0) console.error(`\n${failures} model(s) could not be measured`);