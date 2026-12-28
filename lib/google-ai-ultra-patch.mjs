// Google AI Ultra plan provider, PKCE+DPoP (RFC 9449) OAuth flow, Google Interactions API,
// and optional Official Pi CLI Bridge patches for @earendil-works/pi-ai inside Arc Harness.
//
// Compliance invariant:
// - Never embeds, extracts, or spoofs Pi's or any other third-party app's Google OAuth client ID/secret.
// - Native mode uses Arc Harness's own registered Google Desktop OAuth client (env vars or user prompt).
// - Pi CLI Bridge mode detects an unmodified local `pi` binary (never auto-downloading) so official Pi
//   owns its own browser sign-in and OAuth token lifecycle directly.

const PI = 'dsh/node_modules/@earendil-works/pi-ai/';

function replaceOnce(code, find, repl, what) {
  if (typeof find === 'string') {
    const n = code.split(find).length - 1;
    if (n !== 1) throw new Error(`google-ai-ultra-patch: ${what}: expected 1 match, found ${n}`);
    return code.replace(find, () => repl);
  }
  const flags = find.flags.includes('g') ? find.flags : find.flags + 'g';
  const matches = [...code.matchAll(new RegExp(find.source, flags))];
  if (matches.length !== 1) throw new Error(`google-ai-ultra-patch: ${what}: expected 1 match, found ${matches.length}`);
  return code.replace(find, repl);
}

