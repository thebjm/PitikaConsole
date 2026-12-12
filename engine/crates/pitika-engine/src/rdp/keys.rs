//! Browser keys → RDP keyboard input.
//!
//! RDP sends keys as PC scancodes (the physical key, independent of the keyboard layout), which
//! is what the browser's `KeyboardEvent.code` describes. So a key with a known `code` becomes a
//! scancode; the remote computer's own layout then decides which character it types. Keys that
//! arrive without a `code` (the special-key buttons, the touch keyboard box) are matched by their
//! X11 keysym: control keys become scancodes, printable characters become Unicode key events.
//!
//! Scancode values are the IBM PC/AT "set 1" codes listed in Microsoft's keyboard documentation
//! ([MS-RDPBCGR] 2.2.8.1.1.3.1.1.1 refers to them); written for PitikaEngine.

/// One key for the remote computer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RdpKey {
    /// A scancode; `extended` adds the E0 prefix (right Ctrl/Alt, arrows, Insert, ...).
    Scancode { code: u8, extended: bool },
    /// A character typed by its UTF-16 code unit (no physical key).
    Unicode(u16),
}

const fn sc(code: u8) -> Option<RdpKey> {
    Some(RdpKey::Scancode {
        code,
        extended: false,
    })
}

const fn ext(code: u8) -> Option<RdpKey> {
    Some(RdpKey::Scancode {
        code,
        extended: true,
    })
}

/// The scancode for a `KeyboardEvent.code` value (W3C UI Events KeyboardEvent code values).
pub fn from_code(code: &str) -> Option<RdpKey> {
    match code {
        "Escape" => sc(0x01),
        "Digit1" => sc(0x02),
        "Digit2" => sc(0x03),
        "Digit3" => sc(0x04),
        "Digit4" => sc(0x05),
        "Digit5" => sc(0x06),
        "Digit6" => sc(0x07),
        "Digit7" => sc(0x08),
        "Digit8" => sc(0x09),
        "Digit9" => sc(0x0a),
        "Digit0" => sc(0x0b),
        "Minus" => sc(0x0c),
        "Equal" => sc(0x0d),
        "Backspace" => sc(0x0e),
        "Tab" => sc(0x0f),
        "KeyQ" => sc(0x10),
        "KeyW" => sc(0x11),
        "KeyE" => sc(0x12),
        "KeyR" => sc(0x13),
        "KeyT" => sc(0x14),
        "KeyY" => sc(0x15),
        "KeyU" => sc(0x16),
        "KeyI" => sc(0x17),
        "KeyO" => sc(0x18),
        "KeyP" => sc(0x19),
        "BracketLeft" => sc(0x1a),
        "BracketRight" => sc(0x1b),
        "Enter" => sc(0x1c),
        "ControlLeft" => sc(0x1d),
        "KeyA" => sc(0x1e),
        "KeyS" => sc(0x1f),
        "KeyD" => sc(0x20),
        "KeyF" => sc(0x21),
        "KeyG" => sc(0x22),
        "KeyH" => sc(0x23),
        "KeyJ" => sc(0x24),
        "KeyK" => sc(0x25),
        "KeyL" => sc(0x26),
        "Semicolon" => sc(0x27),
        "Quote" => sc(0x28),
        "Backquote" => sc(0x29),
        "ShiftLeft" => sc(0x2a),
        "Backslash" => sc(0x2b),
        "KeyZ" => sc(0x2c),
        "KeyX" => sc(0x2d),
        "KeyC" => sc(0x2e),
        "KeyV" => sc(0x2f),
        "KeyB" => sc(0x30),
        "KeyN" => sc(0x31),
        "KeyM" => sc(0x32),
        "Comma" => sc(0x33),
        "Period" => sc(0x34),
        "Slash" => sc(0x35),
        "ShiftRight" => sc(0x36),
        "NumpadMultiply" => sc(0x37),
        "AltLeft" => sc(0x38),
        "Space" => sc(0x39),
        "CapsLock" => sc(0x3a),
        "F1" => sc(0x3b),
        "F2" => sc(0x3c),
        "F3" => sc(0x3d),
        "F4" => sc(0x3e),
        "F5" => sc(0x3f),
        "F6" => sc(0x40),
        "F7" => sc(0x41),
        "F8" => sc(0x42),
        "F9" => sc(0x43),
        "F10" => sc(0x44),
        "NumLock" => sc(0x45),
        "ScrollLock" => sc(0x46),
        "Numpad7" => sc(0x47),
        "Numpad8" => sc(0x48),
        "Numpad9" => sc(0x49),
        "NumpadSubtract" => sc(0x4a),
        "Numpad4" => sc(0x4b),
        "Numpad5" => sc(0x4c),
        "Numpad6" => sc(0x4d),
        "NumpadAdd" => sc(0x4e),
        "Numpad1" => sc(0x4f),
        "Numpad2" => sc(0x50),
        "Numpad3" => sc(0x51),
        "Numpad0" => sc(0x52),
        "NumpadDecimal" => sc(0x53),
        "IntlBackslash" => sc(0x56),
        "F11" => sc(0x57),
        "F12" => sc(0x58),
        "NumpadEqual" => sc(0x59),
        "KanaMode" => sc(0x70),
        "IntlRo" => sc(0x73),
        "Convert" => sc(0x79),
        "NonConvert" => sc(0x7b),
        "IntlYen" => sc(0x7d),
        "NumpadEnter" => ext(0x1c),
        "ControlRight" => ext(0x1d),
        "NumpadDivide" => ext(0x35),
        "PrintScreen" => ext(0x37),
        "AltRight" => ext(0x38),
        "Home" => ext(0x47),
        "ArrowUp" => ext(0x48),
        "PageUp" => ext(0x49),
        "ArrowLeft" => ext(0x4b),
        "ArrowRight" => ext(0x4d),
        "End" => ext(0x4f),
        "ArrowDown" => ext(0x50),
        "PageDown" => ext(0x51),
        "Insert" => ext(0x52),
        "Delete" => ext(0x53),
        "MetaLeft" | "OSLeft" => ext(0x5b),
        "MetaRight" | "OSRight" => ext(0x5c),
        "ContextMenu" => ext(0x5d),
        _ => None,
    }
}

