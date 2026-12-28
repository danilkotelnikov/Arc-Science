//! Native desktop adapter for Archer.
//! The policy checks live in `policy.rs`; this module provides small OS bindings.
#![allow(unsafe_code)]

use std::time::Duration;

pub const BMP_FILE_HEADER_BYTES: u32 = 14;
pub const BMP_INFO_HEADER_BYTES: u32 = 40;
pub const BMP_HEADER_TOTAL_BYTES: u32 = BMP_FILE_HEADER_BYTES + BMP_INFO_HEADER_BYTES; // 54 bytes
pub const MAX_CLIPBOARD_UTF16_UNITS: usize = 1_048_576;

/// Attach a spawned child process (such as headless Chromium) to a process-lifetime
/// Windows Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + `BREAKAWAY_OK`,
/// ensuring zero orphaned browser workers survive if `archer.exe` exits or crashes.
#[cfg(target_os = "windows")]
pub fn attach_child_to_kill_on_close_job(child: &std::process::Child) {
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    static JOB_HANDLE: OnceLock<usize> = OnceLock::new();
    let job_addr = *JOB_HANDLE.get_or_init(|| unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return 0;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            let _ = windows_sys::Win32::Foundation::CloseHandle(job);
            return 0;
        }
        job as usize
    });
    if job_addr != 0 {
        unsafe {
            let _ = AssignProcessToJobObject(
                job_addr as HANDLE,
                child.as_raw_handle() as HANDLE,
            );
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScreenSize {
    pub width: u32,
    pub height: u32,
}

/// Decode a UTF-16 code-unit slice preserving valid astral surrogate pairs
/// (`0xD800..=0xDBFF` followed by `0xDC00..=0xDFFF`) and replacing lone surrogates with U+FFFD.
pub fn decode_utf16_surrogates(units: &[u16]) -> String {
    char::decode_utf16(units.iter().copied())
        .map(|r| r.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect()
}

pub use arc_validators::security::decode_escaped_utf16_surrogates;

/// Build `(wScan, is_keyup)` events for Win32 `SendInput(KEYEVENTF_UNICODE)`.
/// Astral code points (UTF-16 surrogate pairs) emit `[ (hi, down), (lo, down), (hi, up), (lo, up) ]`
/// atomically per character so Windows `WM_CHAR` never drops or splits a surrogate pair.
pub fn build_utf16_key_events(text: &str) -> Vec<(u16, bool)> {
    let mut events = Vec::with_capacity(text.len() * 2);
    let mut buf = [0u16; 2];
    for ch in text.chars() {
        let units = ch.encode_utf16(&mut buf);
        if units.len() == 2 {
            events.push((units[0], false));
            events.push((units[1], false));
            events.push((units[0], true));
            events.push((units[1], true));
        } else if units.len() == 1 {
            events.push((units[0], false));
            events.push((units[0], true));
        }
    }
    events
}

/// Bound a NUL-terminated UTF-16 buffer strictly by `global_byte_size / 2` and `max_units`.
pub fn bounded_utf16_len(global_byte_size: usize, max_units: usize) -> usize {
    (global_byte_size / std::mem::size_of::<u16>()).min(max_units)
}

/// Encode raw 32-bit BGRA pixels as a valid top-down BMP with a 14-byte `BITMAPFILEHEADER`
/// and a 40-byte `BITMAPINFOHEADER` (54-byte total header) using checked arithmetic throughout.
pub fn encode_bgra_top_down_bmp(width: u32, height: u32, pixels: &[u8]) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 || width > 16_384 || height > 16_384 {
        return Err("invalid primary screen size".to_string());
    }
    let width_i32 = i32::try_from(width).map_err(|_| "BMP width overflows i32".to_string())?;
    let height_i32 = i32::try_from(height).map_err(|_| "BMP height overflows i32".to_string())?;
    let top_down_height = height_i32
        .checked_neg()
        .ok_or_else(|| "BMP top-down height negation overflow".to_string())?;

    let row_bytes = width
        .checked_mul(4)
        .ok_or_else(|| "BMP row byte size overflow".to_string())?;
    let image_bytes = row_bytes
        .checked_mul(height)
        .ok_or_else(|| "BMP image byte size overflow".to_string())?;
    let expected_len = usize::try_from(image_bytes)
        .map_err(|_| "BMP image byte size exceeds usize".to_string())?;
    if pixels.len() != expected_len {
        return Err(format!(
            "BMP pixel buffer size mismatch: got {}, expected {}",
            pixels.len(),
            expected_len
        ));
    }

    let file_size = BMP_HEADER_TOTAL_BYTES
        .checked_add(image_bytes)
        .ok_or_else(|| "BMP total file size overflow".to_string())?;
    let total_alloc = usize::try_from(file_size)
        .map_err(|_| "BMP total file size exceeds usize".to_string())?;

    let mut out = Vec::with_capacity(total_alloc);
    // 14-byte BITMAPFILEHEADER
    out.extend_from_slice(b"BM"); // [0..2] bfType
    out.extend_from_slice(&file_size.to_le_bytes()); // [2..6] bfSize
    out.extend_from_slice(&0u32.to_le_bytes()); // [6..10] bfReserved1 + bfReserved2
    out.extend_from_slice(&BMP_HEADER_TOTAL_BYTES.to_le_bytes()); // [10..14] bfOffBits = 54

    // 40-byte BITMAPINFOHEADER
    out.extend_from_slice(&BMP_INFO_HEADER_BYTES.to_le_bytes()); // [14..18] biSize = 40
    out.extend_from_slice(&width_i32.to_le_bytes()); // [18..22] biWidth
    out.extend_from_slice(&top_down_height.to_le_bytes()); // [22..26] biHeight (negative = top-down)
    out.extend_from_slice(&1u16.to_le_bytes()); // [26..28] biPlanes = 1
    out.extend_from_slice(&32u16.to_le_bytes()); // [28..30] biBitCount = 32
    out.extend_from_slice(&0u32.to_le_bytes()); // [30..34] biCompression = BI_RGB (0)
    out.extend_from_slice(&image_bytes.to_le_bytes()); // [34..38] biSizeImage
    out.extend_from_slice(&0i32.to_le_bytes()); // [38..42] biXPelsPerMeter
    out.extend_from_slice(&0i32.to_le_bytes()); // [42..46] biYPelsPerMeter
    out.extend_from_slice(&0u32.to_le_bytes()); // [46..50] biClrUsed
    out.extend_from_slice(&0u32.to_le_bytes()); // [50..54] biClrImportant

    debug_assert_eq!(out.len(), BMP_HEADER_TOTAL_BYTES as usize);
    out.extend_from_slice(pixels);
    Ok(out)
}

pub fn screen_size() -> Result<ScreenSize, String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN,
        };
        let w = unsafe { GetSystemMetrics(SM_CXSCREEN) };
        let h = unsafe { GetSystemMetrics(SM_CYSCREEN) };
        if w <= 0 || h <= 0 {
            return Err("could not read the primary screen size".to_string());
        }
        Ok(ScreenSize {
            width: w as u32,
            height: h as u32,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("desktop adapter is implemented for Windows in this build".to_string())
    }
}

pub fn foreground_window_title() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW,
        };
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.is_null() {
                return None;
            }
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 {
                return None;
            }
            let cap = (len as usize).min(4096);
            let mut buf = vec![0u16; cap + 1];
            let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            if copied <= 0 {
                return None;
            }
            buf.truncate((copied as usize).min(buf.len()));
            Some(decode_utf16_surrogates(&buf))
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

