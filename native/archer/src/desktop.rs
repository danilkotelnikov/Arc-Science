//! Native desktop adapter for Archer.
//! The policy checks live in `policy.rs`; this module provides small OS bindings.
#![allow(unsafe_code)]

use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScreenSize {
    pub width: u32,
    pub height: u32,
}

pub fn screen_size() -> Result<ScreenSize, String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
        let w = unsafe { GetSystemMetrics(SM_CXSCREEN) };
        let h = unsafe { GetSystemMetrics(SM_CYSCREEN) };
        if w <= 0 || h <= 0 {
            return Err("could not read the primary screen size".to_string());
        }
        Ok(ScreenSize { width: w as u32, height: h as u32 })
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("desktop adapter is implemented for Windows in this build".to_string())
    }
}

pub fn foreground_window_title() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW};
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.is_null() {
                return None;
            }
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 || len > 1024 {
                return None;
            }
            let mut buf = vec![0u16; (len + 1) as usize];
            let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            if copied <= 0 {
                return None;
            }
            buf.truncate(copied as usize);
            Some(String::from_utf16_lossy(&buf))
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
        use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE};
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

/// Read Unicode text from the Windows clipboard (capped at 1 MiB of UTF-16).
pub fn clipboard_get_text() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard};
        use windows_sys::Win32::System::Memory::{GlobalLock, GlobalUnlock};
        use windows_sys::Win32::System::Ole::CF_UNICODETEXT;
        const MAX_UNITS: usize = 1_048_576;
        unsafe {
            if OpenClipboard(std::ptr::null_mut()) == 0 {
                return Err("OpenClipboard failed".to_string());
            }
            let result = (|| {
                if IsClipboardFormatAvailable(CF_UNICODETEXT as u32) == 0 {
                    return Ok(String::new());
                }
                let handle = GetClipboardData(CF_UNICODETEXT as u32);
                if handle.is_null() {
                    return Ok(String::new());
                }
                let ptr = GlobalLock(handle) as *const u16;
                if ptr.is_null() {
                    return Err("GlobalLock failed".to_string());
                }
                let mut len = 0usize;
                while len < MAX_UNITS {
                    if *ptr.add(len) == 0 {
                        break;
                    }
                    len += 1;
                }
                let slice = std::slice::from_raw_parts(ptr, len);
                let text = String::from_utf16_lossy(slice);
                GlobalUnlock(handle);
                Ok(text)
            })();
            CloseClipboard();
            result
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("clipboard adapter is Windows-only in this build".to_string())
    }
}

/// Write Unicode text to the Windows clipboard.
pub fn clipboard_set_text(text: &str) -> Result<(), String> {
    if text.len() > 1_048_576 {
        return Err("clipboard text is too large".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::GlobalFree;
        use windows_sys::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData};
        use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock};
        use windows_sys::Win32::System::Ole::CF_UNICODETEXT;
        let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = wide.len() * std::mem::size_of::<u16>();
        unsafe {
            if OpenClipboard(std::ptr::null_mut()) == 0 {
                return Err("OpenClipboard failed".to_string());
            }
            let result = (|| {
                if EmptyClipboard() == 0 {
                    return Err("EmptyClipboard failed".to_string());
                }
                let mem = GlobalAlloc(2, bytes);
                if mem.is_null() {
                    return Err("GlobalAlloc failed".to_string());
                }
                let ptr = GlobalLock(mem) as *mut u16;
                if ptr.is_null() {
                    GlobalFree(mem);
                    return Err("GlobalLock failed".to_string());
                }
                std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
                GlobalUnlock(mem);
                if SetClipboardData(CF_UNICODETEXT as u32, mem).is_null() {
                    GlobalFree(mem);
                    return Err("SetClipboardData failed".to_string());
                }
                Ok(())
            })();
            CloseClipboard();
            result
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = text;
        Err("clipboard adapter is Windows-only in this build".to_string())
    }
}

/// Typed Unicode text through the system keyboard queue.
pub fn type_text(text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    if text.len() > 8192 {
        return Err("text is too long to type".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
        };
        for unit in text.encode_utf16() {
            for flags in [KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP] {
                let input = INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: 0,
                            wScan: unit,
                            dwFlags: flags,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                };
                let sent = unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) };
                if sent != 1 {
                    return Err("SendInput failed".to_string());
                }
            }
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = text;
        Err("text input binding is Windows-only here".to_string())
    }
}

/// Capture the primary screen as a top-down 32-bit BMP (no external imaging dependency).
pub fn capture_screen_bmp() -> Result<Vec<u8>, String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Graphics::Gdi::{
            BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetDC,
            ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, SRCCOPY,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
        let width = unsafe { GetSystemMetrics(SM_CXSCREEN) };
        let height = unsafe { GetSystemMetrics(SM_CYSCREEN) };
        if width <= 0 || height <= 0 || width > 16_384 || height > 16_384 {
            return Err("invalid primary screen size".to_string());
        }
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
            let bitmap = CreateCompatibleBitmap(screen_dc, width, height);
            if bitmap.is_null() {
                DeleteDC(mem_dc);
                ReleaseDC(std::ptr::null_mut(), screen_dc);
                return Err("CreateCompatibleBitmap failed".to_string());
            }
            let old = SelectObject(mem_dc, bitmap);
            let blt_ok = BitBlt(mem_dc, 0, 0, width, height, screen_dc, 0, 0, SRCCOPY);
            let mut pixels = vec![0u8; (width as usize) * (height as usize) * 4];
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader = BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                biSizeImage: pixels.len() as u32,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            };
            let got_lines = if blt_ok != 0 {
                GetDIBits(mem_dc, bitmap, 0, height as u32, pixels.as_mut_ptr() as *mut _, &mut info, DIB_RGB_COLORS)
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
            let pixel_offset = 14u32 + 40u32;
            let file_size = pixel_offset + pixels.len() as u32;
            let mut out = Vec::with_capacity(file_size as usize);
            out.extend_from_slice(b"BM");
            out.extend_from_slice(&file_size.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&pixel_offset.to_le_bytes());
            out.extend_from_slice(&info.bmiHeader.biSize.to_le_bytes());
            out.extend_from_slice(&width.to_le_bytes());
            out.extend_from_slice(&(-height).to_le_bytes());
            out.extend_from_slice(&1u16.to_le_bytes());
            out.extend_from_slice(&32u16.to_le_bytes());
            out.extend_from_slice(&BI_RGB.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&(pixels.len() as u32).to_le_bytes());
            out.extend_from_slice(&[0u8; 16]);
            out.extend_from_slice(&pixels);
            Ok(out)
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
}