/// The scancode for an X11 keysym of a non-character key (the special-key buttons send these).
pub fn from_keysym(keysym: u32) -> Option<RdpKey> {
    match keysym {
        0xff08 => sc(0x0e),                                    // BackSpace
        0xff09 => sc(0x0f),                                    // Tab
        0xff0d => sc(0x1c),                                    // Return
        0xff1b => sc(0x01),                                    // Escape
        0xffe1 => sc(0x2a),                                    // Shift_L
        0xffe2 => sc(0x36),                                    // Shift_R
        0xffe3 => sc(0x1d),                                    // Control_L
        0xffe4 => ext(0x1d),                                   // Control_R
        0xffe5 => sc(0x3a),                                    // Caps_Lock
        0xffe9 | 0xffe7 => sc(0x38),                           // Alt_L, Meta_L
        0xffea | 0xffe8 | 0xfe03 => ext(0x38), // Alt_R, Meta_R, ISO_Level3_Shift (AltGr)
        0xffeb => ext(0x5b),                   // Super_L
        0xffec => ext(0x5c),                   // Super_R
        0xff67 => ext(0x5d),                   // Menu
        0xff50 => ext(0x47),                   // Home
        0xff51 => ext(0x4b),                   // Left
        0xff52 => ext(0x48),                   // Up
        0xff53 => ext(0x4d),                   // Right
        0xff54 => ext(0x50),                   // Down
        0xff55 => ext(0x49),                   // Page_Up
        0xff56 => ext(0x51),                   // Page_Down
        0xff57 => ext(0x4f),                   // End
        0xff63 => ext(0x52),                   // Insert
        0xffff => ext(0x53),                   // Delete
        0xff61 => ext(0x37),                   // Print
        0xff7f => sc(0x45),                    // Num_Lock
        0xff14 => sc(0x46),                    // Scroll_Lock
        0xffbe..=0xffc7 => sc(0x3b + (keysym - 0xffbe) as u8), // F1..F10
        0xffc8 => sc(0x57),                    // F11
        0xffc9 => sc(0x58),                    // F12
        _ => None,
    }
}

/// The character an X11 keysym types, if it is a printable one.
pub fn keysym_char(keysym: u32) -> Option<char> {
    match keysym {
        0x20..=0x7e | 0xa0..=0xff => char::from_u32(keysym),
        0x0100_0000..=0x0110_ffff => char::from_u32(keysym - 0x0100_0000),
        _ => None,
    }
}

/// How to send one browser key event: by its physical key when the browser told us which one,
/// else by keysym. Characters outside the BMP need two UTF-16 units (sent as two events).
pub fn translate(code: &str, keysym: u32) -> Vec<RdpKey> {
    if let Some(key) = from_code(code) {
        return vec![key];
    }
    if let Some(key) = from_keysym(keysym) {
        return vec![key];
    }
    match keysym_char(keysym) {
        Some(c) => {
            let mut units = [0u16; 2];
            c.encode_utf16(&mut units)
                .iter()
                .map(|u| RdpKey::Unicode(*u))
                .collect()
        }
        None => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn physical_keys_win() {
        assert_eq!(
            translate("KeyA", 0x61),
            vec![RdpKey::Scancode {
                code: 0x1e,
                extended: false
            }]
        );
        // A German keyboard's "z" key is KeyY: the scancode follows the physical key.
        assert_eq!(
            translate("KeyY", 0x7a),
            vec![RdpKey::Scancode {
                code: 0x15,
                extended: false
            }]
        );
        assert_eq!(
            translate("ArrowLeft", 0xff51),
            vec![RdpKey::Scancode {
                code: 0x4b,
                extended: true
            }]
        );
    }

    #[test]
    fn buttons_and_typed_text_use_keysyms() {
        // Ctrl+Alt+Del from the special-key bar (no code).
        assert_eq!(
            translate("", 0xffe3),
            vec![RdpKey::Scancode {
                code: 0x1d,
                extended: false
            }]
        );
        assert_eq!(
            translate("", 0xffff),
            vec![RdpKey::Scancode {
                code: 0x53,
                extended: true
            }]
        );
        assert_eq!(
            translate("", 0xffc9),
            vec![RdpKey::Scancode {
                code: 0x58,
                extended: false
            }]
        );
        assert_eq!(translate("", 0xe9), vec![RdpKey::Unicode(0xe9)]);
        assert_eq!(translate("", 0x0100_20ac), vec![RdpKey::Unicode(0x20ac)]);
        assert_eq!(
            translate("", 0x0101_f600),
            vec![RdpKey::Unicode(0xd83d), RdpKey::Unicode(0xde00)]
        );
        assert!(translate("", 0xfe50).is_empty());
    }
}
