// Shared zero-dependency Windows PE icon, VersionInfo, and 0x0409 English locale builder.
// Included from crate build.rs scripts (`include!("../win_pe_build.rs");`).
fn embed_windows_pe_metadata(file_description: &str, original_filename: &str) {
    println!("cargo:rerun-if-changed=../win_pe_build.rs");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        return;
    }

    let out_dir = match std::env::var("OUT_DIR") {
        Ok(v) => std::path::PathBuf::from(v),
        Err(_) => return,
    };
    let manifest_dir = match std::env::var("CARGO_MANIFEST_DIR") {
        Ok(v) => std::path::PathBuf::from(v),
        Err(_) => return,
    };

    // Locate icon in repo theme/resources or ~/.arc/arc-harness.ico
    let repo_root = manifest_dir.parent().and_then(|p| p.parent());
    let mut icon_candidates = Vec::new();
    if let Some(root) = repo_root {
        icon_candidates.push(root.join("theme").join("tray.ico"));
        icon_candidates.push(root.join("resources").join("tray.ico"));
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        icon_candidates.push(std::path::PathBuf::from(profile).join(".arc").join("arc-harness.ico"));
    }
    let icon_path = icon_candidates.into_iter().find(|p| p.is_file());

    // Locate Windows SDK rc.exe
    let kits_bin = std::path::Path::new(r"C:\Program Files (x86)\Windows Kits\10\bin");
    let mut rc_exe = None;
    if kits_bin.is_dir() {
        if let Ok(entries) = std::fs::read_dir(kits_bin) {
            let mut versions: Vec<std::path::PathBuf> = entries
                .flatten()
                .map(|e| e.path().join("x64").join("rc.exe"))
                .filter(|p| p.is_file())
                .collect();
            versions.sort();
            rc_exe = versions.pop();
        }
    }
    let Some(rc_bin) = rc_exe else {
        return;
    };

    let rc_path = out_dir.join("arc_pe_meta.rc");
    let res_path = out_dir.join("arc_pe_meta.res");

    let escape_rc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let mut rc_text = String::from("#pragma code_page(65001)\n");
    if let Some(ico) = &icon_path {
        println!("cargo:rerun-if-changed={}", ico.display());
        let escaped = escape_rc(&ico.to_string_lossy());
        rc_text.push_str(&format!("1 ICON \"{escaped}\"\n"));
    }
    let pkg_ver = std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| String::from("1.0.0"));
    let base_ver = pkg_ver.split(['-', '+']).next().unwrap_or("1.0.0");
    let mut nums = base_ver
        .split('.')
        .map(|s| s.parse::<u32>().map(|v| v.min(u16::MAX as u32) as u16).unwrap_or(0))
        .collect::<Vec<u16>>();
    while nums.len() < 4 {
        nums.push(0);
    }
    let comma_ver = format!("{},{},{},{}", nums[0], nums[1], nums[2], nums[3]);
    let dot4_ver = format!("{}.{}.{}.{}", nums[0], nums[1], nums[2], nums[3]);
    let esc_desc = escape_rc(file_description);
    let esc_orig = escape_rc(original_filename);
    let esc_pkg_ver = escape_rc(&pkg_ver);

    rc_text.push_str(&format!(
        r#"1 VERSIONINFO
FILEVERSION {comma_ver}
PRODUCTVERSION {comma_ver}
FILEFLAGSMASK 0x3fL
FILEFLAGS 0x0L
FILEOS 0x40004L
FILETYPE 0x1L
FILESUBTYPE 0x0L
BEGIN
    BLOCK "StringFileInfo"
    BEGIN
        BLOCK "040904B0"
        BEGIN
            VALUE "CompanyName", "Arc Science\0"
            VALUE "FileDescription", "{desc}\0"
            VALUE "FileVersion", "{dot4_ver}\0"
            VALUE "InternalName", "{orig}\0"
            VALUE "LegalCopyright", "Copyright (c) 2026 Arc Science. MIT License.\0"
            VALUE "OriginalFilename", "{orig}\0"
            VALUE "ProductName", "Arc Harness\0"
            VALUE "ProductVersion", "{pkg_ver}\0"
        END
    END
    BLOCK "VarFileInfo"
    BEGIN
        VALUE "Translation", 0x0409, 1200
    END
END
"#,
        comma_ver = comma_ver,
        dot4_ver = dot4_ver,
        pkg_ver = esc_pkg_ver,
        desc = esc_desc,
        orig = esc_orig,
    ));

    if let Err(e) = std::fs::write(&rc_path, rc_text) {
        println!("cargo:warning=win_pe_build: failed writing rc file: {e}");
        return;
    }

    let status = std::process::Command::new(&rc_bin)
        .args(["/nologo", "/fo"])
        .arg(&res_path)
        .arg(&rc_path)
        .status();

    match status {
        Ok(s) if s.success() && res_path.is_file() => {
            println!("cargo:rustc-link-arg-bins={}", res_path.display());
        }
        Ok(s) => {
            println!("cargo:warning=win_pe_build: rc.exe exited with {s}");
        }
        Err(e) => {
            println!("cargo:warning=win_pe_build: failed spawning rc.exe: {e}");
        }
    }
}
