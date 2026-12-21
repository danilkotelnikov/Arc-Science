// Arc Harness Settings -> Models account section for A2API (Gemini App).
// Runs after lib/oauth-patches.mjs because it anchors on OAuthProvidersSection.
function replaceOnce(code, find, repl, what) {
  const n = code.split(find).length - 1;
  if (n !== 1) throw new Error(`a2api-patches: ${what}: expected 1 match, found ${n}`);
  return code.replace(find, () => repl);
}

const A2API_SECTION = `
		const A2API_BASE = "http://127.0.0.1:3065";
		const A2API_TOKEN_STORAGE_KEY = "arc-a2api-admin-token-v1";
		function A2APIAccountsSection({ disabled, onUpdated }) {
			const [data, setData] = (0, react.useState)(void 0);
			const [error, setError] = (0, react.useState)(void 0);
			const [offlineNote, setOfflineNote] = (0, react.useState)(void 0);
			const [busy, setBusy] = (0, react.useState)(false);
			const [curl, setCurl] = (0, react.useState)("");
			const [gatewayUrl, setGatewayUrl] = (0, react.useState)(A2API_BASE);
			const [adminToken, setAdminToken] = (0, react.useState)(() => {
				try { return globalThis.sessionStorage?.getItem(A2API_TOKEN_STORAGE_KEY) || ""; } catch { return ""; }
			});
			const resolveAdminSession = (0, react.useCallback)(async (overrideToken) => {
				let tok = typeof overrideToken === "string" && overrideToken.trim() ? overrideToken.trim() : adminToken.trim();
				let baseUrl = A2API_BASE;
				try {
					let sessRes = await fetch("api/arc-a2api/admin-session", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
					if (!sessRes.ok) {
						sessRes = await fetch("/api/arc-a2api/admin-session", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
					}
					if (sessRes.ok) {
						const sess = await sessRes.json().catch(() => ({}));
						if (typeof sess?.baseUrl === "string" && sess.baseUrl) {
							baseUrl = sess.baseUrl;
							setGatewayUrl(sess.baseUrl);
						}
						if (!tok && typeof sess?.token === "string" && sess.token) tok = sess.token;
					}
				} catch {}
				return { baseUrl, token: tok };
			}, [adminToken]);
			const callEmbeddedRpc = (0, react.useCallback)(async (payload) => {
				try {
					let res = await fetch("api/arc-a2api/admin-rpc", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(payload || {})
					});
					if (res.status === 404) {
						res = await fetch("/api/arc-a2api/admin-rpc", {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify(payload || {})
						});
					}
					if (res.status === 404) return null;
					const json = await res.json().catch(() => ({}));
					if (!res.ok) {
						const err = new Error(json?.error?.message || ("HTTP " + res.status));
						err.status = res.status;
						throw err;
					}
					if (typeof json?.baseUrl === "string" && json.baseUrl) setGatewayUrl(json.baseUrl);
					return json;
				} catch (e) {
					if (e && typeof e.status === "number") throw e;
					return null;
				}
			}, []);
			const buildHeaders = (tok, hasBody) => {
				const h = { "X-A2API-Admin": "1" };
				if (tok) h["Authorization"] = "Bearer " + tok;
				if (hasBody) h["Content-Type"] = "application/json";
				return h;
			};
			const load = (0, react.useCallback)(async () => {
				let targetBase = A2API_BASE;
				try {
					const embedded = await callEmbeddedRpc({ action: "list" });
					if (embedded && embedded.store) {
						setData(embedded.store);
						setError(void 0);
						setOfflineNote(void 0);
						return;
					}
					const sess = await resolveAdminSession();
					targetBase = sess.baseUrl || A2API_BASE;
					const response = await fetch(targetBase + "/admin/accounts", {
						headers: buildHeaders(sess.token, false)
					});
					if (!response.ok) {
						const errJson = await response.json().catch(() => ({}));
						const err = new Error(errJson?.error?.message || ("HTTP " + response.status));
						err.status = response.status;
						throw err;
					}
					const next = await response.json();
					setData(next);
					setError(void 0);
					setOfflineNote(void 0);
				} catch (e) {
					setData(void 0);
					const isAuth = (e && (e.status === 401 || e.status === 403)) || (e && e.message && /401|403|Unauthorized|Forbidden|bearer key/i.test(e.message));
					const hostLabel = String(targetBase || A2API_BASE).replace("http://", "").replace("https://", "");
					if (isAuth) {
						setError("A2API admin token required (" + (e.message || "unauthorized") + "). Enter the local gateway token below or use the embedded host bridge.");
						setOfflineNote(void 0);
					} else {
						setError(void 0);
						setOfflineNote("Local A2API gateway (" + hostLabel + ") is idle. Start it when needed with: arc-a2api serve");
					}
				}
			}, [callEmbeddedRpc, resolveAdminSession]);
			(0, react.useEffect)(() => { load(); }, [load]);
			const call = async (path, method, body, rpcPayload) => {
				setBusy(true);
				setError(void 0);
				try {
					if (rpcPayload) {
						const embedded = await callEmbeddedRpc(rpcPayload);
						if (embedded) {
							if (embedded.store) setData(embedded.store);
							onUpdated && onUpdated();
							return true;
						}
					}
					const sess = await resolveAdminSession();
					const response = await fetch(sess.baseUrl + path, {
						method: method || "POST",
						headers: buildHeaders(sess.token, body !== void 0),
						body: body === void 0 ? void 0 : JSON.stringify(body)
					});
					const json = await response.json().catch(() => ({}));
					if (!response.ok) throw new Error(json && json.error && json.error.message ? json.error.message : "HTTP " + response.status);
					if (json.store) setData(json.store);
					onUpdated && onUpdated();
					return true;
				} catch (e) {
					setError(e && e.message ? e.message : String(e));
					return false;
				} finally {
					setBusy(false);
				}
			};
			const addAccount = async () => {
				const ok = await call("/admin/accounts", "POST", { curl, makeDefault: false }, { action: "add", curl, makeDefault: false });
				if (ok) setCurl("");
			};
			const importElectron = () => call("/admin/accounts/import-electron", "POST", {}, { action: "import-electron" });
			const onTokenChange = (val) => {
				setAdminToken(val);
				try {
					if (val.trim()) globalThis.sessionStorage?.setItem(A2API_TOKEN_STORAGE_KEY, val.trim());
					else globalThis.sessionStorage?.removeItem(A2API_TOKEN_STORAGE_KEY);
				} catch {}
			};
			const accounts = data && Array.isArray(data.accounts) ? data.accounts : [];
			return (0, react_jsx_runtime.jsxs)("section", {
				className: ModelsSection_module_css_default["oauthSection"],
				"aria-label": "A2API Gemini App accounts",
				children: [
					(0, react_jsx_runtime.jsxs)("div", {
						className: ModelsSection_module_css_default["oauthHead"],
						children: [
							(0, react_jsx_runtime.jsx)("h3", { className: ModelsSection_module_css_default["oauthSectionTitle"], children: "A2API (Gemini App)" }),
							(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["oauthMeta"], children: accounts.length + " account" + (accounts.length === 1 ? "" : "s") + ", gateway " + String(gatewayUrl || A2API_BASE).replace("http://", "").replace("https://", "") })
						]
					}),
					error ? (0, react_jsx_runtime.jsx)("p", { className: ModelsSection_module_css_default["error"], children: error }) : null,
					offlineNote ? (0, react_jsx_runtime.jsx)("p", { className: ModelsSection_module_css_default["oauthMeta"], children: offlineNote }) : null,
					accounts.length > 0 ? (0, react_jsx_runtime.jsx)("div", {
						className: ModelsSection_module_css_default["oauthGrid"],
						children: accounts.map((account, idx) => {
							const cleanName = typeof account.name === "string" ? account.name.trim() : "";
							const cleanEmail = typeof account.email === "string" ? account.email.trim() : "";
							const cleanId = typeof account.id === "string" ? account.id.trim() : "";
							const cardLabel = ((cleanName && cleanName !== cleanEmail) ? cleanName : (cleanEmail || cleanName)) || cleanId || "Account";
							const modelTitles = Array.isArray(account.models) ? account.models.map((m) => m && m.title ? String(m.title).trim() : "").filter(Boolean).join(", ") : "";
							return (0, react_jsx_runtime.jsxs)("div", {
								className: ModelsSection_module_css_default["oauthCard"],
								children: [
									(0, react_jsx_runtime.jsxs)("div", {
										className: ModelsSection_module_css_default["oauthCardIdentity"],
										children: [
											(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["oauthCardName"], children: (account.isDefault ? "Default: " : "") + cardLabel }),
											(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["oauthCardSub"], children: "u/" + (account.authUser ?? 0) + ", " + (account.enabled ? "enabled" : "disabled") + ", " + (modelTitles || "no models") })
										]
									}),
									(0, react_jsx_runtime.jsxs)("div", {
										className: ModelsSection_module_css_default["oauthCardActions"],
										children: [
											account.isDefault ? null : (0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["secondaryButton"], disabled: disabled || busy, onClick: () => call("/admin/accounts/" + encodeURIComponent(account.id) + "/default", "POST", {}, { action: "default", id: account.id }), children: "Set default" }),
											(0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["secondaryButton"], disabled: disabled || busy, onClick: () => call("/admin/accounts/" + encodeURIComponent(account.id) + "/toggle", "POST", { enabled: !account.enabled }, { action: "toggle", id: account.id, enabled: !account.enabled }), children: account.enabled ? "Disable" : "Enable" }),
											(0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["dangerButton"], disabled: disabled || busy, onClick: () => call("/admin/accounts/" + encodeURIComponent(account.id), "DELETE", void 0, { action: "remove", id: account.id }), children: "Remove" })
										]
									})
								]
							}, cleanId || idx);
						})
					}) : (0, react_jsx_runtime.jsx)("p", { className: ModelsSection_module_css_default["oauthMeta"], children: "No A2API accounts connected yet." }),
					(0, react_jsx_runtime.jsxs)("div", {
						className: ModelsSection_module_css_default["oauthBox"],
						children: [
							(0, react_jsx_runtime.jsxs)("div", {
								className: ModelsSection_module_css_default["oauthHead"],
								children: [
									(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["fieldLabel"], children: "Add account" }),
									(0, react_jsx_runtime.jsx)("a", { className: ModelsSection_module_css_default["oauthLink"], href: "https://gemini.google.com/app", target: "_blank", rel: "noopener noreferrer", children: "Sign in at gemini.google.com" })
								]
							}),
							(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["oauthMeta"], children: "Sign in at gemini.google.com in your browser or Gemini desktop app, then click Import from Gemini desktop or paste a Cookie header / Copy as cURL snippet below." }),
							(0, react_jsx_runtime.jsx)("input", { className: ModelsSection_module_css_default["input"], type: "password", value: adminToken, placeholder: "Local A2API admin bearer token (auto-filled when embedded)", "aria-label": "A2API admin bearer token", disabled: disabled || busy, onChange: (e) => onTokenChange(e.target.value) }),
							(0, react_jsx_runtime.jsx)("textarea", { className: ModelsSection_module_css_default["input"], rows: 2, value: curl, placeholder: "Cookie: __Secure-1PSID=...  or  curl 'https://gemini.google.com/...' -H 'cookie: ...'", "aria-label": "Cookie header or cURL", disabled: disabled || busy, onChange: (e) => setCurl(e.target.value) }),
							(0, react_jsx_runtime.jsxs)("div", {
								className: ModelsSection_module_css_default["oauthActions"],
								children: [
									(0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["primaryButton"], disabled: disabled || busy || curl.trim().length === 0, onClick: addAccount, children: busy ? "Working..." : "Add account" }),
									(0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["secondaryButton"], disabled: disabled || busy, onClick: importElectron, children: "Import from Gemini desktop" }),
									(0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["secondaryButton"], disabled: busy, onClick: load, children: "Refresh" })
								]
							})
						]
					})
				]
			});
		}
`;

export function applyA2APIPatches({ text, put, must, mustParse, report }) {
  const p = 'dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-models/lib/client.js';
  let s = text(p);
  s = replaceOnce(s, '\t\tfunction ProviderEditor(props) {', `${A2API_SECTION}\n\t\tfunction ProviderEditor(props) {`, 'insert A2APIAccountsSection');
  s = replaceOnce(
    s,
    `\t\t\t\t\t\tonUpdated: (target) => announceSaved(target),\n\t\t\t\t\t}),`,
    `\t\t\t\t\t\tonUpdated: (target) => announceSaved(target),\n\t\t\t\t\t}),\n\t\t\t\t\t(0, react_jsx_runtime.jsx)(A2APIAccountsSection, {\n\t\t\t\t\t\tdisabled: !state.writable,\n\t\t\t\t\t\tonUpdated: () => {}\n\t\t\t\t\t}),`,
    'render A2APIAccountsSection below OAuthProvidersSection on Settings -> Models',
  );
  if (typeof mustParse === 'function') mustParse(s, p);
  put(p, s);
  must(true, 'a2api settings section applied');
  report.push('A2API: Settings -> Models shows the A2API Gemini App accounts section with bearer auth and unclipped account identities');
}
