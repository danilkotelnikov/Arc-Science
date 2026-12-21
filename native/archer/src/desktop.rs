//! Native desktop adapter for Archer.
//! The policy checks live in `policy.rs`; this module provides small OS bindings.
#![allow(unsafe_code)]

use std::time::Duration;

pub const BMP_FILE_HEADER_BYTES: u32 = 14;
pub const BMP_INFO_HEADER_BYTES: u32 = 40;
pub const BMP_HEADER_TOTAL_BYTES: u32 = BMP_FILE_HEADER_BYTES + BMP_INFO_HEADER_BYTES; // 54 bytes
pub const MAX_CLIPBOARD_UTF16_UNITS: usize = 1_048_576;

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
