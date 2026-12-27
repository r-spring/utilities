//! Hostile archive entry path sanitizer.
//!
//! Guarantees that no archive entry (ZIP, TAR, ASAR, CRX, PCK, RCC, source map)
//! can escape the extraction root on Windows, macOS, or Linux:
//! - Rejects NUL bytes and control characters
//! - Normalizes `\` to `/`
//! - Rejects empty paths, `.` and `..` segments, absolute roots, UNC prefixes,
//!   Windows drive letters (`C:`), and trailing dots/spaces on segments
//! - Rejects Windows reserved DOS device names (`CON`, `PRN`, `AUX`, `NUL`,
//!   `COM1`..`COM9`, `LPT1`..`LPT9`, with or without extensions)
//! - Enforces maximum path byte length and segment count

use serde::{Deserialize, Serialize};

/// Maximum allowed UTF-8 byte length for a normalized relative archive path.
pub const MAX_PATH_BYTES: usize = 1024;
/// Maximum allowed directory nesting depth inside a single archive path.
pub const MAX_SEGMENTS: usize = 64;

/// Reason an untrusted archive path was rejected.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PathError {
    /// Path was empty or contained no valid segments.
    Empty,
    /// Path exceeded `MAX_PATH_BYTES`.
    TooLong,
    /// Path exceeded `MAX_SEGMENTS`.
    TooDeep,
    /// Path contained a NUL or ASCII control character (`< 0x20` or `0x7F`).
    ControlCharacter,
    /// Path started with `/`, `\`, or a Windows drive prefix (`C:`).
    AbsoluteOrDrive,
    /// Path contained `.` or `..` traversal segments.
    TraversalSegment,
    /// A segment matched a Windows reserved DOS device name (`CON`, `NUL`, `COM1`, ...).
    ReservedDeviceName,
    /// A segment ended with `.` or space (Windows normalization ambiguity) or contained `:`.
    IllegalSegment,
}

/// Validated, normalized, relative forward-slash path guaranteed safe to join under an output root.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[must_use]
pub struct SafeRelPath(String);

impl SafeRelPath {
    /// Parses and validates an untrusted archive path.
    pub fn parse(raw: &str) -> Result<Self, PathError> {
        if raw.is_empty() {
            return Err(PathError::Empty);
        }
        if raw.len() > MAX_PATH_BYTES {
            return Err(PathError::TooLong);
        }
        let raw_bytes = raw.as_bytes();
        let mut idx = 0;
        while idx < raw_bytes.len() {
            let b = raw_bytes[idx];
            if b < 0x20 || b == 0x7F {
                return Err(PathError::ControlCharacter);
            }
            idx += 1;
        }
        if raw_bytes[0] == b'/' || raw_bytes[0] == b'\\' {
            return Err(PathError::AbsoluteOrDrive);
        }
        if raw_bytes.len() >= 2 && raw_bytes[0].is_ascii_alphabetic() && raw_bytes[1] == b':' {
            return Err(PathError::AbsoluteOrDrive);
        }

        let mut normalized = String::with_capacity(raw.len());
        let mut segment_count: usize = 0;
        let mut start = 0;

        while start <= raw_bytes.len() {
            let mut end = start;
            while end < raw_bytes.len() && raw_bytes[end] != b'/' && raw_bytes[end] != b'\\' {
                end += 1;
            }
            if end > start {
                let seg = &raw[start..end];
                let seg_bytes = seg.as_bytes();
                if seg_bytes == b"." || seg_bytes == b".." {
                    return Err(PathError::TraversalSegment);
                }
                let last_b = seg_bytes[seg_bytes.len() - 1];
                if last_b == b'.' || last_b == b' ' || has_colon(seg_bytes) {
                    return Err(PathError::IllegalSegment);
                }
                if is_windows_reserved_device(seg) {
                    return Err(PathError::ReservedDeviceName);
                }
                segment_count = segment_count.checked_add(1).ok_or(PathError::TooDeep)?;
                if segment_count > MAX_SEGMENTS {
                    return Err(PathError::TooDeep);
                }
                if !normalized.is_empty() {
                    normalized.push('/');
                }
                normalized.push_str(seg);
            }
            if end == raw_bytes.len() {
                break;
            }
            start = end + 1;
        }

        if normalized.is_empty() {
            return Err(PathError::Empty);
        }
        if normalized.len() > MAX_PATH_BYTES {
            return Err(PathError::TooLong);
        }
        Ok(Self(normalized))
    }

