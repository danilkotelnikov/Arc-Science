// Arc Harness Settings -> Models collapsible account section for A2API (Gemini web session bridge).
// Runs after lib/oauth-patches.mjs because it anchors on OAuthProvidersSection.
function replaceOnce(code, find, repl, what) {
  const n = code.split(find).length - 1;
  if (n !== 1) throw new Error(`a2api-patches: ${what}: expected 1 match, found ${n}`);
  return code.replace(find, () => repl);
}

const A2API_SECTION = `
		const A2API_BASE = "http://127.0.0.1:3065";
		function sanitizeLoopbackBaseUrl(raw) {
			if (typeof raw !== "string" || !raw.trim()) return A2API_BASE;
			try {
				const u = new URL(raw.trim());
				const host = u.hostname.toLowerCase();
				if (u.protocol !== "http:" || !u.port) return A2API_BASE;
				if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]" && host !== "::1") return A2API_BASE;
				return u.origin;
			} catch {
				return A2API_BASE;
			}
		}
		function A2APIAccountsSection({ disabled, onUpdated }) {
			const [data, setData] = (0, react.useState)(void 0);
			const [error, setError] = (0, react.useState)(void 0);
			const [offlineNote, setOfflineNote] = (0, react.useState)(void 0);
			const [needsToken, setNeedsToken] = (0, react.useState)(false);
			const [showCookieForm, setShowCookieForm] = (0, react.useState)(false);
			const [busy, setBusy] = (0, react.useState)(false);
			const [curl, setCurl] = (0, react.useState)("");
			const [adminToken, setAdminToken] = (0, react.useState)("");
			const adminTokenRef = react.useRef ? (0, react.useRef)("") : { current: "" };
			const loadSeqRef = react.useRef ? (0, react.useRef)(0) : { current: 0 };
			const resolveAdminSession = (0, react.useCallback)(async (overrideToken) => {
				let tok = typeof overrideToken === "string" && overrideToken.trim()
					? overrideToken.trim()
					: String(adminTokenRef.current || "").trim();
				let baseUrl = A2API_BASE;
				try {
					let sessRes = await fetch("api/arc-a2api/admin-session", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
					if (!sessRes.ok) {
						sessRes = await fetch("/api/arc-a2api/admin-session", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
					}
					if (sessRes.ok) {
						const sess = await sessRes.json().catch(() => ({}));
						if (typeof sess?.baseUrl === "string" && sess.baseUrl) baseUrl = sanitizeLoopbackBaseUrl(sess.baseUrl);
						if (!tok && typeof sess?.token === "string" && sess.token) tok = sess.token;
					}
				} catch {}
				return { baseUrl, token: tok };
			}, []);
			const callEmbeddedRpc = (0, react.useCallback)(async (payload) => {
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
				return json;
			}, []);
			const buildHeaders = (tok, hasBody) => {
				const h = { "X-A2API-Admin": "1" };
				if (tok) h["Authorization"] = "Bearer " + tok;
				if (hasBody) h["Content-Type"] = "application/json";
				return h;
			};
			const load = (0, react.useCallback)(async () => {
				const seq = ++loadSeqRef.current;
				try {
					let embedded = null;
					try {
						embedded = await callEmbeddedRpc({ action: "list" });
					} catch (rpcErr) {
						if (rpcErr && typeof rpcErr.status === "number") throw rpcErr;
					}
					if (seq !== loadSeqRef.current) return;
					if (embedded && embedded.store) {
						setData(embedded.store);
						setError(void 0);
						setOfflineNote(void 0);
						setNeedsToken(false);
						return;
					}
					const sess = await resolveAdminSession();
					const response = await fetch(sanitizeLoopbackBaseUrl(sess.baseUrl) + "/admin/accounts", {
						headers: buildHeaders(sess.token, false)
					});
					if (!response.ok) {
						const errJson = await response.json().catch(() => ({}));
						const err = new Error(errJson?.error?.message || ("HTTP " + response.status));
						err.status = response.status;
						throw err;
					}
					const next = await response.json();
					if (seq !== loadSeqRef.current) return;
					setData(next);
					setError(void 0);
					setOfflineNote(void 0);
					setNeedsToken(false);
				} catch (e) {
					if (seq !== loadSeqRef.current) return;
					setData(void 0);
					const isAuth = (e && (e.status === 401 || e.status === 403)) || (e && e.message && /401|403|Unauthorized|Forbidden|bearer key/i.test(e.message));
					if (isAuth) {
						setNeedsToken(true);
						setError("Web session bridge token required. Enter the local gateway token below.");
						setOfflineNote(void 0);
					} else {
						setNeedsToken(false);
						setError(void 0);
						setOfflineNote("Local Gemini web session bridge is idle.");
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
							setNeedsToken(false);
							onUpdated && onUpdated();
							return true;
						}
					}
					const sess = await resolveAdminSession();
					const response = await fetch(sanitizeLoopbackBaseUrl(sess.baseUrl) + path, {
						method: method || "POST",
						headers: buildHeaders(sess.token, body !== void 0),
						body: body === void 0 ? void 0 : JSON.stringify(body)
					});
					const json = await response.json().catch(() => ({}));
					if (!response.ok) throw new Error(json && json.error && json.error.message ? json.error.message : "HTTP " + response.status);
					if (json.store) setData(json.store);
					setNeedsToken(false);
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
				const submittedCurl = curl;
				try {
					const ok = await call("/admin/accounts", "POST", { curl: submittedCurl, makeDefault: false }, { action: "add", curl: submittedCurl, makeDefault: false });
					if (ok) setShowCookieForm(false);
				} finally {
					setCurl("");
				}
			};
			const importElectron = () => call("/admin/accounts/import-electron", "POST", {}, { action: "import-electron" });
			const onTokenChange = (val) => {
				adminTokenRef.current = val;
				setAdminToken(val);
			};
			const accounts = data && Array.isArray(data.accounts) ? data.accounts : [];
			const summaryText = accounts.length > 0
				? ("Gemini web session bridge (" + accounts.length + " connected)")
				: "Gemini web session bridge (optional cookie import)";
			const cookieOpen = showCookieForm || accounts.length === 0 || needsToken;
			return (0, react_jsx_runtime.jsxs)("details", {
				className: ModelsSection_module_css_default["customized"],
				"aria-label": "Gemini web session bridge",
				children: [
					(0, react_jsx_runtime.jsx)("summary", {
						className: ModelsSection_module_css_default["customizedSummary"],
						children: summaryText
					}),
					(0, react_jsx_runtime.jsxs)("div", {
						className: ModelsSection_module_css_default["customizedBody"],
						children: [
							(0, react_jsx_runtime.jsxs)("div", {
								className: ModelsSection_module_css_default["oauthSection"],
								children: [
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
											const statusWord = account.enabled ? "Active" : "Paused";
											return (0, react_jsx_runtime.jsxs)("div", {
												className: ModelsSection_module_css_default["oauthCard"],
												children: [
													(0, react_jsx_runtime.jsxs)("div", {
														className: ModelsSection_module_css_default["oauthCardIdentity"],
														children: [
															(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["oauthCardName"], children: (account.isDefault ? "Default: " : "") + cardLabel }),
															(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["oauthCardSub"], children: statusWord + ", " + (modelTitles || "no models") })
														]
													}),
													(0, react_jsx_runtime.jsxs)("div", {
														className: ModelsSection_module_css_default["oauthCardActions"],
														children: [
															account.isDefault ? null : (0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["secondaryButton"], disabled: disabled || busy, onClick: () => call("/admin/accounts/" + encodeURIComponent(account.id) + "/default", "POST", {}, { action: "default", id: account.id }), children: "Set default" }),
															(0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["secondaryButton"], disabled: disabled || busy, onClick: () => call("/admin/accounts/" + encodeURIComponent(account.id) + "/toggle", "POST", { enabled: !account.enabled }, { action: "toggle", id: account.id, enabled: !account.enabled }), children: account.enabled ? "Disable" : "Enable" }),
															(0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["secondaryButton"], disabled: disabled || busy, onClick: () => call("/admin/accounts/" + encodeURIComponent(account.id), "DELETE", void 0, { action: "remove", id: account.id }), children: "Remove" })
														]
													})
												]
											}, cleanId || idx);
										})
									}) : null,
									(0, react_jsx_runtime.jsxs)("div", {
										className: ModelsSection_module_css_default["oauthActions"],
										children: [
											(0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["secondaryButton"], disabled: disabled || busy, onClick: importElectron, children: "Import from Gemini app" }),
											accounts.length > 0 ? (0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["secondaryButton"], disabled: disabled || busy, onClick: () => setShowCookieForm((v) => !v), children: showCookieForm ? "Hide cookie form" : "Paste cookie" }) : null,
											(0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["secondaryButton"], disabled: busy, onClick: load, children: "Refresh" })
										]
									}),
									cookieOpen ? (0, react_jsx_runtime.jsxs)("div", {
										className: ModelsSection_module_css_default["oauthBox"],
										children: [
											(0, react_jsx_runtime.jsxs)("div", {
												className: ModelsSection_module_css_default["oauthHead"],
												children: [
													(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["fieldLabel"], children: "Import browser session cookie" }),
													(0, react_jsx_runtime.jsx)("a", { className: ModelsSection_module_css_default["oauthLink"], href: "https://gemini.google.com/app", target: "_blank", rel: "noopener noreferrer", children: "Open gemini.google.com" })
												]
											}),
											needsToken ? (0, react_jsx_runtime.jsx)("input", { className: ModelsSection_module_css_default["input"], type: "password", value: adminToken, placeholder: "Local gateway token", "aria-label": "A2API gateway token", disabled: disabled || busy, onChange: (e) => onTokenChange(e.target.value) }) : null,
											(0, react_jsx_runtime.jsx)("textarea", { className: ModelsSection_module_css_default["input"], rows: 2, value: curl, placeholder: "Paste Cookie header or Copy as cURL from gemini.google.com", "aria-label": "Cookie header or cURL", disabled: disabled || busy, onChange: (e) => setCurl(e.target.value) }),
											(0, react_jsx_runtime.jsx)("div", {
												className: ModelsSection_module_css_default["oauthActions"],
												children: (0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["primaryButton"], disabled: disabled || busy || curl.trim().length === 0, onClick: addAccount, children: busy ? "Working..." : "Save session" })
											})
										]
									}) : null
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
    `\t\t\t\t\t\tonUpdated: (target) => announceSaved(target),\n\t\t\t\t\t}),\n\t\t\t\t\t(0, react_jsx_runtime.jsx)(A2APIAccountsSection, {\n\t\t\t\t\t\tdisabled: !state.writable,\n\t\t\t\t\t\tonUpdated: () => announceSaved("Gemini web session bridge")\n\t\t\t\t\t}),`,
    'render A2APIAccountsSection below OAuthProvidersSection on Settings -> Models',
  );
  if (typeof mustParse === 'function') mustParse(s, p);
  put(p, s);
  must(true, 'a2api settings section applied');
  report.push('A2API: Settings -> Models folds the Gemini web session bridge into a clean disclosure without loopback port or bearer-token clutter');
}
