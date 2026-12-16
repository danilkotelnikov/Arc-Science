pub const PAPER: &str = "#faf9f6";
pub const DARK: &str = "#171614";
pub const ACCENT: &str = "#54453c";
pub const SAND: &str = "#a89272";

pub const PALETTE_HEXES: [&str; 4] = [PAPER, DARK, ACCENT, SAND];

pub fn parse_hex_rgb(hex: &str) -> Result<(u8, u8, u8), String> {
    let trimmed = hex.trim();
    let body = trimmed
        .strip_prefix('#')
        .ok_or_else(|| format!("hex color must start with '#': {}", hex))?;
    if body.len() != 6 || !body.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("expected 6-digit hex color: {}", hex));
    }
    let r = u8::from_str_radix(&body[0..2], 16).map_err(|e| e.to_string())?;
    let g = u8::from_str_radix(&body[2..4], 16).map_err(|e| e.to_string())?;
    let b = u8::from_str_radix(&body[4..6], 16).map_err(|e| e.to_string())?;
    Ok((r, g, b))
}

pub fn is_blue_or_violet(hex: &str) -> bool {
    let Ok((r, g, b)) = parse_hex_rgb(hex) else {
        return false;
    };
    let r_i = r as i16;
    let g_i = g as i16;
    let b_i = b as i16;
    (b_i > r_i + 20 && b_i > g_i + 20) || (b > 150 && r > 100 && g < 100)
}

pub fn hue_ok(hex: &str) -> bool {
    parse_hex_rgb(hex).is_ok() && !is_blue_or_violet(hex)
}

pub fn validate_palette() -> bool {
    PALETTE_HEXES.iter().all(|hex| hue_ok(hex))
}

pub fn palette_css() -> String {
    format!(
        ":root {{\n  --paper: {paper};\n  --dark: {dark};\n  --accent: {accent};\n  --sand: {sand};\n  --ink: {dark};\n  --surface: {paper};\n  --surface-elevated: #f1efe9;\n  --border: #d8d1c5;\n}}\n[data-theme=\"paper\"] {{\n  --bg: {paper};\n  --fg: {dark};\n  --panel: #f3f0ea;\n  --muted: {accent};\n  --trim: {sand};\n}}\n[data-theme=\"dark\"] {{\n  --bg: {dark};\n  --fg: {paper};\n  --panel: #26231f;\n  --muted: {sand};\n  --trim: {accent};\n}}\n",
        paper = PAPER,
        dark = DARK,
        accent = ACCENT,
        sand = SAND,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn palette_constants_are_warm_and_valid() {
        assert_eq!(PAPER, "#faf9f6");
        assert_eq!(DARK, "#171614");
        assert_eq!(ACCENT, "#54453c");
        assert_eq!(SAND, "#a89272");
        assert!(validate_palette());
        for hex in PALETTE_HEXES {
            assert!(hue_ok(hex));
            assert!(!is_blue_or_violet(hex));
        }
    }

    #[test]
    fn detects_blue_and_violet_colors() {
        assert!(is_blue_or_violet("#2d6cdf"));
        assert!(!hue_ok("#2d6cdf"));
        assert!(is_blue_or_violet("#0000ff"));
        assert!(is_blue_or_violet("#7b3ff2"));
    }

    #[test]
    fn palette_css_contains_variables() {
        let css = palette_css();
        assert!(css.contains("--paper: #faf9f6;"));
        assert!(css.contains("--dark: #171614;"));
        assert!(css.contains("--accent: #54453c;"));
        assert!(css.contains("--sand: #a89272;"));
    }
}