const GOOGLE_AI_ULTRA_OAUTH_JS = `import { accessSync, constants as fsConstants, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { startOAuthCallbackServer, waitForCallbackOrManualInput } from "./callback-server.js";
import { generatePKCE } from "./pkce.js";

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const QUOTA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
const SCOPES = \`openid email profile \${QUOTA_SCOPE}\`;
const CALLBACK_PATH = "/oauth2callback";
const CALLBACK_TIMEOUT_MS = 10 * 60 * 1000;
const SIGN_IN_AGAIN = "Your Google AI Ultra sign-in is no longer valid. Sign in again in Settings -> Models.";
const UNPAID_SERVICES_TERMS_URL = "https://ai.google.dev/gemini-api/terms#unpaid-services";
const PI_INSTALL_HINT = "Install official Antigravity CLI (agy) or Pi CLI (npm i -g @earendil-works/pi-coding-agent), or paste your Google Desktop OAuth client_secret.json.";

const encoder = new TextEncoder();

function base64url(bytes) {
    return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString("base64url");
}

function randomToken(byteLength) {
    return base64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

function parseDesktopClientInput(rawId, rawSecret) {
    const trimmed = String(rawId || "").trim();
    if (!trimmed) {
        throw new Error("A Google Desktop OAuth Client ID registered for your app is required.");
    }
    if (trimmed.startsWith("{")) {
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            throw new Error("Invalid Google OAuth client JSON.");
        }
        const block = parsed?.installed ?? parsed?.web ?? parsed;
        const clientId = typeof block?.client_id === "string" ? block.client_id.trim() : "";
        const clientSecret = typeof block?.client_secret === "string" ? block.client_secret.trim() : "";
        if (!clientId) throw new Error("The pasted JSON does not contain client_id.");
        return { clientId, clientSecret };
    }
    return {
        clientId: trimmed,
        clientSecret: typeof rawSecret === "string" ? rawSecret.trim() : "",
    };
}

export async function createDpopKey() {
    const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
    const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", privateKey);
    if (!kty || !crv || !x || !y || !d) throw new Error("Failed to export DPoP key.");
    return { kty, crv, x, y, d };
}

export async function createDpopProof(key, claims) {
    const { kty, crv, x, y } = key;
    const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } };
    const { iat = Math.floor(Date.now() / 1000), ...rest } = claims;
    const payload = { ...rest, htm: "POST", htu: TOKEN_URL, iat };
    const input = \`\${base64url(encoder.encode(JSON.stringify(header)))}.\${base64url(encoder.encode(JSON.stringify(payload)))}\`;
    const signingKey = await crypto.subtle.importKey("jwk", key, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, encoder.encode(input));
    return \`\${input}.\${base64url(signature)}\`;
}

async function postToken(client, params, dpop, signal) {
    const bodyParams = { ...params, client_id: client.clientId };
    if (client.clientSecret) bodyParams.client_secret = client.clientSecret;
    const response = await fetch(TOKEN_URL, {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
            DPoP: dpop,
        },
        body: new URLSearchParams(bodyParams).toString(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    const text = await response.text();
    let body;
    try {
        body = JSON.parse(text);
    } catch {
        body = { error: \`HTTP \${response.status}\`, error_description: text };
    }
    const serverTime = Date.parse(response.headers.get("date") ?? "");
    return {
        status: response.status,
        body,
        nonce: response.headers.get("dpop-nonce") ?? undefined,
        serverTime: Number.isNaN(serverTime) ? undefined : Math.floor(serverTime / 1000),
    };
}

function describeTokenError(prefix, status, body) {
    return new Error(\`\${prefix}: \${status} \${body.error ?? ""} \${body.error_description ?? ""}\`.trim());
}

export function checkIdToken(idToken, nonce, clientId) {
    if (!idToken) throw new Error("Google sign-in returned no ID token.");
    const part = idToken.split(".")[1] ?? "";
    let claims;
    try {
        claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    } catch {
        throw new Error("Google sign-in returned a malformed ID token.");
    }
    const issuerOk = claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com";
    const notExpired = (claims.exp ?? 0) * 1000 > Date.now() - 60_000;
    if (!issuerOk || claims.aud !== clientId || claims.nonce !== nonce || !notExpired) {
        throw new Error("Google sign-in returned an ID token that failed validation.");
    }
}

function accessExpiry(body) {
    return Date.now() + (typeof body.expires_in === "number" && Number.isFinite(body.expires_in) ? body.expires_in : 3599) * 1000;
}

function readDpopKey(credential) {
    const key = credential?.dpopKey;
    const fields = [key?.kty, key?.crv, key?.x, key?.y, key?.d];
    if (!fields.every((field) => typeof field === "string" && field.length > 0)) {
        throw new Error(SIGN_IN_AGAIN);
    }
    return key;
}

function canExecute(filePath) {
    try {
        if (!statSync(filePath).isFile()) return false;
        accessSync(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
        return true;
    } catch {
        return false;
    }
}

export function resolvePiSpawnTarget(binary) {
    if (!binary || typeof binary !== "string") {
        throw new Error("Official Pi CLI executable path is missing.");
    }
    if (/\\.(?:m?js|cjs)$/i.test(binary)) {
        return { command: process.execPath, prefixArgs: [binary] };
    }
    if (process.platform === "win32" && /\\.(?:cmd|bat)$/i.test(binary)) {
        let content = "";
        try {
            content = readFileSync(binary, "utf8");
        } catch (err) {
            throw new Error(\`Could not read Windows Pi CLI shim \${binary}: \${err instanceof Error ? err.message : String(err)}\`);
        }
        const dir = dirname(binary);
        const matches = [
            ...content.matchAll(/"(?:%~?dp0[\\\\/]|%dp0%[\\\\/])([^"\\r\\n]+?\\.(?:m?js|cjs))"/gi),
            ...content.matchAll(/"([A-Za-z]:[\\\\/][^"\\r\\n]+?\\.(?:m?js|cjs))"/gi),
        ];
        for (const m of matches) {
            const candidate = isAbsolute(m[1]) ? m[1] : resolve(dir, m[1]);
            if (canExecute(candidate)) {
                return { command: process.execPath, prefixArgs: [candidate] };
            }
        }
        throw new Error(\`Refusing unsafe cmd.exe shell launch for \${binary}: could not resolve underlying Node .js/.mjs entry script. Set ARC_PI_CLI_PATH to pi.exe or pi's .js entry.\`);
    }
    return { command: binary, prefixArgs: [] };
}

export function detectLocalPiBinary(explicitPath, env = process.env) {
    const candidates = [];
    if (explicitPath && String(explicitPath).trim()) candidates.push(String(explicitPath).trim());
    if (env.ARC_PI_CLI_PATH && env.ARC_PI_CLI_PATH.trim()) candidates.push(env.ARC_PI_CLI_PATH.trim());
    const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ".mjs", ".js", ""] : [""];
    const pathEnv = env.PATH || env.Path || "";
    const pathDirs = pathEnv.split(delimiter).filter(Boolean);
    for (const candidate of candidates) {
        const direct = isAbsolute(candidate) ? candidate : resolve(process.cwd(), candidate);
        if (canExecute(direct)) return direct;
        if (!isAbsolute(candidate) && !candidate.includes("/") && !candidate.includes("\\\\")) {
            for (const dir of pathDirs) {
                for (const ext of exts) {
                    const full = join(dir, candidate.endsWith(ext) ? candidate : \`\${candidate}\${ext}\`);
                    if (canExecute(full)) return full;
                }
            }
        }
    }
    for (const dir of pathDirs) {
        for (const ext of exts) {
            const full = join(dir, \`pi\${ext}\`);
            if (canExecute(full)) return full;
        }
    }
    return undefined;
}

export function detectLocalAgyBinary(explicitPath, env = process.env) {
    if (env.ARC_AGY_CLI_PATH === "none") return undefined;
    const candidates = [];
    if (explicitPath && String(explicitPath).trim()) candidates.push(String(explicitPath).trim());
    if (env.ARC_AGY_CLI_PATH && env.ARC_AGY_CLI_PATH.trim()) candidates.push(env.ARC_AGY_CLI_PATH.trim());
    if (process.platform === "win32") {
        const localApp = env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
        candidates.push(join(localApp, "agy", "bin", "agy.exe"));
    } else {
        candidates.push(join(homedir(), ".local", "bin", "agy"));
    }
    const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ".mjs", ".js", ""] : [""];
    const pathEnv = env.PATH || env.Path || "";
    const pathDirs = pathEnv.split(delimiter).filter(Boolean);
    for (const candidate of candidates) {
        const direct = isAbsolute(candidate) ? candidate : resolve(process.cwd(), candidate);
        if (canExecute(direct)) return direct;
    }
    for (const dir of pathDirs) {
        for (const ext of exts) {
            const full = join(dir, \`agy\${ext}\`);
            if (canExecute(full)) return full;
        }
    }
    return undefined;
}

function runPiCommand(binary, args, signal, onLine, timeoutMs = 180000) {
    const MAX_OUT = 65536;
    const appendBounded = (buf, chunk) => {
        const next = buf + chunk;
        return next.length > MAX_OUT ? next.slice(next.length - MAX_OUT) : next;
    };
    return new Promise((resolvePromise, reject) => {
        if (signal?.aborted) {
            reject(new Error("Google AI Ultra CLI sign-in was cancelled."));
            return;
        }
        let target;
        try {
            target = resolvePiSpawnTarget(binary);
        } catch (err) {
            reject(err);
            return;
        }
        const child = spawn(target.command, [...target.prefixArgs, ...args], {
            stdio: ["ignore", "pipe", "pipe"],
            shell: false,
            windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        let settled = false;
        const timer = timeoutMs > 0 ? setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill(); } catch {}
            signal?.removeEventListener("abort", onAbort);
            reject(new Error(\`Google AI Ultra CLI timed out after \${timeoutMs}ms.\`));
        }, timeoutMs) : undefined;
        const finish = (fn) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            fn();
        };
        const handleChunk = (chunk, isErr) => {
            const text = chunk.toString("utf8");
            if (isErr) stderr = appendBounded(stderr, text);
            else stdout = appendBounded(stdout, text);
            if (onLine) {
                for (const line of text.split(/\\r?\\n/)) {
                    const trimmed = line.trim();
                    if (trimmed) onLine(trimmed);
                }
            }
        };
        child.stdout?.on("data", (d) => handleChunk(d, false));
        child.stderr?.on("data", (d) => handleChunk(d, true));
        const onAbort = () => {
            try { child.kill(); } catch {}
            finish(() => reject(new Error("Google AI Ultra CLI sign-in was cancelled.")));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", (err) => {
            finish(() => reject(err));
        });
        child.on("close", (code) => {
            finish(() => resolvePromise({ code: code ?? 1, stdout, stderr }));
        });
    });
}

async function finishNativeSignIn(client, code, session, interaction) {
    interaction.notify({ type: "progress", message: "Finishing Google AI Ultra sign-in..." });
    const exchangeParams = {
        grant_type: "authorization_code",
        code,
        code_verifier: session.verifier,
        redirect_uri: session.redirectUri,
    };
    const proof = {};
    const firstJti = base64url(await crypto.subtle.digest("SHA-256", encoder.encode(code)));
    let result = await postToken(
        client,
        exchangeParams,
        await createDpopProof(session.dpopKey, { jti: firstJti, ...proof }),
        interaction.signal,
    );
    for (let retry = 0; retry < 2; retry++) {
        if (result.body?.error === "use_dpop_nonce" && result.nonce && proof.nonce !== result.nonce) {
            proof.nonce = result.nonce;
        } else if (result.body?.error === "invalid_dpop_proof" && proof.iat === undefined && result.serverTime) {
            proof.iat = result.serverTime;
        } else {
            break;
        }
        result = await postToken(
            client,
            exchangeParams,
            await createDpopProof(session.dpopKey, { jti: randomToken(24), ...proof }),
            interaction.signal,
        );
    }
    const { status, body } = result;
    if (status !== 200 || !body.access_token || !body.refresh_token) {
        throw describeTokenError("Google AI Ultra sign-in failed", status, body);
    }
    if (!(body.scope ?? "").split(" ").includes(QUOTA_SCOPE)) {
        throw new Error("Google did not grant access to the Google AI Ultra plan. Try signing in again.");
    }
    checkIdToken(body.id_token, session.nonce, client.clientId);
    return {
        type: "oauth",
        mode: "native",
        access: body.access_token,
        refresh: body.refresh_token,
        expires: accessExpiry(body),
        clientId: client.clientId,
        ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
        dpopKey: session.dpopKey,
    };
}

async function loginNative(clientOverride, interaction) {
    let clientId = clientOverride?.clientId || process.env.ARC_GOOGLE_AI_ULTRA_CLIENT_ID || "";
    let clientSecret = clientOverride?.clientSecret || process.env.ARC_GOOGLE_AI_ULTRA_CLIENT_SECRET || "";
    if (!clientId) {
        const rawId = await interaction.prompt({
            type: "text",
            message: "Enter your Google Desktop OAuth Client ID approved for Google AI Ultra (or paste client_secret.json):",
            placeholder: "1234567890-abc.apps.googleusercontent.com",
            signal: interaction.signal,
        });
        const parsed = parseDesktopClientInput(rawId, undefined);
        clientId = parsed.clientId;
        clientSecret = parsed.clientSecret || clientSecret;
    }
    if (!clientSecret) {
        const rawSecret = await interaction.prompt({
            type: "secret",
            message: "Enter the Google Desktop OAuth Client Secret:",
            placeholder: "GOCSPX-...",
            signal: interaction.signal,
        });
        clientSecret = typeof rawSecret === "string" ? rawSecret.trim() : "";
    }
    if (!clientId || !clientSecret) {
        throw new Error("Google AI Ultra native sign-in requires both a Google Desktop OAuth Client ID and Client Secret registered for Arc Harness.");
    }
    const client = { clientId, clientSecret };
    const { verifier, challenge } = await generatePKCE();
    const state = randomToken(32);
    const nonce = randomToken(32);
    const dpopKey = await createDpopKey();
    const finish = (code) => finishNativeSignIn(client, code, { verifier, nonce, dpopKey, redirectUri: callback.redirectUri }, interaction);
    const callback = await startOAuthCallbackServer({
        providerName: "Google AI Ultra plan",
        host: "127.0.0.1",
        port: 0,
        path: CALLBACK_PATH,
        state,
        complete: finish,
        signal: interaction.signal,
        timeoutMs: CALLBACK_TIMEOUT_MS,
    });
    try {
        const params = new URLSearchParams({
            client_id: client.clientId,
            redirect_uri: callback.redirectUri,
            response_type: "code",
            scope: SCOPES,
            code_challenge: challenge,
            code_challenge_method: "S256",
            state,
            nonce,
        });
        interaction.notify({
            type: "auth_url",
            url: \`\${AUTHORIZE_URL}?\${params.toString()}\`,
            instructions: "Continue with Google AI Ultra in your browser. If the callback does not finish automatically, paste the final redirect URL below.",
        });
        interaction.notify({
            type: "info",
            message: "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.",
            links: [{ label: "Unpaid Services terms", url: UNPAID_SERVICES_TERMS_URL }],
        });
        const result = await waitForCallbackOrManualInput(interaction, callback, {
            message: "Continue with Google in your browser. If the browser is on another machine, paste the final URL from its address bar here:",
            placeholder: callback.redirectUri,
        });
        if (result.type === "callback") return result.value;
        const url = new URL(result.input.trim());
        if (url.searchParams.get("state") !== state) throw new Error("Sign-in state mismatch.");
        const error = url.searchParams.get("error");
        if (error === "access_denied") throw new Error("Sign-in was canceled.");
        if (error) throw new Error(\`Google sign-in failed: \${error}\`);
        const code = url.searchParams.get("code");
        if (!code) throw new Error("Missing authorization code.");
        return await finish(code);
    } finally {
        callback.close();
    }
}

async function loginPiCli(interaction) {
    let piBinary = detectLocalPiBinary();
    if (!piBinary) {
        interaction.notify({
            type: "info",
            message: PI_INSTALL_HINT,
        });
        const entered = await interaction.prompt({
            type: "text",
            message: "Path to your local official pi executable (leave blank to cancel):",
            placeholder: "pi or C:\\\\path\\\\to\\\\pi.cmd",
            signal: interaction.signal,
        });
        piBinary = detectLocalPiBinary(entered);
        if (!piBinary) {
            throw new Error(\`Official Pi CLI was not found on this machine. \${PI_INSTALL_HINT}\`);
        }
    }
    interaction.notify({
        type: "info",
        message: "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.",
        links: [{ label: "Unpaid Services terms", url: UNPAID_SERVICES_TERMS_URL }],
    });
    interaction.notify({
        type: "progress",
        message: \`Launching official Pi CLI browser sign-in (\${piBinary})...\`,
    });
    const loginResult = await runPiCommand(piBinary, ["auth", "login", "google-ai-ultra"], interaction.signal, (line) => {
        const match = line.match(/https:\\/\\/accounts\\.google\\.com\\S+/);
        if (match) {
            interaction.notify({
                type: "auth_url",
                url: match[0],
                instructions: "Complete Google AI Ultra sign-in in the browser opened by official Pi.",
            });
        }
    });
    if (loginResult.code !== 0) {
        const detail = (loginResult.stderr || loginResult.stdout || "").trim().slice(0, 400);
        throw new Error(\`Official Pi CLI sign-in failed (exit \${loginResult.code})\${detail ? \`: \${detail}\` : ""}\`);
    }
    return {
        type: "oauth",
        mode: "pi-cli",
        piBinary,
        access: "pi-cli-managed",
        refresh: "pi-cli-managed",
        expires: Date.now() + 24 * 60 * 60 * 1000,
    };
}

async function verifyAgySignedIn(agyBinary, signal) {
    const statusCheck = await runPiCommand(agyBinary, ["login", "--status"], signal, undefined, 15000);
    const combined = \`\${statusCheck.stdout || ""}\\n\${statusCheck.stderr || ""}\`;
    return statusCheck.code === 0
        && /signed in/i.test(combined)
        && !/not signed in|not logged in|logged out|unauthenticated/i.test(combined);
}

async function loginAgyCli(interaction, detectedBinary) {
    const agyBinary = detectedBinary || detectLocalAgyBinary();
    if (!agyBinary) {
        throw new Error(\`Official Antigravity CLI (agy) was not found on this machine. \${PI_INSTALL_HINT}\`);
    }
    interaction.notify({
        type: "progress",
        message: "Checking Google Antigravity CLI sign-in status...",
    });
    const alreadySignedIn = await verifyAgySignedIn(agyBinary, interaction.signal);
    if (!alreadySignedIn) {
        interaction.notify({
            type: "progress",
            message: "Opening official Google Antigravity browser sign-in...",
        });
        const loginRes = await runPiCommand(agyBinary, ["login"], interaction.signal, (line) => {
            const match = line.match(/https:\\/\\/accounts\\.google\\.com\\S+/);
            if (match) {
                interaction.notify({
                    type: "auth_url",
                    url: match[0],
                    instructions: "Complete Google sign-in in the browser opened by Antigravity CLI.",
                });
            }
        });
        if (loginRes.code !== 0) {
            const detail = (loginRes.stderr || loginRes.stdout || "").trim().slice(0, 400);
            throw new Error(\`Antigravity CLI sign-in failed (exit \${loginRes.code})\${detail ? \`: \${detail}\` : ""}\`);
        }
        const confirmed = await verifyAgySignedIn(agyBinary, interaction.signal);
        if (!confirmed) {
            throw new Error("Antigravity CLI did not report an active signed-in session after sign-in.");
        }
    }
    return {
        type: "oauth",
        mode: "agy-cli",
        agyBinary,
        access: "agy-cli-managed",
        refresh: "agy-cli-managed",
        expires: Date.now() + 24 * 60 * 60 * 1000,
    };
}

async function postRefresh(client, refreshToken, dpopKey, claims, signal) {
    const proof = await createDpopProof(dpopKey, { jti: randomToken(24), ...claims });
    return postToken(client, { grant_type: "refresh_token", refresh_token: refreshToken }, proof, signal);
}

async function refresh(clientOverride, credential, signal) {
    if (credential?.mode === "agy-cli") {
        const agyBinary = detectLocalAgyBinary();
        if (!agyBinary) {
            throw new Error(\`Official Antigravity CLI is no longer available on this machine. \${PI_INSTALL_HINT}\`);
        }
        const signedIn = await verifyAgySignedIn(agyBinary, signal);
        if (!signedIn) {
            throw new Error("Antigravity CLI session is signed out. Reconnect Google AI Ultra in Settings -> Models.");
        }
        return {
            ...credential,
            agyBinary,
            expires: Date.now() + 24 * 60 * 60 * 1000,
        };
    }
    if (credential?.mode === "pi-cli") {
        const piBinary = detectLocalPiBinary();
        if (!piBinary) {
            throw new Error(\`Official Pi CLI is no longer available on this machine. \${PI_INSTALL_HINT}\`);
        }
        return {
            ...credential,
            piBinary,
            expires: Date.now() + 24 * 60 * 60 * 1000,
        };
    }
    const client = {
        clientId: clientOverride?.clientId || credential?.clientId || process.env.ARC_GOOGLE_AI_ULTRA_CLIENT_ID || "",
        clientSecret: clientOverride?.clientSecret || credential?.clientSecret || process.env.ARC_GOOGLE_AI_ULTRA_CLIENT_SECRET || "",
    };
    if (!client.clientId || !credential?.refresh) {
        throw new Error(SIGN_IN_AGAIN);
    }
    const dpopKey = readDpopKey(credential);
    const proof = {
        ...(typeof credential.dpopNonce === "string" ? { nonce: credential.dpopNonce } : {}),
    };
    let result = await postRefresh(client, credential.refresh, dpopKey, proof, signal);
    for (let retry = 0; retry < 2; retry++) {
        if (result.body.error === "use_dpop_nonce" && result.nonce && proof.nonce !== result.nonce) {
            proof.nonce = result.nonce;
        } else if (result.body.error === "invalid_dpop_proof" && proof.iat === undefined && result.serverTime) {
            proof.iat = result.serverTime;
        } else {
            break;
        }
        result = await postRefresh(client, credential.refresh, dpopKey, proof, signal);
    }
    const { status, body, nonce } = result;
    if (status !== 200 || !body.access_token) {
        if (body.error === "invalid_grant" || body.error === "unauthorized_client") {
            throw new Error(SIGN_IN_AGAIN);
        }
        throw describeTokenError("Google AI Ultra token refresh failed", status, body);
    }
    const dpopNonce = nonce ?? proof.nonce;
    return {
        ...credential,
        type: "oauth",
        mode: "native",
        access: body.access_token,
        refresh: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : credential.refresh,
        expires: accessExpiry(body),
        ...(dpopNonce ? { dpopNonce } : {}),
    };
}

export function createGoogleAiUltraOAuth(clientOverride) {
    return {
        name: "Google AI Ultra",
        isSubscription: true,
        loginLabel: "Sign in with Google",
        signedInLabel: "Google AI Ultra connected",
        async login(interaction) {
            if (process.env.ARC_AGY_CLI_PATH && process.env.ARC_AGY_CLI_PATH.trim() && process.env.ARC_AGY_CLI_PATH !== "none") {
                const explicitAgy = detectLocalAgyBinary();
                if (explicitAgy) return loginAgyCli(interaction, explicitAgy);
            }
            if (process.env.ARC_PI_CLI_PATH && process.env.ARC_PI_CLI_PATH.trim()) {
                const explicitPi = detectLocalPiBinary();
                if (explicitPi) return loginPiCli(interaction);
            }
            const hasNativeClient = Boolean(
                (clientOverride?.clientId && clientOverride?.clientSecret)
                || (process.env.ARC_GOOGLE_AI_ULTRA_CLIENT_ID && process.env.ARC_GOOGLE_AI_ULTRA_CLIENT_SECRET),
            );
            if (hasNativeClient) {
                return loginNative(clientOverride, interaction);
            }
            const detectedAgy = detectLocalAgyBinary();
            if (detectedAgy) {
                return loginAgyCli(interaction, detectedAgy);
            }
            const detectedPi = detectLocalPiBinary();
            if (detectedPi) {
                return loginPiCli(interaction);
            }
            return loginNative(clientOverride, interaction);
        },
        refresh: (credential, signal) => refresh(clientOverride, credential, signal),
        async toAuth(credential) {
            if (credential?.mode === "agy-cli") {
                const agyBinary = detectLocalAgyBinary();
                if (!agyBinary) throw new Error(\`Official Antigravity CLI not found. \${PI_INSTALL_HINT}\`);
                return {
                    headers: {
                        Authorization: "Bearer agy-cli-managed",
                        "x-arc-agy-cli-binary": agyBinary,
                    },
                };
            }
            if (credential?.mode === "pi-cli") {
                const piBinary = detectLocalPiBinary();
                if (!piBinary) throw new Error(\`Official Pi CLI not found. \${PI_INSTALL_HINT}\`);
                return {
                    headers: {
                        Authorization: "Bearer pi-cli-managed",
                        "x-arc-pi-cli-binary": piBinary,
                    },
                };
            }
            return {
                headers: {
                    Authorization: \`Bearer \${credential.access}\`,
                },
            };
        },
    };
}
`;