    /// Returns the normalized relative path string using `/` separators.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Iterates over validated path segments.
    pub fn segments(&self) -> impl Iterator<Item = &str> {
        self.0.split('/')
    }
}

fn has_colon(bytes: &[u8]) -> bool {
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b':' {
            return true;
        }
        i += 1;
    }
    false
}

/// Checks whether a single path segment (ignoring any `.ext` suffix) is a Windows reserved DOS device.
#[must_use]
pub fn is_windows_reserved_device(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    let mut stem_len = 0;
    while stem_len < bytes.len() && bytes[stem_len] != b'.' {
        stem_len += 1;
    }
    let stem_bytes = &bytes[..stem_len];
    if stem_bytes.len() == 3 {
        let upper = [
            stem_bytes[0].to_ascii_uppercase(),
            stem_bytes[1].to_ascii_uppercase(),
            stem_bytes[2].to_ascii_uppercase(),
        ];
        return matches!(&upper, b"CON" | b"PRN" | b"AUX" | b"NUL");
    }
    if stem_bytes.len() == 4 {
        let prefix = [
            stem_bytes[0].to_ascii_uppercase(),
            stem_bytes[1].to_ascii_uppercase(),
            stem_bytes[2].to_ascii_uppercase(),
        ];
        let digit = stem_bytes[3];
        if (prefix == *b"COM" || prefix == *b"LPT") && (b'1'..=b'9').contains(&digit) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_clean_nested_paths_and_normalizes_backslashes() {
        let p = SafeRelPath::parse(r"src\app\Main.java");
        assert_eq!(p.as_ref().map(SafeRelPath::as_str), Ok("src/app/Main.java"));
    }

    #[test]
    fn rejects_traversal_drives_and_windows_devices() {
        assert_eq!(
            SafeRelPath::parse("../evil.txt"),
            Err(PathError::TraversalSegment)
        );
        assert_eq!(
            SafeRelPath::parse("a/../../b"),
            Err(PathError::TraversalSegment)
        );
        assert_eq!(
            SafeRelPath::parse("/etc/passwd"),
            Err(PathError::AbsoluteOrDrive)
        );
        assert_eq!(
            SafeRelPath::parse(r"\\server\share\a"),
            Err(PathError::AbsoluteOrDrive)
        );
        assert_eq!(
            SafeRelPath::parse(r"C:\Windows\win.ini"),
            Err(PathError::AbsoluteOrDrive)
        );
        assert_eq!(
            SafeRelPath::parse("dir/con.txt"),
            Err(PathError::ReservedDeviceName)
        );
        assert_eq!(
            SafeRelPath::parse("COM1"),
            Err(PathError::ReservedDeviceName)
        );
        assert_eq!(
            SafeRelPath::parse("lpt9.bin"),
            Err(PathError::ReservedDeviceName)
        );
        assert_eq!(SafeRelPath::parse("a\0b"), Err(PathError::ControlCharacter));
        assert_eq!(
            SafeRelPath::parse("dir/file. "),
            Err(PathError::IllegalSegment)
        );
        assert_eq!(
            SafeRelPath::parse("dir/file."),
            Err(PathError::IllegalSegment)
        );
        assert_eq!(
            SafeRelPath::parse("dir/ads:stream"),
            Err(PathError::IllegalSegment)
        );
    }
}