/// Apply Windows capture exclusion to an Arc Harness window handle.
pub fn set_content_protection(hwnd: isize) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE,
        };
        if hwnd == 0 {
            return Err("window handle is required".to_string());
        }
        let ok = unsafe { SetWindowDisplayAffinity(hwnd as _, WDA_EXCLUDEFROMCAPTURE) };
        if ok == 0 {
            Err("SetWindowDisplayAffinity failed".to_string())
        } else {
            Ok(())
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = hwnd;
        Err("content protection binding is Windows-only here".to_string())
    }
}

pub fn move_pointer(x: i32, y: i32) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos;
        if x < -32_000 || y < -32_000 || x > 32_000 || y > 32_000 {
            return Err("pointer coordinate out of range".to_string());
        }
        let ok = unsafe { SetCursorPos(x, y) };
        if ok == 0 {
            Err("SetCursorPos failed".to_string())
        } else {
            Ok(())
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (x, y);
        Err("pointer binding is Windows-only here".to_string())
    }
}

pub fn click(x: i32, y: i32, button: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            mouse_event, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
            MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
        };
        let (down, up) = match button.to_ascii_lowercase().as_str() {
            "left" | "l" => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
            "right" | "r" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            "middle" | "m" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
            _ => return Err("button must be left, right, or middle".to_string()),
        };
        move_pointer(x, y)?;
        unsafe {
            mouse_event(down, 0, 0, 0, 0);
            std::thread::sleep(Duration::from_millis(15));
            mouse_event(up, 0, 0, 0, 0);
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (x, y, button);
        Err("click binding is Windows-only here".to_string())
    }
}

#[cfg(target_os = "windows")]
struct ClipboardGuard;

#[cfg(target_os = "windows")]
impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::System::DataExchange::CloseClipboard();
        }
    }
}

#[cfg(target_os = "windows")]
struct GlobalLockGuard(*mut core::ffi::c_void);

#[cfg(target_os = "windows")]
impl Drop for GlobalLockGuard {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::System::Memory::GlobalUnlock(self.0);
        }
    }
}

/// Read Unicode text from the Windows clipboard bounded strictly by `GlobalSize(handle) / 2`
/// inside RAII `GlobalUnlock` and `CloseClipboard` drop guards.
pub fn clipboard_get_text() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::System::DataExchange::{
            GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
        };
        use windows_sys::Win32::System::Memory::{GlobalLock, GlobalSize};
        use windows_sys::Win32::System::Ole::CF_UNICODETEXT;
        unsafe {
            if OpenClipboard(std::ptr::null_mut()) == 0 {
                return Err("OpenClipboard failed".to_string());
            }
            let _clip_guard = ClipboardGuard;
            if IsClipboardFormatAvailable(CF_UNICODETEXT as u32) == 0 {
                return Ok(String::new());
            }
            let handle = GetClipboardData(CF_UNICODETEXT as u32);
            if handle.is_null() {
                return Ok(String::new());
            }
            let byte_size = GlobalSize(handle);
            let max_units = bounded_utf16_len(byte_size, MAX_CLIPBOARD_UTF16_UNITS);
            if max_units == 0 {
                return Ok(String::new());
            }
            let ptr = GlobalLock(handle) as *const u16;
            if ptr.is_null() {
                return Err("GlobalLock failed".to_string());
            }
            let _unlock_guard = GlobalLockGuard(handle);
            let slice = std::slice::from_raw_parts(ptr, max_units);
            let nul_pos = slice.iter().position(|&u| u == 0).unwrap_or(slice.len());
            Ok(decode_utf16_surrogates(&slice[..nul_pos]))
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("clipboard adapter is Windows-only in this build".to_string())
    }
}