const GOOGLE_INTERACTIONS_ERRORS_JS = `const UPGRADE_URL = "https://ai.dev/ultra";
const GUIDE_URL = "https://ai.dev/connect";
const SIGN_IN_AGAIN = "Sign in again to Google AI Ultra in Settings -> Models.";
const MIN_RESET_SECONDS = 300;
const ALLOWANCE_MESSAGE = /reached (?:your monthly|today's) .*?(?:allowance|limit)/i;

export function classifyGoogleInteractionsError(input) {
    const { status, headers, modelId } = input;
    const error = parseErrorBody(input.body);
    const message = (hint) => [String(status), error.message, hint].filter(Boolean).join(" ");

    if (status === 429) {
        const limit = classifyRateLimit(error, headers);
        switch (limit.kind) {
            case "per-minute":
                return { message: message(undefined), final: false };
            case "not-on-plan":
                return { message: message(notOnPlan(modelId)), final: true };
            case "allowance": {
                const resetsIn = limit.resetSeconds === undefined ? undefined : formatDuration(limit.resetSeconds);
                const learnMore = \`Learn more: \${GUIDE_URL}\`;
                const hint = limit.explained
                    ? [resetsIn && \`Resets in \${resetsIn}.\`, learnMore].filter(Boolean).join(" ")
                    : \`Monthly Google AI Ultra allowance reached\${resetsIn ? \` (resets in \${resetsIn})\` : ""}. Use a Gemini API key until then. \${learnMore}\`;
                return { message: message(hint), final: true };
            }
        }
    }
    return { message: message(hintFor(status, error, modelId)), final: false };
}

function classifyRateLimit(error, headers) {
    const rawRetry = headers?.get ? headers.get("retry-after") : undefined;
    const retryAfter = Number(rawRetry ?? NaN);
    const wait = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined;
    const allowanceMessage = ALLOWANCE_MESSAGE.test(error.message);
    const sanitized = /rate limit exceeded(?: for model \\S+)? \\((?:limit: (\\d+) )?(?:tokens|requests|usage|allowance) per (?:month|day)\\)/i.exec(error.message);
    const upgradeOnly = error.message.includes("Please upgrade your tier") && !error.message.includes("Please retry in") && wait === undefined;
    if (sanitized?.[1] === "0" || (!allowanceMessage && (error.quota?.limit === 0 || upgradeOnly))) {
        return { kind: "not-on-plan" };
    }
    if (allowanceMessage || sanitized || error.quota?.allowance || (wait !== undefined && wait >= MIN_RESET_SECONDS)) {
        return {
            kind: "allowance",
            explained: allowanceMessage,
            resetSeconds: wait !== undefined && wait >= MIN_RESET_SECONDS ? wait : undefined,
        };
    }
    return { kind: "per-minute" };
}

function hintFor(status, error, modelId) {
    if (status === 400 && /not supported for per-user quota|(?:isn't|aren't) supported for this request/i.test(error.message)) {
        return notOnPlan(modelId);
    }
    if (status === 401) return SIGN_IN_AGAIN;
    if (status === 403 && (error.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" || /insufficient authentication scopes/i.test(error.message))) {
        return SIGN_IN_AGAIN;
    }
    if (status === 403 && (error.reason === "SERVICE_DISABLED" || /oauth client is not authorized/i.test(error.message))) {
        return "The Google AI Ultra OAuth client is not authorized for this endpoint. Use an approved Desktop OAuth client or the Official Pi CLI Bridge.";
    }
    if (status === 402 || status === 403) {
        return \`Your Google account does not have an eligible Google AI Ultra plan. Upgrade at \${UPGRADE_URL}, or use a Gemini API key.\`;
    }
    return undefined;
}

function notOnPlan(modelId) {
    return \`\${modelId} is not available on the Google AI Ultra plan. Choose another model.\`;
}

function formatDuration(seconds) {
    const totalMinutes = Math.ceil(seconds / 60);
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0) return \`\${days}d \${hours}h\`;
    return hours > 0 ? \`\${hours}h \${minutes}m\` : \`\${minutes}m\`;
}

function parseErrorBody(body) {
    const trimmed = String(body || "").trim();
    const json = /^[\\[{]/.test(trimmed)
        ? trimmed
        : trimmed.split("\\n").find((line) => line.startsWith("data:"))?.slice(5).trim();
    let parsed;
    try {
        parsed = JSON.parse(json ?? "");
    } catch {
        return { message: trimmed };
    }
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    const error = first?.error;
    if (typeof error?.message !== "string") return { message: trimmed };
    const details = Array.isArray(error.details) ? error.details : [];
    const reason = details.find((d) => String(d?.["@type"]).endsWith("google.rpc.ErrorInfo"))?.reason;
    const violations = details.find((d) => String(d?.["@type"]).endsWith("google.rpc.QuotaFailure"))?.violations;
    const list = Array.isArray(violations) ? violations : [];
    const isAllowance = (v) => typeof v?.quotaId === "string" && /Month|Per30Days|Week|PerDay/.test(v.quotaId);
    const violation = list.find(isAllowance) ?? list[0];
    const value = violation?.quotaValue;
    const limit = typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;
    return {
        message: error.message,
        ...(typeof reason === "string" ? { reason } : {}),
        ...(violation ? { quota: { allowance: isAllowance(violation), ...(Number.isFinite(limit) ? { limit } : {}) } } : {}),
    };
}
`;

