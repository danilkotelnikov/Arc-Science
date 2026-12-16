# A2API

A2API brings Gemini App quota into Arc Harness as a local OpenAI-compatible provider.

The backend speaks the `gemini.google.com` web protocol directly. It uses the signed-in Google account cookies from the Gemini desktop app or a browser session, keeps several accounts in one local store, and exposes the result on `http://127.0.0.1:3065/v1` for the Arc Harness model catalog.

## What it does

- Lists the Gemini App models available on each account: Auto, 4 Hydrogen, 4 Neon, 4 Carbon.
- Streams chat replies and maps extended thinking requests to the Gemini web thinking slot.
- Translates OpenAI tools into a compact prompt bridge and returns standard OpenAI `tool_calls`.
- Rotates across enabled accounts when the default account fails, cools down rate-limited accounts, and keeps the configured default account as the default when it is present.
- Keeps all text, docs, CLI output and Settings labels in English.

## Install and run

```powershell
# Import every signed-in Google account from the Gemini desktop app.
node plugins/arc-a2api/bin/arc-a2api.mjs import --electron

# Or paste a full Cookie header or Copy as cURL text from gemini.google.com.
node plugins/arc-a2api/bin/arc-a2api.mjs import --curl-file .\gemini-request.txt --authuser 2

# Start the headless gateway.
node plugins/arc-a2api/bin/arc-a2api.mjs serve

# Check accounts and live Gemini App models.
node plugins/arc-a2api/bin/arc-a2api.mjs doctor --live
```

The gateway also starts automatically inside Arc Harness through the bundled Cordis plugin. Settings -> Models shows the A2API accounts section. The provider route is installed with:

```powershell
node tools/apply-a2api.mjs
```

## Commands

| Command | Purpose |
|---|---|
| `arc-a2api serve [--port 3065]` | Run the local gateway headless. |
| `arc-a2api import --electron` | Decrypt the Gemini desktop app cookie DB and import every signed-in Google account. |
| `arc-a2api import --cdp http://127.0.0.1:9222` | Read cookies from a Chrome session with remote debugging enabled. |
| `arc-a2api import --cookie TEXT --authuser N` | Add an account from a raw Cookie header. |
| `arc-a2api import --curl-file FILE` | Add an account from Copy as cURL text. |
| `arc-a2api login` | Open a dedicated Chrome profile, sign in, then import the session. |
| `arc-a2api accounts list` | Show accounts, default account and cached model titles. |
| `arc-a2api accounts default EMAIL_OR_ID` | Set the default account. |
| `arc-a2api accounts enable|disable|remove EMAIL_OR_ID` | Manage one account. |
| `arc-a2api models [--refresh]` | Show or refresh the model catalog. |
| `arc-a2api chat "prompt" --model gemini-4-hydrogen` | One-shot headless chat. |
| `arc-a2api profile install|status` | Install or check the A2API provider route in Arc Harness profiles. |
| `arc-a2api doctor [--live]` | Check store, gateway, stores and live sessions. |

## Data and security

- Account store: `%USERPROFILE%\.arc\a2api\accounts.json` on Windows, or `$ARC_HOME/a2api/accounts.json`. The file is written with mode `0600`.
- The gateway listens only on `127.0.0.1`. `/v1/*` requires the gateway bearer key from the store. `/admin/*` accepts loopback requests with a loopback or missing Origin header.
- The Electron import closes the Gemini desktop app briefly to copy its locked cookie DB, then reopens it. Cookies are decrypted locally with Windows DPAPI and never printed.
- The `--electron` import supports Electron v10 cookies. Chrome v20 app-bound cookies are read through `--cdp` or `--curl-file`.

## Limits

- Gemini's web protocol has no native function calling. Tools go through the prompt bridge. A malformed call is repaired once; a second failure returns the text answer.
- Image input works for data URLs, base64 parts and remote image URLs through the Gemini web upload path. Up to six images per request, 10 MB each.
- Tool turns use the normal thinking tier so the prompt tool bridge stays reliable. Plain chat turns can select low, medium or high reasoning.
- The web app limits one request to roughly 130,000 bytes, or about 160,000 bytes with a signed-in cookie. The tool bridge compacts tool schemas and trims old history to stay under 100,000 bytes.
- Gemini may silently switch a model tier when the selected tier is exhausted. The response reports the upstream model name in `a2api.upstream_model`.
- Account quota numbers are not exposed by the web protocol. Cooldowns follow HTTP 401, 403 and 429 responses.
