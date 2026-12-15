use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxProfile {
    pub platform: &'static str,
    pub mechanism: &'static str,
    pub restrictions: Vec<&'static str>,
}

pub fn current_profile() -> SandboxProfile {
    if cfg!(windows) {
        SandboxProfile {
            platform: "windows",
            mechanism: "job-object+restricted-token+CREATE_NO_WINDOW",
            restrictions: vec![
                "filesystem workspace write only",
                "no network unless allowed",
                "no child window creation",
            ],
        }
    } else if cfg!(target_os = "linux") {
        SandboxProfile {
            platform: "linux",
            mechanism: "landlock+seccomp-bpf+namespaces",
            restrictions: vec![
                "filesystem workspace write only",
                "no network unless allowed",
                "restricted syscalls",
            ],
        }
    } else if cfg!(target_os = "macos") {
        SandboxProfile {
            platform: "macos",
            mechanism: "seatbelt",
            restrictions: vec![
                "filesystem workspace write only",
                "no network unless allowed",
            ],
        }
    } else {
        SandboxProfile {
            platform: "generic",
            mechanism: "none",
            restrictions: vec!["filesystem workspace write only"],
        }
    }
}

pub fn validate_command(argv: &[String], workspace: &Path) -> Result<(), String> {
    if argv.is_empty() {
        return Err("empty argv".to_string());
    }
    if argv[0].trim().is_empty() {
        return Err("empty executable".to_string());
    }
    for arg in argv {
        if arg.contains('\0') {
            return Err("nul byte in command argument".to_string());
        }
    }
    if workspace.as_os_str().is_empty() {
        return Err("empty workspace path".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn test_profile_non_empty() {
        let profile = current_profile();
        assert!(!profile.platform.is_empty());
        assert!(!profile.mechanism.is_empty());
        assert!(!profile.restrictions.is_empty());
    }

    #[test]
    fn test_validate_command_checks() {
        let ws = PathBuf::from(".");
        assert!(validate_command(&[], &ws).is_err());
        assert!(validate_command(&["echo\0hi".to_string()], &ws).is_err());
        assert!(validate_command(&["echo".to_string(), "ok".to_string()], &ws).is_ok());
    }
}