const GOOGLE_INTERACTIONS_JS = `import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectLocalAgyBinary, detectLocalPiBinary, resolvePiSpawnTarget } from "../auth/oauth/google-ai-ultra.js";
import { calculateCost, clampThinkingLevel } from "../models.js";
import { formatProviderError, normalizeProviderError } from "../utils/error-body.js";
import { AssistantMessageEventStream } from "../utils/event-stream.js";
import { headersToRecord, providerHeadersToRecord } from "../utils/headers.js";
import { getPiUserAgent } from "../utils/pi-user-agent.js";
import { retryProviderRequest } from "../utils/provider-retry.js";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.js";
import { getSystemMessageText } from "../utils/text.js";
import {
    collapseSystemMessages,
    getCurrentTools,
    getInitialSystemMessage,
    withoutInitialSystemMessage,
} from "../utils/transcript.js";
import { classifyGoogleInteractionsError } from "./google-interactions-errors.js";
import { buildBaseOptions } from "./simple-options.js";
import { transformMessages } from "./transform-messages.js";

function parseJsonSafe(raw) {
    if (!raw || typeof raw !== "string") return {};
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
    return {};
}

function resolveInteractionsThinkingLevel(model, level) {
    if (!level || level === "off") return undefined;
    const mapped = model?.thinkingLevelMap?.[level];
    if (mapped) return mapped;
    return level === "minimal" || level === "low" || level === "medium" || level === "high" || level === "xhigh" ? level : "medium";
}

function getToolParameters(tool) {
    if (tool && tool.parameters && typeof tool.parameters === "object") return tool.parameters;
    return { type: "object", properties: {} };
}

const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

class GoogleInteractionsResponseError extends Error {
    constructor(status, headers, message) {
        super(message);
        this.name = "GoogleInteractionsResponseError";
        this.status = status;
        this.headers = headers;
    }
}

class SseDecoder {
    constructor() {
        this.decoder = new TextDecoder();
        this.buffer = "";
    }
    push(chunk) {
        this.buffer += this.decoder.decode(chunk, { stream: true });
        return this._drain(false);
    }
    end() {
        this.buffer += this.decoder.decode();
        return this._drain(true);
    }
    _drain(flush) {
        const events = [];
        const normalized = this.buffer.replace(/\\r\\n/g, "\\n");
        const parts = normalized.split("\\n\\n");
        this.buffer = flush ? "" : (parts.pop() ?? "");
        for (const frame of parts) {
            if (!frame.trim()) continue;
            const dataLines = [];
            for (const line of frame.split("\\n")) {
                if (line.startsWith("data:")) {
                    const value = line.slice(5);
                    dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
                }
            }
            if (dataLines.length > 0) events.push({ data: dataLines.join("\\n") });
        }
        return events;
    }
}

function getHeaderCI(headers, name) {
    if (!headers) return undefined;
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === lower && typeof v === "string") return v;
    }
    return undefined;
}

function stripInternalHeaders(headers) {
    if (!headers) return undefined;
    const out = {};
    for (const [k, v] of Object.entries(headers)) {
        const low = k.toLowerCase();
        if (low === "x-arc-pi-cli-binary" || low === "x-arc-agy-cli-binary") continue;
        out[k] = v;
    }
    return out;
}

function resolveAgyModelSlug(model, thinkingLevel) {
    const rawId = String(model?.id || "gemini-4-neon").trim();
    if (/-(?:low|medium|high|xhigh)$/.test(rawId) || rawId.startsWith("gemini-pro-orchestrator") || rawId.startsWith("claude-")) {
        return rawId;
    }
    if (rawId === "gemini-3.5-flash-lite") return "gemini-4-hydrogen-low";
    if (rawId === "gemini-4-carbon") {
        const eff = thinkingLevel === "low" || thinkingLevel === "medium" || thinkingLevel === "high" ? thinkingLevel : "high";
        return \`gemini-4-carbon-\${eff}\`;
    }
    if (rawId === "gemini-4-hydrogen" || rawId === "gemini-4-neon" || rawId === "gemini-helium") {
        const eff = thinkingLevel === "low" || thinkingLevel === "medium" || thinkingLevel === "high" || thinkingLevel === "xhigh" ? thinkingLevel : "high";
        return \`\${rawId}-\${eff}\`;
    }
    return rawId;
}

function normalizeExecPath(p) {
    if (typeof p !== "string" || !p.trim()) return "";
    let norm = resolve(p.trim());
    try { norm = realpathSync(norm); } catch {}
    return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function assertTrustedBinaryHeader(headerValue, detectedValue, label) {
    if (!detectedValue || normalizeExecPath(headerValue) !== normalizeExecPath(detectedValue)) {
        throw new Error(\`Rejected untrusted \${label} executable path.\`);
    }
    return detectedValue;
}

function streamViaAgyCli(agyBinary, model, context, options, output, eventStream) {
    const MAX_ERR = 65536;
    const STREAM_TIMEOUT_MS = options?.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 300000;
    return new Promise((resolvePromise, reject) => {
        let target;
        try {
            target = resolvePiSpawnTarget(agyBinary);
        } catch (err) {
            reject(err);
            return;
        }
        const prompt = formatPromptForPiCli(model, context);
        const modelSlug = resolveAgyModelSlug(model, options?.thinkingLevel);
        let stageDir = null;
        const cleanup = () => {
            if (stageDir) {
                try { rmSync(stageDir, { recursive: true, force: true }); } catch {}
                stageDir = null;
            }
        };
        try {
            stageDir = mkdtempSync(join(tmpdir(), "arc-agy-"));
            const promptFile = join(stageDir, "prompt.md");
            writeFileSync(promptFile, prompt, { encoding: "utf8", mode: 384 });
            const args = [
                "--output-format", "stream-json",
                "--disable-slash-commands",
                "--model", modelSlug,
                "--add-dir", stageDir,
                \`--print=Read \${promptFile} in full and follow it.\`,
            ];
            const child = spawn(target.command, [...target.prefixArgs, ...args], {
                stdio: ["ignore", "pipe", "pipe"],
                shell: false,
                windowsHide: true,
            });
            eventStream.push({ type: "start", partial: output });
            let buf = "";
            let stderr = "";
            let textIdx = -1;
            let thinkingIdx = -1;
            let resultStatus = null;
            let settled = false;
            const appendErr = (s) => {
                const next = stderr + s;
                stderr = next.length > MAX_ERR ? next.slice(next.length - MAX_ERR) : next;
            };
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                try { child.kill(); } catch {}
                options?.signal?.removeEventListener("abort", onAbort);
                cleanup();
                reject(new Error(\`Official Antigravity CLI stream timed out after \${STREAM_TIMEOUT_MS}ms\`));
            }, STREAM_TIMEOUT_MS);
            const finish = (fn) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                options?.signal?.removeEventListener("abort", onAbort);
                cleanup();
                fn();
            };

            const ensureText = () => {
                if (textIdx === -1) {
                    output.content.push({ type: "text", text: "" });
                    textIdx = output.content.length - 1;
                    eventStream.push({ type: "text_start", contentIndex: textIdx, partial: output });
                }
                return textIdx;
            };
            const ensureThinking = () => {
                if (thinkingIdx === -1) {
                    output.content.push({ type: "thinking", thinking: "" });
                    thinkingIdx = output.content.length - 1;
                    eventStream.push({ type: "thinking_start", contentIndex: thinkingIdx, partial: output });
                }
                return thinkingIdx;
            };
            const handleLine = (line) => {
                const trimmed = line.trim();
                if (!trimmed) return;
                let evt;
                try { evt = JSON.parse(trimmed); } catch { return; }
                if (evt.event === "step_update" && evt.step_update) {
                    if (typeof evt.step_update.thought_delta === "string" && evt.step_update.thought_delta) {
                        const idx = ensureThinking();
                        output.content[idx].thinking += evt.step_update.thought_delta;
                        eventStream.push({ type: "thinking_delta", contentIndex: idx, delta: evt.step_update.thought_delta, partial: output });
                    }
                    if (typeof evt.step_update.text_delta === "string" && evt.step_update.text_delta) {
                        const idx = ensureText();
                        output.content[idx].text += evt.step_update.text_delta;
                        eventStream.push({ type: "text_delta", contentIndex: idx, delta: evt.step_update.text_delta, partial: output });
                    }
                } else if (evt.event === "result" && evt.result) {
                    resultStatus = evt.result.status || null;
                    if (textIdx === -1 && typeof evt.result.response === "string" && evt.result.response) {
                        const idx = ensureText();
                        output.content[idx].text += evt.result.response;
                        eventStream.push({ type: "text_delta", contentIndex: idx, delta: evt.result.response, partial: output });
                    }
                    if (evt.result.usage) {
                        const u = evt.result.usage;
                        const inp = u.input_tokens ?? u.input ?? 0;
                        const outTok = u.output_tokens ?? u.output ?? 0;
                        output.usage = {
                            input: inp,
                            output: outTok,
                            cacheRead: u.cached_tokens ?? u.cacheRead ?? 0,
                            cacheWrite: 0,
                            totalTokens: u.total_tokens ?? u.totalTokens ?? (inp + outTok),
                            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                        };
                    }
                    if (evt.result.error) appendErr(String(evt.result.error) + "\\n");
                }
            };

            child.stdout?.on("data", (chunk) => {
                buf += chunk.toString("utf8");
                const lines = buf.split(/\\r?\\n/);
                buf = lines.pop() ?? "";
                for (const line of lines) handleLine(line);
            });
            child.stderr?.on("data", (chunk) => { appendErr(chunk.toString("utf8")); });
            const onAbort = () => {
                try { child.kill(); } catch {}
                finish(() => reject(new Error("Request was aborted")));
            };
            options?.signal?.addEventListener("abort", onAbort, { once: true });
            child.on("error", (err) => {
                finish(() => reject(err));
            });
            child.on("close", (code) => {
                finish(() => {
                    if (buf.trim()) handleLine(buf);
                    if (thinkingIdx !== -1) {
                        eventStream.push({ type: "thinking_end", contentIndex: thinkingIdx, content: output.content[thinkingIdx].thinking, partial: output });
                    }
                    if (textIdx !== -1) {
                        eventStream.push({ type: "text_end", contentIndex: textIdx, content: output.content[textIdx].text, partial: output });
                    }
                    if (code !== 0 || (resultStatus && resultStatus !== "SUCCESS")) {
                        reject(new Error(\`Official Antigravity CLI failed (exit \${code}): \${stderr.trim() || "unknown error"}\`));
                        return;
                    }
                    output.stopReason = "stop";
                    eventStream.push({ type: "done", reason: "stop", message: output });
                    eventStream.end();
                    resolvePromise();
                });
            });
        } catch (stageErr) {
            cleanup();
            reject(stageErr);
        }
    });
}

function formatPromptForPiCli(model, context) {
    const normalized = collapseSystemMessages(context);
    const systemMessage = getInitialSystemMessage(normalized.messages);
    const systemText = systemMessage ? getSystemMessageText(systemMessage) : "";
    const parts = [];
    if (systemText) parts.push(\`[System]\\n\${systemText}\`);
    for (const msg of withoutInitialSystemMessage(normalized.messages)) {
        if (msg.role === "user") {
            const text = typeof msg.content === "string"
                ? msg.content
                : msg.content.filter((c) => c.type === "text").map((c) => c.text).join("\\n");
            if (text) parts.push(\`[User]\\n\${text}\`);
        } else if (msg.role === "assistant") {
            const text = (msg.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\\n");
            if (text) parts.push(\`[Assistant]\\n\${text}\`);
        } else if (msg.role === "toolResult") {
            const text = (msg.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\\n");
            if (text) parts.push(\`[Tool:\${msg.toolName}]\\n\${text}\`);
        }
    }
    return parts.join("\\n\\n");
}

function streamViaPiCli(piBinary, model, context, options, output, eventStream) {
    return new Promise((resolve, reject) => {
        let target;
        try {
            target = resolvePiSpawnTarget(piBinary);
        } catch (err) {
            reject(err);
            return;
        }
        const prompt = formatPromptForPiCli(model, context);
        const args = ["--mode", "json", "--print", "--provider", "google-ai-ultra", "--model", model.id];
        const child = spawn(target.command, [...target.prefixArgs, ...args], {
            stdio: ["pipe", "pipe", "pipe"],
            shell: false,
            windowsHide: true,
        });
        child.stdin?.on("error", () => {});
        child.stdin?.end(prompt, "utf8");

        eventStream.push({ type: "start", partial: output });
        let buf = "";
        let stderr = "";
        let textIdx = -1;
        let thinkingIdx = -1;

        const ensureText = () => {
            if (textIdx === -1) {
                output.content.push({ type: "text", text: "" });
                textIdx = output.content.length - 1;
                eventStream.push({ type: "text_start", contentIndex: textIdx, partial: output });
            }
            return textIdx;
        };
        const ensureThinking = () => {
            if (thinkingIdx === -1) {
                output.content.push({ type: "thinking", thinking: "" });
                thinkingIdx = output.content.length - 1;
                eventStream.push({ type: "thinking_start", contentIndex: thinkingIdx, partial: output });
            }
            return thinkingIdx;
        };
        const handleLine = (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            let evt;
            try { evt = JSON.parse(trimmed); } catch { return; }
            const inner = evt.type === "message_update" && evt.assistantMessageEvent ? evt.assistantMessageEvent : evt;
            if (inner.type === "text_delta" && typeof inner.delta === "string") {
                const idx = ensureText();
                output.content[idx].text += inner.delta;
                eventStream.push({ type: "text_delta", contentIndex: idx, delta: inner.delta, partial: output });
            } else if (inner.type === "thinking_delta" && typeof inner.delta === "string") {
                const idx = ensureThinking();
                output.content[idx].thinking += inner.delta;
                eventStream.push({ type: "thinking_delta", contentIndex: idx, delta: inner.delta, partial: output });
            } else if (evt.type === "message_end" && evt.message?.role === "assistant") {
                if (textIdx === -1 && Array.isArray(evt.message.content)) {
                    for (const block of evt.message.content) {
                        if (block.type === "text" && block.text) {
                            const idx = ensureText();
                            output.content[idx].text += block.text;
                            eventStream.push({ type: "text_delta", contentIndex: idx, delta: block.text, partial: output });
                        }
                    }
                }
                if (evt.message.usage) {
                    output.usage = {
                        input: evt.message.usage.input ?? 0,
                        output: evt.message.usage.output ?? 0,
                        cacheRead: evt.message.usage.cacheRead ?? 0,
                        cacheWrite: evt.message.usage.cacheWrite ?? 0,
                        totalTokens: evt.message.usage.totalTokens ?? 0,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    };
                }
            } else if (evt.type === "error" || inner.type === "error") {
                stderr += (evt.message || evt.error || inner.message || "Pi CLI stream error") + "\\n";
            }
        };

        child.stdout?.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            const lines = buf.split(/\\r?\\n/);
            buf = lines.pop() ?? "";
            for (const line of lines) handleLine(line);
        });
        child.stderr?.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
        const onAbort = () => {
            try { child.kill(); } catch {}
            reject(new Error("Request was aborted"));
        };
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", (err) => {
            options?.signal?.removeEventListener("abort", onAbort);
            reject(err);
        });
        child.on("close", (code) => {
            options?.signal?.removeEventListener("abort", onAbort);
            if (buf.trim()) handleLine(buf);
            if (thinkingIdx !== -1) {
                eventStream.push({ type: "thinking_end", contentIndex: thinkingIdx, content: output.content[thinkingIdx].thinking, partial: output });
            }
            if (textIdx !== -1) {
                eventStream.push({ type: "text_end", contentIndex: textIdx, content: output.content[textIdx].text, partial: output });
            }
            if (code !== 0) {
                reject(new Error(\`Official Pi CLI failed (exit \${code}): \${stderr.trim() || "unknown error"}\`));
                return;
            }
            output.stopReason = "stop";
            eventStream.push({ type: "done", reason: "stop", message: output });
            eventStream.end();
            resolve();
        });
    });
}

export const stream = (model, context, options) => {
    const eventStream = new AssistantMessageEventStream();
    void (async () => {
        const output = {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "pending",
            timestamp: Date.now(),
        };
        try {
            const agyHeader = getHeaderCI(options?.headers, "x-arc-agy-cli-binary");
            if (agyHeader) {
                const trustedAgy = assertTrustedBinaryHeader(agyHeader, detectLocalAgyBinary(), "Antigravity CLI");
                await streamViaAgyCli(trustedAgy, model, context, options, output, eventStream);
                return;
            }
            const piHeader = getHeaderCI(options?.headers, "x-arc-pi-cli-binary");
            if (piHeader) {
                const trustedPi = assertTrustedBinaryHeader(piHeader, detectLocalPiBinary(), "Pi CLI");
                await streamViaPiCli(trustedPi, model, context, options, output, eventStream);
                return;
            }
            const hasAuthorization = Boolean(getHeaderCI(options?.headers, "authorization"));
            if (!hasAuthorization) throw new Error(\`No credentials for provider: \${model.provider}\`);
            const url = \`\${model.baseUrl.replace(/\\/+$/u, "")}/interactions:createPerUserQuota\`;
            let payload = buildRequest(model, context, options);
            const nextPayload = await options?.onPayload?.(payload, model);
            if (nextPayload !== undefined) payload = nextPayload;

            const response = await retryProviderRequest(async () => {
                const timeoutMs = options?.timeoutMs;
                const headerTimeout = new AbortController();
                const timer = timeoutMs !== undefined && timeoutMs > 0
                    ? setTimeout(() => headerTimeout.abort(new Error(\`Google response headers timed out after \${timeoutMs}ms\`)), timeoutMs)
                    : undefined;
                const signal = options?.signal ? AbortSignal.any([options.signal, headerTimeout.signal]) : headerTimeout.signal;
                let res;
                try {
                    res = await (options?.fetch ?? globalThis.fetch)(url, {
                        method: "POST",
                        headers: providerHeadersToRecord(
                            { "User-Agent": getPiUserAgent(), accept: "text/event-stream", "content-type": "application/json" },
                            model.headers,
                            stripInternalHeaders(options?.headers),
                        ),
                        body: JSON.stringify(payload),
                        signal,
                    });
                } finally {
                    clearTimeout(timer);
                }
                await options?.onResponse?.({ status: res.status, headers: headersToRecord(res.headers) }, model);
                if (!res.ok) {
                    const { status, headers } = res;
                    const error = classifyGoogleInteractionsError({
                        status,
                        headers,
                        body: await res.text(),
                        modelId: model.id,
                    });
                    throw error.final ? new Error(error.message) : new GoogleInteractionsResponseError(status, headers, error.message);
                }
                return res;
            }, { maxRetries: options?.maxRetries, maxRetryDelayMs: options?.maxRetryDelayMs, signal: options?.signal });

            if (!response.body) throw new Error(\`\${model.provider} response has no body\`);
            eventStream.push({ type: "start", partial: output });
            const converter = new StepConverter(model, output, (event) => eventStream.push(event));
            for await (const event of readSseEvents(response.body)) {
                await options?.onProviderStreamEvent?.(event, model);
                converter.handle(event);
                if (converter.status !== undefined) break;
            }
            if (options?.signal?.aborted) throw new Error("Request was aborted");
            if (converter.status === undefined) throw new Error("Google stream ended before interaction.completed");
            output.rawStopReason = converter.status;
            const reason = mapStatus(converter.status);
            if (reason === "error") throw new Error(\`Interaction ended with status \${converter.status}\`);
            output.stopReason = reason;
            eventStream.push({ type: "done", reason, message: output });
            eventStream.end();
        } catch (error) {
            output.stopReason = options?.signal?.aborted ? "aborted" : "error";
            output.errorMessage = formatProviderError(normalizeProviderError(error));
            eventStream.push({ type: "error", reason: output.stopReason, error: output });
            eventStream.end();
        }
    })();
    return eventStream;
};

export const streamSimple = (model, context, options) => {
    const base = { ...buildBaseOptions(model, context, options), toolChoice: options?.toolChoice };
    const level = clampThinkingLevel(model, options?.reasoning ?? "off");
    if (level === "off") return stream(model, context, base);
    return stream(model, context, { ...base, thinkingLevel: resolveInteractionsThinkingLevel(model, level) });
};

function buildRequest(model, context, options) {
    const normalized = collapseSystemMessages(context);
    const systemMessage = getInitialSystemMessage(normalized.messages);
    const systemInstruction = systemMessage ? getSystemMessageText(systemMessage) : "";
    const tools = getCurrentTools(normalized.messages);
    const generationConfig = {};
    if (options?.thinkingLevel) {
        generationConfig.thinking_level = options.thinkingLevel;
        generationConfig.thinking_summaries = "auto";
    }
    if (options?.maxTokens !== undefined) generationConfig.max_output_tokens = options.maxTokens;
    if (tools.length > 0 && options?.toolChoice) generationConfig.tool_choice = options.toolChoice;
    return {
        model: model.id,
        store: false,
        stream: true,
        ...(systemInstruction ? { system_instruction: sanitizeSurrogates(systemInstruction) } : {}),
        ...(tools.length > 0 ? {
            tools: tools.map((tool) => ({
                type: "function",
                name: tool.name,
                description: tool.description,
                parameters: getToolParameters(tool),
            })),
        } : {}),
        ...(Object.keys(generationConfig).length > 0 ? { generation_config: generationConfig } : {}),
        input: convertMessages(model, normalized),
    };
}

function convertMessages(model, context) {
    const messages = transformMessages(withoutInitialSystemMessage(context.messages), model);
    const steps = [];
    for (const message of messages) {
        if (message.role === "user") {
            const content = typeof message.content === "string"
                ? [{ type: "text", text: sanitizeSurrogates(message.content) }]
                : message.content.map(convertContent);
            if (content.length > 0) steps.push({ type: "user_input", content });
        } else if (message.role === "assistant") {
            let signed = false;
            for (const block of message.content) {
                if (block.type === "thinking") {
                    signed ||= Boolean(block.thinkingSignature);
                    steps.push({
                        type: "thought",
                        ...(block.thinkingSignature ? { signature: block.thinkingSignature } : {}),
                        ...(block.thinking && block.thinking.trim() ? { summary: [{ type: "text", text: sanitizeSurrogates(block.thinking) }] } : {}),
                    });
                } else if (block.type === "text") {
                    if (!block.text) continue;
                    const previous = steps.at(-1);
                    const text = { type: "text", text: sanitizeSurrogates(block.text) };
                    if (previous?.type === "model_output") previous.content = [...(previous.content ?? []), text];
                    else steps.push({ type: "model_output", content: [text] });
                } else if (block.type === "toolCall") {
                    if (!signed) {
                        steps.push({ type: "thought", signature: SKIP_THOUGHT_SIGNATURE });
                        signed = true;
                    }
                    steps.push({ type: "function_call", id: block.id, name: block.name, arguments: block.arguments });
                }
            }
        } else if (message.role === "toolResult") {
            const images = message.content.filter((c) => c.type === "image");
            const text = message.content.filter((c) => c.type === "text").map((c) => c.text).join("\\n");
            steps.push({
                type: "function_result",
                call_id: message.toolCallId,
                name: message.toolName,
                result: images.length > 0
                    ? [...(text ? [{ type: "text", text: sanitizeSurrogates(text) }] : []), ...images.map(convertContent)]
                    : sanitizeSurrogates(text),
                ...(message.isError ? { is_error: true } : {}),
            });
        }
    }
    return steps;
}

function convertContent(content) {
    return content.type === "text"
        ? { type: "text", text: sanitizeSurrogates(content.text) }
        : { type: "image", mime_type: content.mimeType, data: content.data };
}

class StepConverter {
    constructor(model, output, emit) {
        this.status = undefined;
        this.model = model;
        this.output = output;
        this.emit = emit;
        this.blocks = new Map();
        this.toolArguments = new Map();
    }
    handle(event) {
        switch (event.event_type) {
            case "step.start":
                this.start(event.index, event.step);
                break;
            case "step.delta":
                this.delta(event.index, event.delta);
                break;
            case "step.stop":
                this.stop(event.index);
                break;
            case "interaction.completed": {
                const { status, usage, id } = event.interaction ?? {};
                this.output.responseId ||= id;
                if (usage) this.setUsage(usage);
                this.status = status;
                break;
            }
            case "error":
                throw new Error(event.error?.message ?? "Google stream error");
        }
    }
    start(index, step) {
        const content = this.output.content;
        if (step.type === "thought") {
            content.push({ type: "thinking", thinking: "", ...(step.signature ? { thinkingSignature: step.signature } : {}) });
            this.blocks.set(index, content.length - 1);
            this.emit({ type: "thinking_start", contentIndex: content.length - 1, partial: this.output });
        } else if (step.type === "model_output") {
            content.push({ type: "text", text: "" });
            this.blocks.set(index, content.length - 1);
            this.emit({ type: "text_start", contentIndex: content.length - 1, partial: this.output });
        } else if (step.type === "function_call") {
            content.push({ type: "toolCall", id: step.id, name: step.name, arguments: {} });
            this.blocks.set(index, content.length - 1);
            this.toolArguments.set(index, "");
            this.emit({ type: "toolcall_start", contentIndex: content.length - 1, partial: this.output });
        }
    }
    delta(index, delta) {
        const contentIndex = this.blocks.get(index);
        if (contentIndex === undefined) return;
        const block = this.output.content[contentIndex];
        if (delta.type === "text" && block.type === "text") {
            block.text += delta.text;
            this.emit({ type: "text_delta", contentIndex, delta: delta.text, partial: this.output });
        } else if (delta.type === "thought_summary" && block.type === "thinking") {
            const text = delta.content?.type === "text" ? delta.content.text : "";
            if (!text) return;
            block.thinking += text;
            this.emit({ type: "thinking_delta", contentIndex, delta: text, partial: this.output });
        } else if (delta.type === "thought_signature" && block.type === "thinking") {
            block.thinkingSignature = (block.thinkingSignature ?? "") + (delta.signature ?? "");
        } else if (delta.type === "arguments_delta" && block.type === "toolCall") {
            if (!delta.arguments) return;
            const raw = (this.toolArguments.get(index) ?? "") + delta.arguments;
            this.toolArguments.set(index, raw);
            block.arguments = parseJsonSafe(raw);
            this.emit({ type: "toolcall_delta", contentIndex, delta: delta.arguments, partial: this.output });
        }
    }
    stop(index) {
        const contentIndex = this.blocks.get(index);
        if (contentIndex === undefined) return;
        this.blocks.delete(index);
        const block = this.output.content[contentIndex];
        if (block.type === "text") {
            this.emit({ type: "text_end", contentIndex, content: block.text, partial: this.output });
        } else if (block.type === "thinking") {
            this.emit({ type: "thinking_end", contentIndex, content: block.thinking, partial: this.output });
        } else if (block.type === "toolCall") {
            const raw = this.toolArguments.get(index) ?? "";
            this.toolArguments.delete(index);
            if (raw.trim()) block.arguments = parseJsonSafe(raw);
            this.emit({ type: "toolcall_end", contentIndex, toolCall: block, partial: this.output });
        }
    }
    setUsage(usage) {
        const cached = usage.total_cached_tokens ?? 0;
        const thought = usage.total_thought_tokens ?? 0;
        this.output.usage = {
            input: (usage.total_input_tokens ?? 0) - cached,
            output: (usage.total_output_tokens ?? 0) + thought,
            cacheRead: cached,
            cacheWrite: 0,
            reasoning: thought,
            totalTokens: usage.total_tokens ?? 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        calculateCost(this.model, this.output.usage);
    }
}

function mapStatus(status) {
    switch (status) {
        case "completed": return "stop";
        case "requires_action": return "toolUse";
        case "incomplete": return "length";
        default: return "error";
    }
}

async function* readSseEvents(body) {
    const reader = body.getReader();
    const sse = new SseDecoder();
    try {
        while (true) {
            const { done, value } = await reader.read();
            for (const { data } of done ? sse.end() : sse.push(value)) {
                if (data && data !== "[DONE]") yield JSON.parse(data);
            }
            if (done) break;
        }
    } finally {
        reader.releaseLock();
    }
}
`;

