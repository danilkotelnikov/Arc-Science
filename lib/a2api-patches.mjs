// Arc Harness Settings -> Models account section for A2API (Gemini App).
// Runs after lib/oauth-patches.mjs because it anchors on OAuthProvidersSection.
function replaceOnce(code, find, repl, what) {
  const n = code.split(find).length - 1;
  if (n !== 1) throw new Error(`a2api-patches: ${what}: expected 1 match, found ${n}`);
  return code.replace(find, () => repl);
}

const A2API_SECTION = `
		const A2API_BASE = "http://127.0.0.1:3065";
		function A2APIAccountsSection({ disabled, onUpdated }) {
			const [data, setData] = (0, react.useState)(void 0);
			const [error, setError] = (0, react.useState)(void 0);
			const [busy, setBusy] = (0, react.useState)(false);
			const [curl, setCurl] = (0, react.useState)("");
			const load = (0, react.useCallback)(async () => {
				try {
					const response = await fetch(A2API_BASE + "/admin/accounts");
					if (!response.ok) throw new Error("HTTP " + response.status);
					const next = await response.json();
					setData(next);
					setError(void 0);
				} catch {
					setData(void 0);
					setError("A2API gateway is not running at 127.0.0.1:3065. Start it with: arc-a2api serve");
				}
			}, []);
			(0, react.useEffect)(() => { load(); }, [load]);
			const call = async (path, method, body) => {
				setBusy(true);
				setError(void 0);
				try {
					const response = await fetch(A2API_BASE + path, {
						method: method || "POST",
						headers: body === void 0 ? void 0 : { "Content-Type": "application/json" },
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
				const ok = await call("/admin/accounts", "POST", { curl, makeDefault: false });
				if (ok) setCurl("");
			};
			const importElectron = () => call("/admin/accounts/import-electron", "POST", {});
			const accounts = data && Array.isArray(data.accounts) ? data.accounts : [];
			return (0, react_jsx_runtime.jsxs)("section", {
				className: ModelsSection_module_css_default["oauthSection"],
				"aria-label": "A2API Gemini App accounts",
				children: [
					(0, react_jsx_runtime.jsxs)("div", {
						className: ModelsSection_module_css_default["oauthHead"],
						children: [
							(0, react_jsx_runtime.jsx)("h3", { className: ModelsSection_module_css_default["oauthSectionTitle"], children: "A2API (Gemini App)" }),
							(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["oauthMeta"], children: accounts.length + " account" + (accounts.length === 1 ? "" : "s") + " · gateway 127.0.0.1:3065" })
						]
					}),
					error ? (0, react_jsx_runtime.jsx)("p", { className: ModelsSection_module_css_default["error"], children: error }) : null,
					accounts.length > 0 ? (0, react_jsx_runtime.jsx)("div", {
						className: ModelsSection_module_css_default["oauthGrid"],
						children: accounts.map((account) => (0, react_jsx_runtime.jsxs)("div", {
							className: ModelsSection_module_css_default["oauthCard"],
							children: [
								(0, react_jsx_runtime.jsxs)("div", {
									className: ModelsSection_module_css_default["oauthCardIdentity"],
									children: [
										(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["oauthCardName"], children: (account.isDefault ? "Default · " : "") + (account.email || account.name) }),
										(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["oauthCardSub"], children: "u/" + account.authUser + " · " + (account.enabled ? "enabled" : "disabled") + " · " + (account.models.map((m) => m.title).join(", ") || "no models") })
									]
								}),
								(0, react_jsx_runtime.jsxs)("div", {
									className: ModelsSection_module_css_default["oauthCardActions"],
									children: [
										account.isDefault ? null : (0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["secondaryButton"], disabled: disabled || busy, onClick: () => call("/admin/accounts/" + encodeURIComponent(account.id) + "/default", "POST", {}), children: "Set default" }),
										(0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["secondaryButton"], disabled: disabled || busy, onClick: () => call("/admin/accounts/" + encodeURIComponent(account.id) + "/toggle", "POST", { enabled: !account.enabled }), children: account.enabled ? "Disable" : "Enable" }),
										(0, react_jsx_runtime.jsx)("button", { type: "button", className: ModelsSection_module_css_default["dangerButton"], disabled: disabled || busy, onClick: () => call("/admin/accounts/" + encodeURIComponent(account.id), "DELETE", void 0), children: "Remove" })
									]
								})
							]
						}, account.id))
					}) : (0, react_jsx_runtime.jsx)("p", { className: ModelsSection_module_css_default["oauthMeta"], children: "No A2API accounts connected yet." }),
					(0, react_jsx_runtime.jsxs)("div", {
						className: ModelsSection_module_css_default["oauthBox"],
						children: [
							(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["fieldLabel"], children: "Add account" }),
							(0, react_jsx_runtime.jsx)("span", { className: ModelsSection_module_css_default["oauthMeta"], children: "Paste the Cookie header or Copy as cURL text from a signed-in gemini.google.com request. Import from Gemini desktop reads every Google account signed into the Gemini app and keeps the configured default account when present." }),
							(0, react_jsx_runtime.jsx)("textarea", { className: ModelsSection_module_css_default["input"], rows: 3, value: curl, placeholder: "Cookie: __Secure-1PSID=...  or  curl 'https://gemini.google.com/...' -H 'cookie: ...'", "aria-label": "Cookie header or cURL", disabled: disabled || busy, onChange: (e) => setCurl(e.target.value) }),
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
    `\t\t\t\t\t(0, react_jsx_runtime.jsx)(OAuthProvidersSection, {\n\t\t\t\t\t\trows: state.rows,`,
    `\t\t\t\t\t(0, react_jsx_runtime.jsx)(A2APIAccountsSection, {\n\t\t\t\t\t\tdisabled: !state.writable,\n\t\t\t\t\t\tonUpdated: () => {}\n\t\t\t\t\t}),\n\t\t\t\t\t(0, react_jsx_runtime.jsx)(OAuthProvidersSection, {\n\t\t\t\t\t\trows: state.rows,`,
    'render A2APIAccountsSection on Settings -> Models',
  );
  if (typeof mustParse === 'function') mustParse(s, p);
  put(p, s);
  must(true, 'a2api settings section applied');
  report.push('A2API: Settings -> Models shows the A2API Gemini App accounts section (multi-account, default, enable, remove, cURL/desktop import)');
}