/// Write Unicode text to the Windows clipboard with RAII `GlobalUnlock` and `CloseClipboard` guards.
pub fn clipboard_set_text(text: &str) -> Result<(), String> {
    let normalized = decode_escaped_utf16_surrogates(text);
    if normalized.len() > 1_048_576 {
        return Err("clipboard text is too large".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::GlobalFree;
        use windows_sys::Win32::System::DataExchange::{
            EmptyClipboard, OpenClipboard, SetClipboardData,
        };
        use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock};
        use windows_sys::Win32::System::Ole::CF_UNICODETEXT;
        let wide: Vec<u16> = normalized
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let bytes = wide
            .len()
            .checked_mul(std::mem::size_of::<u16>())
            .ok_or_else(|| "clipboard UTF-16 byte size overflow".to_string())?;
        unsafe {
            if OpenClipboard(std::ptr::null_mut()) == 0 {
                return Err("OpenClipboard failed".to_string());
            }
            let _clip_guard = ClipboardGuard;
            if EmptyClipboard() == 0 {
                return Err("EmptyClipboard failed".to_string());
            }
            let mem = GlobalAlloc(2, bytes);
            if mem.is_null() {
                return Err("GlobalAlloc failed".to_string());
            }
            {
                let ptr = GlobalLock(mem) as *mut u16;
                if ptr.is_null() {
                    GlobalFree(mem);
                    return Err("GlobalLock failed".to_string());
                }
                let _unlock_guard = GlobalLockGuard(mem);
                std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
            }
            if SetClipboardData(CF_UNICODETEXT as u32, mem).is_null() {
                GlobalFree(mem);
                return Err("SetClipboardData failed".to_string());
            }
            Ok(())
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = normalized;
        Err("clipboard adapter is Windows-only in this build".to_string())
    }
}

/// Type Unicode text (including astral UTF-16 surrogate pairs) through the system keyboard queue.
pub fn type_text(text: &str) -> Result<(), String> {
    let normalized = decode_escaped_utf16_surrogates(text);
    if normalized.is_empty() {
        return Ok(());
    }
    if normalized.len() > 8192 {
        return Err("text is too long to type".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
            KEYEVENTF_UNICODE,
        };
        let chars: Vec<char> = normalized.chars().collect();
        for char_batch in chars.chunks(128) {
            let chunk_str: String = char_batch.iter().collect();
            let events = build_utf16_key_events(&chunk_str);
            if events.is_empty() {
                continue;
            }
            let inputs: Vec<INPUT> = events
                .into_iter()
                .map(|(unit, is_up)| INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: 0,
                            wScan: unit,
                            dwFlags: if is_up {
                                KEYEVENTF_UNICODE | KEYEVENTF_KEYUP
                            } else {
                                KEYEVENTF_UNICODE
                            },
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                })
                .collect();
            let expected = u32::try_from(inputs.len()).map_err(|_| "input batch overflow".to_string())?;
            let sent = unsafe {
                SendInput(
                    expected,
                    inputs.as_ptr(),
                    std::mem::size_of::<INPUT>() as i32,
                )
            };
            if sent != expected {
                return Err("SendInput failed".to_string());
            }
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = normalized;
        Err("text input binding is Windows-only here".to_string())
    }
}

/// Capture the primary screen as a top-down 32-bit BMP (valid 14+40=54-byte BMP header).
pub fn capture_screen_bmp() -> Result<Vec<u8>, String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Graphics::Gdi::{
            BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
            GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
            DIB_RGB_COLORS, SRCCOPY,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN,
        };
        let width_i32 = unsafe { GetSystemMetrics(SM_CXSCREEN) };
        let height_i32 = unsafe { GetSystemMetrics(SM_CYSCREEN) };
        if width_i32 <= 0 || height_i32 <= 0 || width_i32 > 16_384 || height_i32 > 16_384 {
            return Err("invalid primary screen size".to_string());
        }
        let width = width_i32 as u32;
        let height = height_i32 as u32;
        let pixel_bytes = width
            .checked_mul(4)
            .and_then(|row| row.checked_mul(height))
            .ok_or_else(|| "BMP image byte size overflow".to_string())?;
        let pixel_len = usize::try_from(pixel_bytes)
            .map_err(|_| "BMP image byte size exceeds usize".to_string())?;

        unsafe {
            let screen_dc = GetDC(std::ptr::null_mut());
            if screen_dc.is_null() {
                return Err("GetDC failed".to_string());
            }
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.is_null() {
                ReleaseDC(std::ptr::null_mut(), screen_dc);
                return Err("CreateCompatibleDC failed".to_string());
            }
            let bitmap = CreateCompatibleBitmap(screen_dc, width_i32, height_i32);
            if bitmap.is_null() {
                DeleteDC(mem_dc);
                ReleaseDC(std::ptr::null_mut(), screen_dc);
                return Err("CreateCompatibleBitmap failed".to_string());
            }
            let old = SelectObject(mem_dc, bitmap);
            let blt_ok = BitBlt(
                mem_dc, 0, 0, width_i32, height_i32, screen_dc, 0, 0, SRCCOPY,
            );
            let mut pixels = vec![0u8; pixel_len];
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader = BITMAPINFOHEADER {
                biSize: BMP_INFO_HEADER_BYTES,
                biWidth: width_i32,
                biHeight: -height_i32,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                biSizeImage: pixel_bytes,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            };
            let got_lines = if blt_ok != 0 {
                GetDIBits(
                    mem_dc,
                    bitmap,
                    0,
                    height,
                    pixels.as_mut_ptr() as *mut _,
                    &mut info,
                    DIB_RGB_COLORS,
                )
            } else {
                0
            };
            SelectObject(mem_dc, old);
            DeleteObject(bitmap);
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            if blt_ok == 0 || got_lines == 0 {
                return Err("screen capture failed".to_string());
            }
            encode_bgra_top_down_bmp(width, height, &pixels)
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("screen capture is Windows-only in this build".to_string())
    }
}

// ---------------------------------------------------------------------------
// Skydive-grade background Win32 window tree inspection, PrintWindow capture,
// fast 64-bit FNV-1a perceptual hashing, and non-intrusive posted message input.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowNode {
    pub hwnd: isize,
    pub parent_hwnd: isize,
    pub pid: u32,
    pub title: String,
    pub class_name: String,
    pub role: &'static str,
    pub ctrl_id: i32,
    pub enabled: bool,
    pub visible: bool,
    pub minimized: bool,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub depth: u32,
    pub process_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackgroundInputOutcome {
    pub effect: &'static str,
    pub route: &'static str,
    pub target_hwnd: isize,
    pub focus_taken: bool,
    pub cursor_restored: bool,
    pub note: String,
}

