#!/usr/bin/env node
// Headless CLI for the A2API Gemini App bridge.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import {
  loadStore, saveStore, ensureGatewayKey, storePath, publicAccounts, publicAccount,
  modelCatalog, pickAccount, markAccountSuccess, markAccountFailure, updateAccountCookies,
  setDefaultAccount, findAccount, accountSupportsModel, accountLabel,
} from '../lib/accounts.mjs';
import {
  importCookiesIntoStore, parseCurlInput, probeAccount, readCookiesFromCdp, readElectronCookieHeader,
} from '../lib/account-import.mjs';
import { streamGeminiChat, mergeSetCookie, resolveModelSpec } from '../lib/gemini-web.mjs';
import { installArcProfile, profileStatus } from '../lib/arc-profile.mjs';
import { startGateway } from '../lib/server.mjs';

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i++; }
      else flags[key] = true;
    } else flags._.push(arg);
  }
  return flags;
}

function publicLine(account) {
  const star = account.isDefault ? '*' : ' ';
  const status = account.enabled ? 'on ' : 'off';
  const models = account.models.map((m) => m.title).join(', ') || '(no models cached)';
  const err = account.lastError ? ` | last error: ${account.lastError}` : '';
  return `${star} ${status} ${accountLabel(account)} u/${account.authUser} [${account.id}] | ${models}${err}`;
}

function printAccounts(store) {
  const accounts = publicAccounts(store);
  if (accounts.length === 0) console.log('No A2API accounts yet. Run: arc-a2api import --electron');
  else for (const account of accounts) console.log(publicLine(account));
}

function help() {
  console.log(`arc-a2api - Gemini App quota bridge for Arc Harness

Usage:
  arc-a2api serve [--port 3065] [--host 127.0.0.1]
  arc-a2api import (--electron | --cdp URL | --cookie TEXT | --cookie-file FILE | --curl-file FILE)
                   [--authuser N] [--probe-all] [--make-default] [--default-email EMAIL]
  arc-a2api login [--port 9230]
  arc-a2api accounts [list | default ID | enable ID | disable ID | remove ID]
  arc-a2api models [--refresh]
  arc-a2api chat "prompt" [--model gemini-4-hydrogen] [--effort high|medium|low|normal]
  arc-a2api profile install|status
  arc-a2api doctor [--live]

Environment:
  ARC_HOME  override the Arc Harness data folder (default: ~/.arc)
`);
}

async function commandImport(flags) {
  const store = loadStore();
  let cookie = '';
  let authUsers;
  let probeAll = false;
  if (flags.electron) {
    cookie = readElectronCookieHeader();
    probeAll = true;
  } else if (flags.cdp) {
    cookie = await readCookiesFromCdp(String(flags.cdp));
    probeAll = true;
  } else if (flags['curl-file']) {
    const parsed = parseCurlInput(fs.readFileSync(String(flags['curl-file']), 'utf8'));
    cookie = parsed.cookie;
    if (flags.authuser !== undefined) authUsers = [Number(flags.authuser)];
    else authUsers = [parsed.authUser ?? 0];
  } else if (flags['cookie-file']) {
    cookie = fs.readFileSync(String(flags['cookie-file']), 'utf8');
  } else if (flags.cookie) {
    cookie = String(flags.cookie);
  } else if (flags.curl) {
    const parsed = parseCurlInput(String(flags.curl));
    cookie = parsed.cookie;
    if (flags.authuser !== undefined) authUsers = [Number(flags.authuser)];
    else authUsers = [parsed.authUser ?? 0];
  } else {
    throw new Error('Pick one import source: --electron, --cdp URL, --cookie TEXT, --cookie-file FILE, or --curl-file FILE.');
  }
  if (flags.authuser !== undefined) authUsers = [Number(flags.authuser)];
  if (flags['probe-all']) probeAll = true;
  if (authUsers === undefined && !probeAll) authUsers = [0];
  const result = await importCookiesIntoStore(store, cookie, {
    authUsers, probeAll,
    defaultEmail: flags['default-email'] ? String(flags['default-email']) : '',
  });
  if (flags['make-default'] && result.imported[0]) setDefaultAccount(store, result.imported[0].id);
  ensureGatewayKey(store);
  saveStore(store);
  for (const item of result.imported) {
    console.log(`imported ${item.email} u/${item.authUser} -> ${item.models.map((m) => m.title).join(', ')}`);
  }
  for (const error of result.errors) console.log(`skipped u/${error.authUser}: ${error.message}`);
  const defaultAccount = store.accounts.find((a) => a.id === store.defaultAccountId);
  console.log(`default account: ${defaultAccount ? accountLabel(defaultAccount) : '(none)'}`);
}