const GOOGLE_INTERACTIONS_LAZY_JS = `import { lazyApi } from "./lazy.js";
export const googleInteractionsApi = () => lazyApi(() => import("./google-interactions.js"));
`;

const GOOGLE_AI_ULTRA_MODELS_JS = `const GEMINI_4_XHIGH = {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: null,
};
const GEMINI_4 = {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
};
const FLASH_LITE = {
    off: null,
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
};

function makeUltraModel(id, name, thinkingLevelMap) {
    return {
        id,
        name,
        api: "google-interactions",
        provider: "google-ai-ultra",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        reasoning: true,
        thinkingLevelMap,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1048576,
        maxTokens: 65536,
    };
}

export const GOOGLE_AI_ULTRA_MODELS = {
    "gemini-4-hydrogen": makeUltraModel("gemini-4-hydrogen", "Gemini 4 Hydrogen", GEMINI_4_XHIGH),
    "gemini-4-neon": makeUltraModel("gemini-4-neon", "Gemini 4 Neon", GEMINI_4_XHIGH),
    "gemini-4-carbon": makeUltraModel("gemini-4-carbon", "Gemini 4 Carbon", GEMINI_4),
    "gemini-3.5-flash-lite": makeUltraModel("gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite", FLASH_LITE),
};
export const GOOGLE_AI_ULTRA_IMAGE_MODELS = {};
export const GOOGLE_AI_ULTRA_CLASSIFIER_MODELS = {};
`;