/// Map Win32, DirectUI, XAML, and Chromium window class names to English ARIA role nouns
/// (consistent across system display locales, matching MCP-ARIA arXiv:2608.24898).
pub fn map_win32_class_to_role(class_name: &str, is_top_level: bool) -> &'static str {
    let lower = class_name.trim().to_ascii_lowercase();
    if is_top_level {
        if lower == "#32770" || lower.contains("dialog") {
            return "dialog";
        }
        return "window";
    }
    if lower == "button" || lower.contains("button") || lower.contains("checkbox") || lower.contains("radiobutton") {
        "button"
    } else if lower == "edit" || lower.starts_with("richedit") || lower.contains("textbox") || lower.contains("scintilla") {
        "edit"
    } else if lower == "static" || lower.contains("textblock") || lower.contains("label") {
        "text"
    } else if lower == "combobox" || lower == "comboboxex32" || lower.contains("combo") {
        "combobox"
    } else if lower == "listbox" || lower == "syslistview32" || lower.contains("listview") {
        "list"
    } else if lower == "systreeview32" || lower.contains("treeview") {
        "tree"
    } else if lower == "systabcontrol32" || lower.contains("tab") {
        "tab"
    } else if lower == "toolbarwindow32" || lower.contains("toolbar") {
        "toolbar"
    } else if lower == "msctls_statusbar32" || lower.contains("statusbar") {
        "status"
    } else if lower == "scrollbar" {
        "scrollbar"
    } else if lower == "msctls_trackbar32" || lower.contains("slider") {
        "slider"
    } else if lower == "msctls_progress32" || lower.contains("progress") {
        "progressbar"
    } else if lower == "#32770" {
        "dialog"
    } else if lower.starts_with("chrome_renderwidgethosthwnd") || lower.starts_with("chrome_widgetwin") {
        "document"
    } else {
        "group"
    }
}

/// Fast 64-bit FNV-1a hash over a downscaled sample grid of a pixel or byte buffer
/// so local waits detect visual changes in microseconds without model round-trips.
pub fn fast_frame_hash(width: u32, height: u32, bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in width.to_le_bytes().iter().chain(height.to_le_bytes().iter()) {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    if bytes.is_empty() {
        return hash;
    }
    let step = (bytes.len() / 4096).max(1);
    let mut idx = 0usize;
    while idx < bytes.len() {
        hash ^= bytes[idx] as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
        idx += step;
    }
    hash
}

pub fn virtual_key_for_name(name: &str) -> Option<u16> {
    let norm = name.trim().to_ascii_lowercase();
    match norm.as_str() {
        "return" | "enter" => Some(0x0D),
        "tab" => Some(0x09),
        "escape" | "esc" => Some(0x1B),
        "backspace" | "bs" => Some(0x08),
        "delete" | "del" => Some(0x2E),
        "space" => Some(0x20),
        "up" | "arrowup" => Some(0x26),
        "down" | "arrowdown" => Some(0x28),
        "left" | "arrowleft" => Some(0x25),
        "right" | "arrowright" => Some(0x27),
        "home" => Some(0x24),
        "end" => Some(0x23),
        "pageup" | "page_up" | "prior" => Some(0x21),
        "pagedown" | "page_down" | "next" => Some(0x22),
        "f1" => Some(0x70),
        "f2" => Some(0x71),
        "f3" => Some(0x72),
        "f4" => Some(0x73),
        "f5" => Some(0x74),
        "f6" => Some(0x75),
        "f7" => Some(0x76),
        "f8" => Some(0x77),
        "f9" => Some(0x78),
        "f10" => Some(0x79),
        "f11" => Some(0x7A),
        "f12" => Some(0x7B),
        s if s.len() == 1 => {
            let b = s.as_bytes()[0];
            if b.is_ascii_alphabetic() {
                Some(b.to_ascii_uppercase() as u16)
            } else if b.is_ascii_digit() {
                Some(b as u16)
            } else {
                None
            }
        }
        _ => None,
    }
}

pub fn cursor_position() -> Result<(i32, i32), String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::POINT;
        use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
        let mut pt = POINT { x: 0, y: 0 };
        let ok = unsafe { GetCursorPos(&mut pt) };
        if ok == 0 {
            Err("GetCursorPos failed".to_string())
        } else {
            Ok((pt.x, pt.y))
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("cursor_position is Windows-only in this build".to_string())
    }
}

pub fn foreground_window_handle() -> Option<isize> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_null() {
            None
        } else {
            Some(hwnd as isize)
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

#[cfg(target_os = "windows")]
fn read_hwnd_class(hwnd: windows_sys::Win32::Foundation::HWND) -> String {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetClassNameW;
    let mut buf = [0u16; 256];
    let n = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
    if n <= 0 {
        String::new()
    } else {
        decode_utf16_surrogates(&buf[..(n as usize).min(buf.len())])
    }
}

#[cfg(target_os = "windows")]
fn read_hwnd_text_safe(hwnd: windows_sys::Win32::Foundation::HWND, use_wm_gettext: bool) -> String {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowTextLengthW, GetWindowTextW, SendMessageTimeoutW, SMTO_ABORTIFHUNG, WM_GETTEXT,
    };
    unsafe {
        if use_wm_gettext {
            let mut buf = [0u16; 512];
            let mut copied: usize = 0;
            let ok = SendMessageTimeoutW(
                hwnd,
                WM_GETTEXT,
                buf.len(),
                buf.as_mut_ptr() as isize,
                SMTO_ABORTIFHUNG,
                80,
                &mut copied,
            );
            if ok != 0 && copied > 0 {
                let end = copied.min(buf.len());
                let nul = buf[..end].iter().position(|&c| c == 0).unwrap_or(end);
                return decode_utf16_surrogates(&buf[..nul]);
            }
        }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let cap = (len as usize).min(1024);
        let mut buf = vec![0u16; cap + 1];
        let n = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if n <= 0 {
            String::new()
        } else {
            decode_utf16_surrogates(&buf[..(n as usize).min(buf.len())])
        }
    }
}

#[cfg(target_os = "windows")]
fn process_image_basename(pid: u32) -> String {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    if pid == 0 {
        return String::new();
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return String::new();
        }
        let mut buf = [0u16; 520];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size);
        CloseHandle(handle);
        if ok == 0 || size == 0 {
            return String::new();
        }
        let full = decode_utf16_surrogates(&buf[..(size as usize).min(buf.len())]);
        full.rsplit(['\\', '/']).next().unwrap_or(&full).to_string()
    }
}

