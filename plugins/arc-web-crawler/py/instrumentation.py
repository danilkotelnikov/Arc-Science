"""Bounded browser actions and network summaries for Arc Crawler.

Actions run inside the target browser context. Returned telemetry contains counts
and extracted data, never CAPTCHA tokens, cookies or implementation source.
"""
from __future__ import annotations

from typing import Any

MAX_ACTIONS = 40
MAX_EXTRACT_ITEMS = 25
MAX_TEXT_CHARS = 8000
ALLOWED_ACTIONS = {"wait", "wait_selector", "click", "fill", "evaluate", "extract", "scroll", "inject_captcha"}


def validate_actions(value: Any) -> list[dict[str, Any]]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_ACTIONS:
        raise ValueError(f"actions must be a list with at most {MAX_ACTIONS} entries")
    actions: list[dict[str, Any]] = []
    for index, raw in enumerate(value):
        if not isinstance(raw, dict):
            raise ValueError(f"action {index} must be an object")
        kind = str(raw.get("type") or "")
        if kind not in ALLOWED_ACTIONS:
            raise ValueError(f"action {index} has unsupported type '{kind}'")
        action = dict(raw)
        action["type"] = kind
        if kind in {"click", "fill", "extract", "wait_selector"} and not str(raw.get("selector") or "").strip():
            raise ValueError(f"action {index} requires a selector")
        if kind == "fill" and not isinstance(raw.get("value"), str):
            raise ValueError(f"action {index} requires a string value")
        if kind == "evaluate" and not isinstance(raw.get("script"), str):
            raise ValueError(f"action {index} requires a script string")
        if kind == "inject_captcha" and not str(raw.get("token") or ""):
            raise ValueError(f"action {index} requires a CAPTCHA token")
        actions.append(action)
    return actions


def _bounded(value: Any, maximum: int = MAX_TEXT_CHARS) -> Any:
    if isinstance(value, str):
        return value[:maximum]
    if isinstance(value, (dict, list)):
        text = str(value)
        if len(text) > maximum:
            return text[:maximum]
    return value


def run_browser_actions(page: Any, actions: list[dict[str, Any]]) -> dict[str, Any]:
    """Run validated actions on one page and return bounded telemetry."""
    telemetry: dict[str, Any] = {"completed": 0, "extractions": [], "evaluations": [], "injections": []}
    for index, action in enumerate(actions):
        kind = action["type"]
        timeout_ms = max(250, min(30_000, int(action.get("timeout_ms") or 5000)))
        if kind == "wait":
            page.wait_for_timeout(max(0, min(30_000, int(action.get("ms") or 1000))))
        elif kind == "wait_selector":
            page.wait_for_selector(action["selector"], timeout=timeout_ms, state=str(action.get("state") or "visible"))
        elif kind == "click":
            page.locator(action["selector"]).first.click(timeout=timeout_ms)
        elif kind == "fill":
            page.locator(action["selector"]).first.fill(action["value"], timeout=timeout_ms)
        elif kind == "scroll":
            page.mouse.wheel(0, max(-20_000, min(20_000, int(action.get("y") or 1200))))
        elif kind == "evaluate":
            result = page.evaluate(action["script"], action.get("arg"), isolated_context=False)
            telemetry["evaluations"].append({"index": index, "result": _bounded(result)})
        elif kind == "extract":
            locator = page.locator(action["selector"])
            count = min(int(locator.count()), MAX_EXTRACT_ITEMS)
            attribute = str(action.get("attribute") or "")
            items = []
            for item_index in range(count):
                node = locator.nth(item_index)
                if attribute:
                    value = node.get_attribute(attribute)
                elif action.get("html") is True:
                    value = node.inner_html()
                else:
                    value = node.inner_text()
                items.append(_bounded(value or ""))
            telemetry["extractions"].append({"index": index, "selector": action["selector"], "items": items})
        elif kind == "inject_captcha":
            # The script changes only the response fields of the requested widget family.
            # Source-specific submit selectors remain optional and are never guessed.
            script = """({token, kind, submitSelector}) => {
                const names = kind === 'turnstile' ? ['cf-turnstile-response'] :
                    kind === 'hcaptcha' ? ['h-captcha-response', 'g-recaptcha-response'] :
                    ['g-recaptcha-response'];
                let count = 0;
                for (const name of names) {
                    for (const field of document.querySelectorAll(`textarea[name="${name}"], input[name="${name}"]`)) {
                        field.value = token;
                        field.dispatchEvent(new Event('input', {bubbles: true}));
                        field.dispatchEvent(new Event('change', {bubbles: true}));
                        count++;
                    }
                }
                if (count && submitSelector) {
                    const button = document.querySelector(submitSelector);
                    if (button) button.click(); else count = -count;
                }
                return count;
            }"""
            count = page.evaluate(script, {
                "token": action["token"],
                "kind": str(action.get("kind") or "recaptcha"),
                "submitSelector": str(action.get("submit_selector") or ""),
            }, isolated_context=False)
            telemetry["injections"].append({"index": index, "kind": str(action.get("kind") or "recaptcha"), "fields": abs(int(count or 0)), "submitted": int(count or 0) > 0 and bool(action.get("submit_selector"))})
        telemetry["completed"] += 1
    return telemetry


def summarize_network(session: Any, limit: int = 100) -> list[dict[str, Any]]:
    """Read bounded request metadata without returning response bodies."""
    if not getattr(session, "network", None):
        return []
    output = []
    for response in session.network.search(limit=max(1, min(100, int(limit)))):
        meta = getattr(response, "meta", {}) or {}
        output.append({
            "url": str(getattr(response, "url", "") or ""),
            "method": str(getattr(response, "method", "") or ""),
            "status": int(getattr(response, "status", 0) or 0),
            "resource_type": str(meta.get("resource_type") or ""),
        })
    return output