const GOOGLE_AI_ULTRA_PROVIDER_JS = `import { googleInteractionsApi } from "../api/google-interactions.lazy.js";
import { lazyOAuth } from "../auth/helpers.js";
import { loadGoogleAiUltraOAuth } from "../auth/oauth/load.js";
import { createProvider } from "../models.js";
import { GOOGLE_AI_ULTRA_MODELS } from "./google-ai-ultra.models.js";

export function googleAiUltraProvider(client) {
    return createProvider({
        id: "google-ai-ultra",
        name: "Google AI Ultra (Pi)",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        auth: {
            oauth: lazyOAuth({
                name: "Google AI Ultra (Pi)",
                isSubscription: true,
                loginLabel: "Sign in with Google",
                load: () => loadGoogleAiUltraOAuth(client),
            }),
        },
        models: Object.values(GOOGLE_AI_ULTRA_MODELS),
        api: googleInteractionsApi(),
    });
}
`;

export const GOOGLE_AI_ULTRA_ADDED_PATHS = [
  'dist/auth/oauth/google-ai-ultra.js',
  'dist/api/google-interactions-errors.js',
  'dist/api/google-interactions.js',
  'dist/api/google-interactions.lazy.js',
  'dist/providers/google-ai-ultra.models.js',
  'dist/providers/google-ai-ultra.js',
  'dist/providers/google-express.js',
];

