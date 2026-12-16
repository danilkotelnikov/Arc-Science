#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    OpenAI,
    Anthropic,
    Google,
}

pub fn provider_for_model(model: &str) -> Provider {
    let lower = model.trim().to_ascii_lowercase();
    if lower.starts_with("anthropic/") || lower.starts_with("claude-") {
        Provider::Anthropic
    } else if lower.starts_with("google/") || lower.starts_with("gemini") {
        Provider::Google
    } else {
        Provider::OpenAI
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdapterSpec {
    pub provider: Provider,
    pub path: &'static str,
    pub auth_header: &'static str,
    pub auth_prefix: &'static str,
}

pub fn adapter_for_model(model: &str) -> AdapterSpec {
    match provider_for_model(model) {
        Provider::OpenAI => AdapterSpec {
            provider: Provider::OpenAI,
            path: "/chat/completions",
            auth_header: "authorization",
            auth_prefix: "Bearer ",
        },
        Provider::Anthropic => AdapterSpec {
            provider: Provider::Anthropic,
            path: "/v1/messages",
            auth_header: "x-api-key",
            auth_prefix: "",
        },
        Provider::Google => AdapterSpec {
            provider: Provider::Google,
            path: "/v1beta/openai/chat/completions",
            auth_header: "authorization",
            auth_prefix: "Bearer ",
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_provider_and_adapter_routing() {
        let a = adapter_for_model("anthropic/claude-sonnet-4-5");
        assert_eq!(a.provider, Provider::Anthropic);
        assert_eq!(a.path, "/v1/messages");
        assert_eq!(a.auth_header, "x-api-key");

        let g = adapter_for_model("gemini-2.5-pro");
        assert_eq!(g.provider, Provider::Google);
        assert_eq!(g.path, "/v1beta/openai/chat/completions");

        let o = adapter_for_model("gpt-5");
        assert_eq!(o.provider, Provider::OpenAI);
        assert_eq!(o.path, "/chat/completions");
        assert_eq!(o.auth_prefix, "Bearer ");
    }
}