#[cfg(target_os = "windows")]
fn build_window_node(
    hwnd: windows_sys::Win32::Foundation::HWND,
    parent_hwnd: isize,
    depth: u32,
    is_top_level: bool,
    inherited_proc: Option<&str>,
) -> Option<WindowNode> {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetDlgCtrlID, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    };
    unsafe {
        let visible = IsWindowVisible(hwnd) != 0;
        let minimized = is_top_level && IsIconic(hwnd) != 0;
        let class_name_early = read_hwnd_class(hwnd);
        let edit_surface = !is_top_level && map_win32_class_to_role(&class_name_early, false) == "edit";
        if !visible && !minimized && !edit_surface {
            return None;
        }
        let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        if GetWindowRect(hwnd, &mut rect) == 0 {
            return None;
        }
        let width = rect.right.saturating_sub(rect.left);
        let height = rect.bottom.saturating_sub(rect.top);
        if !minimized && (width <= 0 || height <= 0) {
            return None;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let class_name = class_name_early;
        let role = map_win32_class_to_role(&class_name, is_top_level);
        let use_wm = !is_top_level && matches!(role, "edit" | "text" | "button" | "combobox" | "status");
        let title = read_hwnd_text_safe(hwnd, use_wm);
        let ctrl_id = if is_top_level { 0 } else { GetDlgCtrlID(hwnd) };
        let enabled = IsWindowEnabled(hwnd) != 0;
        let process_name = match inherited_proc {
            Some(p) if !p.is_empty() => p.to_string(),
            _ => process_image_basename(pid),
        };
        Some(WindowNode {
            hwnd: hwnd as isize,
            parent_hwnd,
            pid,
            title,
            class_name,
            role,
            ctrl_id,
            enabled,
            visible,
            minimized,
            x: rect.left,
            y: rect.top,
            width,
            height,
            depth,
            process_name,
        })
    }
}

/// Launch a desktop executable without a shell. Used by Archer MCP `archer_run`.
pub fn launch_app(app: &str, args: &[String], cwd: Option<&str>) -> Result<serde_json::Value, String> {
    let app = app.trim();
    if app.is_empty() {
        return Err("archer_run requires a non-empty app".to_string());
    }
    if app.bytes().any(|b| matches!(b, b'|' | b'&' | b';' | b'<' | b'>' | b'\n' | b'\r')) {
        return Err("archer_run app must be an executable name or path, not a shell command".to_string());
    }
    let mut cmd = std::process::Command::new(app);
    cmd.args(args);
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.current_dir(dir);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let child = cmd
        .spawn()
        .map_err(|e| format!("failed to launch {app}: {e}"))?;
    let spawned_pid = child.id();
    let stem = std::path::Path::new(app)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(app)
        .to_ascii_lowercase();
    let deadline = std::time::Instant::now() + Duration::from_millis(2500);
    while std::time::Instant::now() < deadline {
        if let Ok(windows) = list_top_level_windows() {
            if let Some(found) = windows.into_iter().find(|w| {
                let proc = w.process_name.to_ascii_lowercase();
                let title = w.title.to_ascii_lowercase();
                (w.pid == spawned_pid || proc.trim_end_matches(".exe") == stem)
                    && w.width > 8
                    && w.height > 8
                    && title != "popuphost"
                    && !w.class_name.contains("PopupWindowSiteBridge")
            }) {
                return Ok(serde_json::json!({
                    "ok": true,
                    "app": app,
                    "pid": found.pid,
                    "hwnd": found.hwnd,
                    "title": found.title,
                }));
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(serde_json::json!({
        "ok": true,
        "app": app,
        "pid": spawned_pid,
    }))
}

/// Enumerate visible top-level windows across the interactive desktop session (bounded to 256).
pub fn list_top_level_windows() -> Result<Vec<WindowNode>, String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::core::BOOL;
        use windows_sys::Win32::Foundation::{HWND, LPARAM};
        use windows_sys::Win32::UI::WindowsAndMessaging::EnumWindows;
        unsafe extern "system" fn enum_top_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let list = &mut *(lparam as *mut Vec<WindowNode>);
            if list.len() >= 256 {
                return 0;
            }
            if let Some(node) = build_window_node(hwnd, 0, 0, true, None) {
                if !node.title.trim().is_empty() || !node.process_name.is_empty() {
                    if !list.iter().any(|w| w.hwnd == node.hwnd) {
                        list.push(node);
                    }
                }
            }
            1
        }
        let mut out: Vec<WindowNode> = Vec::with_capacity(32);
        unsafe {
            let _ = EnumWindows(Some(enum_top_cb), (&mut out as *mut Vec<WindowNode>) as isize);
        }
        Ok(out)
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("list_top_level_windows is Windows-only in this build".to_string())
    }
}