// D-20261226-06: the direct GCP lane for the Gemini 4 models. The Ultra provider
// bridges every prompt through the Antigravity CLI (agy) when that binary is found;
// this provider calls the Vertex Express endpoint directly with the API key
// (GOOGLE_VERTEX_API_KEY, API restricted to aiplatform.googleapis.com). The key is
// sent the way the @google/genai SDK sends it (x-goog-api-key header, verified 200).
const GOOGLE_EXPRESS_PROVIDER_JS = `import { googleGenerativeAIApi } from "../api/google-generative-ai.lazy.js";
import { envApiKeyAuth } from "../auth/helpers.js";
import { createProvider } from "../models.js";

function expressModel(id, name) {
    return {
        id,
        name,
        api: "google-generative-ai",
        provider: "google-express",
        baseUrl: "https://aiplatform.googleapis.com/v1/publishers/google",
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1048576,
        maxTokens: 65536,
    };
}

export const GOOGLE_EXPRESS_MODELS = {
    "gemini-4-hydrogen": expressModel("gemini-4-hydrogen", "Gemini 4 Hydrogen (Express)"),
    "gemini-4-neon": expressModel("gemini-4-neon", "Gemini 4 Neon (Express)"),
    "gemini-4-carbon": expressModel("gemini-4-carbon", "Gemini 4 Carbon (Express)"),
};

export function googleExpressProvider() {
    return createProvider({
        id: "google-express",
        name: "Google Gemini Express (GCP key)",
        baseUrl: "https://aiplatform.googleapis.com/v1/publishers/google",
        auth: { apiKey: envApiKeyAuth("Google Express API key", ["GOOGLE_VERTEX_API_KEY"]) },
        models: Object.values(GOOGLE_EXPRESS_MODELS),
        api: googleGenerativeAIApi(),
    });
}
`;

