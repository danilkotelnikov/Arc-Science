include!("../win_pe_build.rs");
fn main() {
    embed_windows_pe_metadata("Arc Harness Sandboxed Execution Runtime", "arc-runtime.exe");
}