/// Inspect a specific top-level window and its visible child controls without taking focus.
pub fn inspect_window_tree(target_hwnd: isize, max_elements: usize) -> Result<Vec<WindowNode>, String> {
    if target_hwnd == 0 {
        return Err("target window handle is required".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::core::BOOL;
        use windows_sys::Win32::Foundation::{HWND, LPARAM};
        use windows_sys::Win32::UI::WindowsAndMessaging::{EnumChildWindows, GetParent, IsWindow};
        let root_hwnd = target_hwnd as HWND;
        unsafe {
            if IsWindow(root_hwnd) == 0 {
                return Err(format!("window handle {target_hwnd} is no longer valid"));
            }
        }
        let cap = max_elements.clamp(1, 1024);
        let root = build_window_node(root_hwnd, 0, 0, true, None)
            .ok_or_else(|| format!("window {target_hwnd} is hidden or zero-sized"))?;
        let proc_name = root.process_name.clone();
        struct ChildCtx {
            root_hwnd: HWND,
            cap: usize,
            proc_name: String,
            nodes: Vec<WindowNode>,
        }
        unsafe extern "system" fn enum_child_cb(child: HWND, lparam: LPARAM) -> BOOL {
            let ctx = &mut *(lparam as *mut ChildCtx);
            if ctx.nodes.len() >= ctx.cap {
                return 0;
            }
            let mut depth = 1u32;
            let mut cur = GetParent(child);
            let direct_parent = cur as isize;
            while !cur.is_null() && cur != ctx.root_hwnd && depth < 40 {
                depth += 1;
                cur = GetParent(cur);
            }
            if let Some(node) = build_window_node(child, direct_parent, depth, false, Some(&ctx.proc_name)) {
                ctx.nodes.push(node);
            }
            1
        }
        let mut ctx = ChildCtx {
            root_hwnd,
            cap,
            proc_name,
            nodes: Vec::with_capacity(64),
        };
        ctx.nodes.push(root);
        unsafe {
            let _ = EnumChildWindows(
                root_hwnd,
                Some(enum_child_cb),
                (&mut ctx as *mut ChildCtx) as isize,
            );
        }
        Ok(ctx.nodes)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = max_elements;
        Err("inspect_window_tree is Windows-only in this build".to_string())
    }
}

/// Capture a single target window in the background via `PrintWindow(PW_RENDERFULLCONTENT)`
/// without moving windows or capturing unrelated applications on the desktop.
pub fn capture_window_bmp(target_hwnd: isize) -> Result<(u32, u32, Vec<u8>), String> {
    if target_hwnd == 0 {
        return Err("target window handle is required".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::{HWND, RECT};
        use windows_sys::Win32::Graphics::Gdi::{
            BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits,
            GetWindowDC, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
            DIB_RGB_COLORS, SRCCOPY,
        };
        use windows_sys::Win32::Storage::Xps::PrintWindow;
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsWindow};
        let hwnd = target_hwnd as HWND;
        unsafe {
            if IsWindow(hwnd) == 0 {
                return Err("target window handle is invalid".to_string());
            }
            let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            if GetWindowRect(hwnd, &mut rect) == 0 {
                return Err("GetWindowRect failed".to_string());
            }
            let w_i32 = rect.right.saturating_sub(rect.left);
            let h_i32 = rect.bottom.saturating_sub(rect.top);
            if w_i32 <= 0 || h_i32 <= 0 || w_i32 > 16_384 || h_i32 > 16_384 {
                return Err("window has invalid or minimized dimensions".to_string());
            }
            let width = w_i32 as u32;
            let height = h_i32 as u32;
            let pixel_bytes = width
                .checked_mul(4)
                .and_then(|r| r.checked_mul(height))
                .ok_or_else(|| "window BMP byte size overflow".to_string())?;
            let win_dc = GetWindowDC(hwnd);
            if win_dc.is_null() {
                return Err("GetWindowDC failed".to_string());
            }
            let mem_dc = CreateCompatibleDC(win_dc);
            if mem_dc.is_null() {
                ReleaseDC(hwnd, win_dc);
                return Err("CreateCompatibleDC failed".to_string());
            }
            let bitmap = CreateCompatibleBitmap(win_dc, w_i32, h_i32);
            if bitmap.is_null() {
                DeleteDC(mem_dc);
                ReleaseDC(hwnd, win_dc);
                return Err("CreateCompatibleBitmap failed".to_string());
            }
            let old = SelectObject(mem_dc, bitmap);
            // PW_RENDERFULLCONTENT = 0x00000002
            let mut rendered = PrintWindow(hwnd, mem_dc, 2);
            if rendered == 0 {
                rendered = BitBlt(mem_dc, 0, 0, w_i32, h_i32, win_dc, 0, 0, SRCCOPY);
            }
            let mut pixels = vec![0u8; pixel_bytes as usize];
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader = BITMAPINFOHEADER {
                biSize: BMP_INFO_HEADER_BYTES,
                biWidth: w_i32,
                biHeight: -h_i32,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                biSizeImage: pixel_bytes,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            };
            let got = if rendered != 0 {
                GetDIBits(
                    mem_dc,
                    bitmap,
                    0,
                    height,
                    pixels.as_mut_ptr() as *mut _,
                    &mut info,
                    DIB_RGB_COLORS,
                )
            } else {
                0
            };
            SelectObject(mem_dc, old);
            DeleteObject(bitmap);
            DeleteDC(mem_dc);
            ReleaseDC(hwnd, win_dc);
            if rendered == 0 || got == 0 {
                return Err("window background capture failed".to_string());
            }
            let bmp = encode_bgra_top_down_bmp(width, height, &pixels)?;
            Ok((width, height, bmp))
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("capture_window_bmp is Windows-only in this build".to_string())
    }
}

/// Dispatch a non-intrusive background click to a window or control without moving the user's cursor.
pub fn background_click_window(
    target_hwnd: isize,
    screen_x: i32,
    screen_y: i32,
    button: &str,
) -> Result<BackgroundInputOutcome, String> {
    if target_hwnd == 0 {
        return Err("target window handle is required".to_string());
    }
    let btn = button.trim().to_ascii_lowercase();
    if !matches!(btn.as_str(), "left" | "l" | "right" | "r" | "middle" | "m") {
        return Err("button must be left, right, or middle".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::{HWND, POINT};
        use windows_sys::Win32::Graphics::Gdi::ScreenToClient;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            ChildWindowFromPointEx, IsWindow, PostMessageW, BM_CLICK, CWP_SKIPDISABLED,
            CWP_SKIPINVISIBLE, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MBUTTONUP,
            WM_RBUTTONDOWN, WM_RBUTTONUP,
        };
        let root = target_hwnd as HWND;
        unsafe {
            if IsWindow(root) == 0 {
                return Err("target window handle is no longer valid".to_string());
            }
            let mut client_pt = POINT { x: screen_x, y: screen_y };
            let _ = ScreenToClient(root, &mut client_pt);
            let child = ChildWindowFromPointEx(
                root,
                client_pt,
                CWP_SKIPINVISIBLE | CWP_SKIPDISABLED,
            );
            let hit = if child.is_null() { root } else { child };
            let cls = read_hwnd_class(hit);
            let lower_cls = cls.to_ascii_lowercase();
            if lower_cls.starts_with("chrome_widgetwin") || lower_cls.starts_with("chrome_renderwidgethosthwnd") {
                return Ok(BackgroundInputOutcome {
                    effect: "needs_focus",
                    route: "chromium-surface",
                    target_hwnd: hit as isize,
                    focus_taken: false,
                    cursor_restored: true,
                    note: "Chromium/Electron surface requires Arc Donut CDP or allowBriefFocus".to_string(),
                });
            }
            if (btn == "left" || btn == "l") && lower_cls == "button" {
                let ok = PostMessageW(hit, BM_CLICK, 0, 0);
                if ok == 0 {
                    return Err("PostMessageW(BM_CLICK) failed".to_string());
                }
                return Ok(BackgroundInputOutcome {
                    effect: "posted",
                    route: "bm-click",
                    target_hwnd: hit as isize,
                    focus_taken: false,
                    cursor_restored: true,
                    note: String::new(),
                });
            }
            let mut hit_pt = POINT { x: screen_x, y: screen_y };
            let _ = ScreenToClient(hit, &mut hit_pt);
            let lx = (hit_pt.x as i16 as u16) as usize;
            let ly = (hit_pt.y as i16 as u16) as usize;
            let lparam = ((ly << 16) | lx) as isize;
            let (down_msg, up_msg, wparam) = match btn.as_str() {
                "right" | "r" => (WM_RBUTTONDOWN, WM_RBUTTONUP, 0x0002usize),
                "middle" | "m" => (WM_MBUTTONDOWN, WM_MBUTTONUP, 0x0010usize),
                _ => (WM_LBUTTONDOWN, WM_LBUTTONUP, 0x0001usize),
            };
            if PostMessageW(hit, down_msg, wparam, lparam) == 0 {
                return Err("PostMessageW(button down) failed".to_string());
            }
            if PostMessageW(hit, up_msg, 0, lparam) == 0 {
                return Err("PostMessageW(button up) failed".to_string());
            }
            Ok(BackgroundInputOutcome {
                effect: "posted",
                route: "posted-msg",
                target_hwnd: hit as isize,
                focus_taken: false,
                cursor_restored: true,
                note: String::new(),
            })
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (screen_x, screen_y);
        Err("background_click_window is Windows-only in this build".to_string())
    }
}

/// Post Unicode UTF-16 `WM_CHAR` messages directly to a target control HWND without moving keyboard focus.
#[cfg(target_os = "windows")]
fn find_text_input_hwnd(root: windows_sys::Win32::Foundation::HWND) -> windows_sys::Win32::Foundation::HWND {
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::EnumChildWindows;
    unsafe extern "system" fn find_edit_cb(child: HWND, lparam: LPARAM) -> i32 {
        let slot = &mut *(lparam as *mut HWND);
        let class_name = read_hwnd_class(child).to_ascii_lowercase();
        if class_name.starts_with("richedit") || class_name == "edit" {
            *slot = child;
        } else if slot.is_null() && map_win32_class_to_role(&class_name, false) == "edit" {
            *slot = child;
        }
        1
    }
    let mut found: HWND = std::ptr::null_mut();
    unsafe {
        let _ = EnumChildWindows(root, Some(find_edit_cb), (&mut found as *mut HWND) as isize);
    }
    if found.is_null() { root } else { found }
}

pub fn background_type_window(target_hwnd: isize, text: &str) -> Result<BackgroundInputOutcome, String> {
    if target_hwnd == 0 {
        return Err("target window handle is required".to_string());
    }
    let normalized = decode_escaped_utf16_surrogates(text);
    if normalized.len() > 8192 {
        return Err("text is too long for background_type_window".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{IsWindow, SendMessageW, WM_CHAR};
        let root = target_hwnd as HWND;
        unsafe {
            if IsWindow(root) == 0 {
                return Err("target window handle is no longer valid".to_string());
            }
            let cls = read_hwnd_class(root).to_ascii_lowercase();
            if cls.starts_with("chrome_widgetwin") || cls.starts_with("chrome_renderwidgethosthwnd") {
                return Ok(BackgroundInputOutcome {
                    effect: "needs_focus",
                    route: "chromium-surface",
                    target_hwnd,
                    focus_taken: false,
                    cursor_restored: true,
                    note: "Chromium/Electron text input requires Arc Donut CDP or allowBriefFocus".to_string(),
                });
            }
            let hwnd = find_text_input_hwnd(root);
            for unit in normalized.encode_utf16() {
                SendMessageW(hwnd, WM_CHAR, unit as usize, 1);
            }
            Ok(BackgroundInputOutcome {
                effect: "posted",
                route: "wm-char",
                target_hwnd: hwnd as isize,
                focus_taken: false,
                cursor_restored: true,
                note: String::new(),
            })
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = normalized;
        Err("background_type_window is Windows-only in this build".to_string())
    }
}

/// Post a virtual key press (`WM_KEYDOWN` + `WM_KEYUP`) directly to a target window/control in the background.
pub fn background_key_window(target_hwnd: isize, key_name: &str) -> Result<BackgroundInputOutcome, String> {
    if target_hwnd == 0 {
        return Err("target window handle is required".to_string());
    }
    let vk = virtual_key_for_name(key_name)
        .ok_or_else(|| format!("unsupported key name: {key_name}"))?;
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            IsWindow, SendMessageW, WM_KEYDOWN, WM_KEYUP,
        };
        let root = target_hwnd as HWND;
        unsafe {
            if IsWindow(root) == 0 {
                return Err("target window handle is no longer valid".to_string());
            }
            let cls = read_hwnd_class(root).to_ascii_lowercase();
            if cls.starts_with("chrome_widgetwin") || cls.starts_with("chrome_renderwidgethosthwnd") {
                return Ok(BackgroundInputOutcome {
                    effect: "needs_focus",
                    route: "chromium-surface",
                    target_hwnd,
                    focus_taken: false,
                    cursor_restored: true,
                    note: "Chromium/Electron key input requires Arc Donut CDP or allowBriefFocus".to_string(),
                });
            }
            let hwnd = find_text_input_hwnd(root);
            SendMessageW(hwnd, WM_KEYDOWN, vk as usize, 1);
            SendMessageW(hwnd, WM_KEYUP, vk as usize, (1usize << 31) as isize | 1);
            Ok(BackgroundInputOutcome {
                effect: "posted",
                route: "wm-key",
                target_hwnd,
                focus_taken: false,
                cursor_restored: true,
                note: String::new(),
            })
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = vk;
        Err("background_key_window is Windows-only in this build".to_string())
    }
}

/// Post a background scroll wheel delta (`WM_MOUSEWHEEL`) to a target window/control.
pub fn background_scroll_window(
    target_hwnd: isize,
    screen_x: i32,
    screen_y: i32,
    delta_lines: i32,
) -> Result<BackgroundInputOutcome, String> {
    if target_hwnd == 0 {
        return Err("target window handle is required".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{IsWindow, PostMessageW, WM_MOUSEWHEEL};
        let hwnd = target_hwnd as HWND;
        unsafe {
            if IsWindow(hwnd) == 0 {
                return Err("target window handle is no longer valid".to_string());
            }
            let cls = read_hwnd_class(hwnd).to_ascii_lowercase();
            if cls.starts_with("chrome_widgetwin") || cls.starts_with("chrome_renderwidgethosthwnd") {
                return Ok(BackgroundInputOutcome {
                    effect: "needs_focus",
                    route: "chromium-surface",
                    target_hwnd,
                    focus_taken: false,
                    cursor_restored: true,
                    note: "Chromium/Electron scroll input requires Arc Donut CDP or allowBriefFocus".to_string(),
                });
            }
            let wheel_delta = delta_lines.clamp(-50, 50).saturating_mul(120) as i16 as u16;
            let wparam = (wheel_delta as usize) << 16;
            let lx = (screen_x as i16 as u16) as usize;
            let ly = (screen_y as i16 as u16) as usize;
            let lparam = ((ly << 16) | lx) as isize;
            if PostMessageW(hwnd, WM_MOUSEWHEEL, wparam, lparam) == 0 {
                return Err("PostMessageW(WM_MOUSEWHEEL) failed".to_string());
            }
            Ok(BackgroundInputOutcome {
                effect: "posted",
                route: "wm-mousewheel",
                target_hwnd,
                focus_taken: false,
                cursor_restored: true,
                note: String::new(),
            })
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (screen_x, screen_y, delta_lines);
        Err("background_scroll_window is Windows-only in this build".to_string())
    }
}

/// Close an application window in the background via `WM_CLOSE`, refusing system shell hosts.
pub fn background_close_window(target_hwnd: isize, process_name: &str) -> Result<BackgroundInputOutcome, String> {
    if target_hwnd == 0 {
        return Err("target window handle is required".to_string());
    }
    let lower_proc = process_name.trim().to_ascii_lowercase();
    if matches!(
        lower_proc.as_str(),
        "explorer.exe"
            | "dwm.exe"
            | "shellexperiencehost.exe"
            | "searchhost.exe"
            | "startmenuexperiencehost.exe"
            | "arc harness.exe"
    ) {
        return Err(format!("refusing to close protected host process: {process_name}"));
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{IsWindow, PostMessageW, WM_CLOSE};
        let hwnd = target_hwnd as HWND;
        unsafe {
            if IsWindow(hwnd) == 0 {
                return Err("target window handle is no longer valid".to_string());
            }
            if PostMessageW(hwnd, WM_CLOSE, 0, 0) == 0 {
                return Err("PostMessageW(WM_CLOSE) failed".to_string());
            }
            Ok(BackgroundInputOutcome {
                effect: "posted",
                route: "wm-close",
                target_hwnd,
                focus_taken: false,
                cursor_restored: true,
                note: String::new(),
            })
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("background_close_window is Windows-only in this build".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screen_size_is_positive_when_available() {
        if let Ok(size) = screen_size() {
            assert!(size.width > 0 && size.height > 0);
            assert!(size.width < 100_000 && size.height < 100_000);
        }
    }

    #[test]
    fn rejects_invalid_button() {
        let err = click(0, 0, "warp").unwrap_err();
        assert!(err.contains("button") || err.contains("Windows-only"));
    }

    #[test]
    fn content_protection_rejects_zero_handle() {
        assert!(set_content_protection(0).is_err());
    }

    #[test]
    fn bmp_encoder_writes_exact_54_byte_header_with_40_byte_info_header_and_checked_bounds() {
        let pixels = vec![0xAAu8; 3 * 2 * 4]; // 3x2 BGRA = 24 bytes
        let bmp = encode_bgra_top_down_bmp(3, 2, &pixels).expect("valid 3x2 BMP");
        assert_eq!(bmp.len(), 54 + 24);
        assert_eq!(&bmp[0..2], b"BM");
        assert_eq!(u32::from_le_bytes(bmp[2..6].try_into().unwrap()), 78);
        assert_eq!(u32::from_le_bytes(bmp[6..10].try_into().unwrap()), 0);
        assert_eq!(u32::from_le_bytes(bmp[10..14].try_into().unwrap()), 54);
        assert_eq!(u32::from_le_bytes(bmp[14..18].try_into().unwrap()), 40);
        assert_eq!(i32::from_le_bytes(bmp[18..22].try_into().unwrap()), 3);
        assert_eq!(i32::from_le_bytes(bmp[22..26].try_into().unwrap()), -2);
        assert_eq!(u16::from_le_bytes(bmp[26..28].try_into().unwrap()), 1);
        assert_eq!(u16::from_le_bytes(bmp[28..30].try_into().unwrap()), 32);
        assert_eq!(u32::from_le_bytes(bmp[30..34].try_into().unwrap()), 0);
        assert_eq!(u32::from_le_bytes(bmp[34..38].try_into().unwrap()), 24);
        assert_eq!(&bmp[38..54], &[0u8; 16]);
        assert_eq!(&bmp[54..], pixels.as_slice());

        // Rejects zero, oversized, and mismatched pixel buffers via checked arithmetic
        assert!(encode_bgra_top_down_bmp(0, 2, &[]).is_err());
        assert!(encode_bgra_top_down_bmp(20_000, 2, &[]).is_err());
        assert!(encode_bgra_top_down_bmp(3, 2, &[0u8; 20]).is_err());
    }

    #[test]
    fn clipboard_bounds_and_astral_utf16_surrogate_pairs_roundtrip() {
        assert_eq!(bounded_utf16_len(0, MAX_CLIPBOARD_UTF16_UNITS), 0);
        assert_eq!(bounded_utf16_len(1, MAX_CLIPBOARD_UTF16_UNITS), 0);
        assert_eq!(bounded_utf16_len(10, MAX_CLIPBOARD_UTF16_UNITS), 5);
        assert_eq!(bounded_utf16_len(usize::MAX, 16), 16);

        // U+1F9EC (🧬) = UTF-16 surrogate pair 0xD83E, 0xDDEC
        let units = [b'A' as u16, 0xD83E, 0xDDEC, 0xD800, b'Z' as u16];
        assert_eq!(decode_utf16_surrogates(&units), "A🧬\u{FFFD}Z");
        assert_eq!(
            decode_escaped_utf16_surrogates("DNA \\uD83E\\uDDEC key \\uD83D\\uDD11"),
            "DNA 🧬 key 🔑"
        );

        let key_events = build_utf16_key_events("A🧬");
        assert_eq!(
            key_events,
            vec![
                (b'A' as u16, false),
                (b'A' as u16, true),
                (0xD83E, false),
                (0xDDEC, false),
                (0xD83E, true),
                (0xDDEC, true),
            ]
        );
    }
}