export function applyGoogleAiUltraPatches({ text, put, must, report }) {
  // 1. Add new pi-ai modules for Google AI Ultra OAuth (PKCE + DPoP + Pi CLI bridge) and Interactions API
  put(PI + 'dist/auth/oauth/google-ai-ultra.js', GOOGLE_AI_ULTRA_OAUTH_JS);
  put(PI + 'dist/api/google-interactions-errors.js', GOOGLE_INTERACTIONS_ERRORS_JS);
  put(PI + 'dist/api/google-interactions.js', GOOGLE_INTERACTIONS_JS);
  put(PI + 'dist/api/google-interactions.lazy.js', GOOGLE_INTERACTIONS_LAZY_JS);
  put(PI + 'dist/providers/google-ai-ultra.models.js', GOOGLE_AI_ULTRA_MODELS_JS);
  put(PI + 'dist/providers/google-ai-ultra.js', GOOGLE_AI_ULTRA_PROVIDER_JS);
  put(PI + 'dist/providers/google-express.js', GOOGLE_EXPRESS_PROVIDER_JS);

  // 2. Patch callback-server.js to close keep-alive browser connections (prevents repeated-login State mismatch)
  {
    const p = PI + 'dist/auth/oauth/callback-server.js';
    let s = text(p);
    s = replaceOnce(
      s,
      `        close: () => {\n            finish({ error: new Error("OAuth callback server closed") });\n            server.close();\n        },`,
      `        close: () => {\n            finish({ error: new Error("OAuth callback server closed") });\n            server.close();\n            if (typeof server.closeAllConnections === "function") server.closeAllConnections();\n        },`,
      'callback-server.js closeAllConnections',
    );
    put(p, s);
  }

  // 3. Export loadGoogleAiUltraOAuth from dist/auth/oauth/load.js
  {
    const p = PI + 'dist/auth/oauth/load.js';
    let s = text(p);
    s = replaceOnce(
      s,
      'export const loadOpenRouterOAuth = async () => {',
      `export const loadGoogleAiUltraOAuth = async (client) => {\n    if (bundledLoaders && typeof bundledLoaders.googleAiUltra === "function")\n        return bundledLoaders.googleAiUltra(client);\n    return (await importOAuthModule("./google-ai-ultra.ts")).createGoogleAiUltraOAuth(client);\n};\nexport const loadOpenRouterOAuth = async () => {`,
      'oauth/load.js loadGoogleAiUltraOAuth',
    );
    put(p, s);
  }

  // 4. Register GOOGLE_AI_ULTRA_MODELS in dist/models.generated.js
  {
    const p = PI + 'dist/models.generated.js';
    let s = text(p);
    s = replaceOnce(
      s,
      'import { GOOGLE_CLASSIFIER_MODELS, GOOGLE_IMAGE_MODELS, GOOGLE_MODELS } from "./providers/google.models.js";',
      'import { GOOGLE_AI_ULTRA_CLASSIFIER_MODELS, GOOGLE_AI_ULTRA_IMAGE_MODELS, GOOGLE_AI_ULTRA_MODELS } from "./providers/google-ai-ultra.models.js";\nimport { GOOGLE_CLASSIFIER_MODELS, GOOGLE_IMAGE_MODELS, GOOGLE_MODELS } from "./providers/google.models.js";',
      'models.generated.js import',
    );
    s = replaceOnce(
      s,
      '    "google": GOOGLE_MODELS,',
      '    "google-ai-ultra": GOOGLE_AI_ULTRA_MODELS,\n    "google": GOOGLE_MODELS,',
      'models.generated.js MODELS entry',
    );
    s = replaceOnce(
      s,
      '    "google": GOOGLE_IMAGE_MODELS,',
      '    "google-ai-ultra": GOOGLE_AI_ULTRA_IMAGE_MODELS,\n    "google": GOOGLE_IMAGE_MODELS,',
      'models.generated.js IMAGE_MODELS entry',
    );
    s = replaceOnce(
      s,
      '    "google": GOOGLE_CLASSIFIER_MODELS,',
      '    "google-ai-ultra": GOOGLE_AI_ULTRA_CLASSIFIER_MODELS,\n    "google": GOOGLE_CLASSIFIER_MODELS,',
      'models.generated.js CLASSIFIER_MODELS entry',
    );
    put(p, s);
  }

  // 5. Register googleAiUltraProvider in dist/providers/all.js
  {
    const p = PI + 'dist/providers/all.js';
    let s = text(p);
    s = replaceOnce(
      s,
      'import { googleProvider } from "./google.js";',
      'import { googleAiUltraProvider } from "./google-ai-ultra.js";\nimport { googleProvider } from "./google.js";',
      'providers/all.js import',
    );
    s = replaceOnce(
      s,
      'export { radiusProvider };',
      'export { googleAiUltraProvider, radiusProvider };',
      'providers/all.js export',
    );
    s = replaceOnce(
      s,
      '        googleProvider(),',
      '        googleAiUltraProvider(),\n        googleProvider(),',
      'providers/all.js builtinProviders',
    );
    s = replaceOnce(
      s,
      'import { googleAiUltraProvider } from "./google-ai-ultra.js";',
      'import { googleAiUltraProvider } from "./google-ai-ultra.js";\nimport { googleExpressProvider } from "./google-express.js";',
      'providers/all.js express import',
    );
    s = replaceOnce(
      s,
      'export { googleAiUltraProvider, radiusProvider };',
      'export { googleAiUltraProvider, googleExpressProvider, radiusProvider };',
      'providers/all.js express export',
    );
    s = replaceOnce(
      s,
      '        googleAiUltraProvider(),',
      '        googleAiUltraProvider(),\n        googleExpressProvider(),',
      'providers/all.js express builtinProviders',
    );
    put(p, s);
  }

  must(true, 'google-ai-ultra patches applied');
  report.push('pi-ai Google AI Ultra: added PKCE+DPoP (RFC 9449) OAuth, Official Pi CLI Bridge, google-interactions API, 4 fixed models, and callback-server keep-alive close');
}