async function commandServe(flags) {
  const store = loadStore();
  ensureGatewayKey(store);
  const port = Number(flags.port) > 0 ? Number(flags.port) : store.gateway.port || 3065;
  const host = flags.host || store.gateway.host || '127.0.0.1';
  const gateway = await startGateway({ port, host });
  console.log(`arc-a2api listening on ${gateway.url}`);
  const shutdown = async () => { await gateway.stop(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise(() => {});
}

async function commandAccounts(flags) {
  const action = flags._[0] || 'list';
  const id = flags._[1];
  const store = loadStore();
  if (action === 'list') {
    printAccounts(store);
    const defaultAccount = store.accounts.find((a) => a.id === store.defaultAccountId);
    console.log(`default: ${defaultAccount ? accountLabel(defaultAccount) : '(none)'} | store: ${storePath()}`);
    return;
  }
  if (action === 'default') {
    const account = setDefaultAccount(store, id);
    saveStore(store);
    console.log(`default account is now ${accountLabel(account)} u/${account.authUser}.`);
    return;
  }
  const account = findAccount(store, id);
  if (!account) throw new Error(`No account matches "${id || ''}".`);
  if (action === 'enable') { account.enabled = true; saveStore(store); console.log(`enabled ${accountLabel(account)}`); }
  else if (action === 'disable') { account.enabled = false; saveStore(store); console.log(`disabled ${accountLabel(account)}`); }
  else if (action === 'remove') {
    store.accounts = store.accounts.filter((a) => a.id !== account.id);
    if (store.defaultAccountId === account.id) store.defaultAccountId = store.accounts[0]?.id || null;
    saveStore(store);
    const nextDef = store.accounts.find((a) => a.id === store.defaultAccountId);
    console.log(`removed ${accountLabel(account)}; default: ${nextDef ? accountLabel(nextDef) : '(none)'}`);
  } else {
    throw new Error(`Unknown accounts action "${action}". Use list, default, enable, disable, or remove.`);
  }
}

async function commandModels(flags) {
  const store = loadStore();
  if (flags.refresh) {
    for (const account of store.accounts) {
      if (!account.cookies) continue;
      try {
        const found = await probeAccount(account.cookies, account.authUser);
        account.models = found.models;
        account.lastError = null;
        console.log(`refreshed ${account.email}: ${found.models.map((m) => m.title).join(', ')}`);
      } catch (error) {
        account.lastError = error.message;
        console.log(`refresh failed for ${account.email}: ${error.message}`);
      }
    }
    saveStore(store);
  }
  const catalog = modelCatalog(store);
  if (catalog.length === 0) console.log('No models available. Import an account first.');
  for (const model of catalog) console.log(`${model.id}\t${model.display_name}`);
}

async function commandChat(flags) {
  const prompt = flags._.join(' ').trim();
  if (!prompt) throw new Error('Give a prompt: arc-a2api chat "your prompt"');
  const modelName = String(flags.model || 'gemini-4-hydrogen');
  const effort = String(flags.effort || 'normal');
  const store = loadStore();
  const account = pickAccount(store, { modelName });
  if (!account) throw new Error(`No enabled account supports ${modelName}.`);
  let streamed = false;
  const result = await streamGeminiChat({
    cookieHeader: account.cookies, authUser: account.authUser, prompt, modelName, reasoningEffort: effort,
    onEvent: (event) => {
      streamed = true;
      if (flags.stream) process.stdout.write(event.type === 'reasoning' ? `[thinking] ${event.text}` : event.text);
    },
  });
  if (result.setCookies?.length) updateAccountCookies(store, account.id, mergeSetCookie(account.cookies, result.setCookies));
  markAccountSuccess(store, account.id);
  saveStore(store);
  if (flags.stream) process.stdout.write('\n');
  else console.log(result.text || '');
  if (result.model) console.log(`[${accountLabel(account)} | ${result.model} | ${result.spec.id}]`);
}

async function commandDoctor(flags) {
  const store = loadStore();
  ensureGatewayKey(store);
  console.log(`store: ${storePath()}`);
  console.log(`gateway: http://${store.gateway.host}:${store.gateway.port} key configured: ${Boolean(store.gateway.key)}`);
  try {
    const res = await fetch(`http://${store.gateway.host}:${store.gateway.port}/health`, { signal: AbortSignal.timeout(2000) });
    const health = await res.json();
    console.log(`gateway health: ok=${health.ok} default=${health.defaultAccount} accounts=${health.accounts}`);
  } catch {
    console.log('gateway health: not running (start it with: arc-a2api serve)');
  }
  printAccounts(store);
  const defaultAccount = store.accounts.find((a) => a.id === store.defaultAccountId);
  console.log(`default: ${defaultAccount ? `${accountLabel(defaultAccount)} u/${defaultAccount.authUser}` : '(none)'}`);
  if (!flags.live) return;
  for (const account of store.accounts) {
    if (!account.cookies || account.enabled === false) continue;
    const started = Date.now();
    try {
      const found = await probeAccount(account.cookies, account.authUser);
      console.log(`live ${accountLabel(account)} u/${account.authUser}: ok ${Date.now() - started} ms | ${found.models.map((m) => m.title).join(', ')}`);
    } catch (error) {
      console.log(`live ${accountLabel(account)} u/${account.authUser}: FAILED after ${Date.now() - started} ms | ${error.message}`);
    }
  }
}

async function commandProfile(flags) {
  const action = flags._[0] || 'status';
  if (action === 'install') {
    const result = installArcProfile();
    console.log(`A2API profile installed: port ${result.port}, ${result.models} models, ${result.profiles.filter((p) => p.updated).length} profiles updated, credential updated: ${result.credentialUpdated}`);
    for (const profile of result.profiles) {
      if (profile.missing) console.log(`  ${profile.profile}: profile not found`);
      else if (profile.reason) console.log(`  ${profile.profile}: ${profile.reason}`);
      else console.log(`  ${profile.profile}: ${profile.updated ? 'updated' : 'already current'}`);
    }
    return;
  }
  for (const item of profileStatus()) {
    console.log(`${item.profile}: ${item.exists ? (item.hasA2api ? 'A2API route present' : 'A2API route missing') : 'profile missing'}`);
  }
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return candidates.find((item) => fs.existsSync(item)) || candidates[0];
}

async function commandLogin(flags) {
  const port = Number(flags.port) || 9230;
  const profileDir = path.join(path.dirname(storePath()), 'browser-profile');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const chrome = spawn(findChrome(), [
    `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check',
    'https://gemini.google.com/app',
  ], { stdio: 'ignore', detached: false, windowsHide: true });
  console.log(`Chrome opened with A2API profile. Sign in as the Google account, then press Enter here.`);
  const rl = readline.createInterface({ input, output });
  await rl.question('');
  rl.close();
  const cookie = await readCookiesFromCdp(`http://127.0.0.1:${port}`);
  const store = loadStore();
  const result = await importCookiesIntoStore(store, cookie, {
    probeAll: true, defaultEmail: flags['default-email'] ? String(flags['default-email']) : '',
  });
  ensureGatewayKey(store); saveStore(store);
  for (const item of result.imported) console.log(`imported ${item.email} u/${item.authUser} -> ${item.models.map((m) => m.title).join(', ')}`);
  const defaultAccount = store.accounts.find((a) => a.id === store.defaultAccountId);
  console.log(`default account: ${defaultAccount ? accountLabel(defaultAccount) : '(none)'}`);
  try { chrome.kill(); } catch { /* ignore */ }
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] || 'help';
  const flags = parseFlags(argv.slice(1));
  if (command === 'help' || command === '--help' || command === '-h') return help();
  if (command === 'import') return commandImport(flags);
  if (command === 'serve') return commandServe(flags);
  if (command === 'accounts') return commandAccounts(flags);
  if (command === 'models') return commandModels(flags);
  if (command === 'chat') return commandChat(flags);
  if (command === 'doctor') return commandDoctor(flags);
  if (command === 'profile') return commandProfile(flags);
  if (command === 'login') return commandLogin(flags);
  throw new Error(`Unknown command "${command}". Run arc-a2api help.`);
}

main().catch((error) => {
  console.error(`arc-a2api: ${error.message}`);
  process.exit(1);
});
