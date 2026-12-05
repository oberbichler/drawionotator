//! Path handling for diagrams passed in by agents and the CLI.

use std::path::{Path, PathBuf};

/// File extensions drawionotator opens (all are plain draw.io XML).
pub const EXTENSIONS: &[&str] = &["drawio", "dio", "xml"];

/// Normalise a user/agent supplied path: trims whitespace, turns `file://`
/// URLs into paths, expands a leading `~` and requires the result to be absolute.
pub fn normalize(raw: &str) -> Result<PathBuf, String> {
    let raw = raw.trim();
    let decoded;
    let raw = match raw.strip_prefix("file://") {
        Some(url) => {
            // `file://localhost/…` = `file:///…`; percent escapes (`%20`) are decoded
            let url = url.strip_prefix("localhost").unwrap_or(url);
            decoded = percent_decode(url)?;
            // `file:///C:/x` → `C:/x` on Windows
            let bytes = decoded.as_bytes();
            if cfg!(windows) && bytes.len() > 2 && bytes[0] == b'/' && bytes[2] == b':' {
                &decoded[1..]
            } else {
                decoded.as_str()
            }
        }
        None => raw,
    };
    if raw.is_empty() {
        return Err("path is empty".into());
    }
    let mut path = PathBuf::from(raw);
    if let Ok(rest) = path.strip_prefix("~")
        && let Some(home) = home_dir()
    {
        path = home.join(rest);
    }
    if !path.is_absolute() {
        return Err(format!("path must be absolute: {raw}"));
    }
    Ok(path)
}

fn percent_decode(s: &str) -> Result<String, String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3).ok_or("invalid file URL")?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| "invalid file URL")?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "invalid file URL".into())
}

/// Check that the file is a draw.io diagram (by extension).
pub fn check_kind(path: &Path) -> Result<(), String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if ext.as_deref().is_some_and(|e| EXTENSIONS.contains(&e)) {
        Ok(())
    } else {
        Err(format!(
            "unsupported file type (expected .drawio, .dio or .xml): {}",
            path.display()
        ))
    }
}

/// Resolve CLI arguments relative to the current directory.
/// Marker file: the user closed drawionotator (port `port`). While it exists the
/// stdio bridge does not restart the app for a waiting agent; only
/// `open_diagram` does. The app removes it when it starts.
pub fn closed_marker(port: u16) -> PathBuf {
    std::env::temp_dir().join(format!("drawionotator-{port}.closed"))
}

/// Did the user close drawionotator (see [`closed_marker`])?
pub fn closed_by_user(port: u16) -> bool {
    closed_marker(port).exists()
}

/// Lock file serialising on-demand viewer launches across `--mcp` bridge processes.
pub fn launch_lock(port: u16) -> PathBuf {
    std::env::temp_dir().join(format!("drawionotator-{port}.launch.lock"))
}

pub fn absolutize(raw: &str) -> String {
    std::fs::canonicalize(raw).map_or_else(|_| raw.to_owned(), |p| p.display().to_string())
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_relative_and_empty_paths() {
        assert!(normalize("a.drawio").unwrap_err().contains("absolute"));
        assert!(normalize("   ").unwrap_err().contains("empty"));
    }

    #[cfg(unix)]
    #[test]
    fn strips_file_scheme_and_expands_home() {
        assert_eq!(
            normalize("  file:///tmp/a.drawio \n").unwrap(),
            PathBuf::from("/tmp/a.drawio")
        );
        assert_eq!(
            normalize("~/x/a.drawio").unwrap(),
            home_dir().unwrap().join("x/a.drawio")
        );
    }

    #[cfg(unix)]
    #[test]
    fn decodes_file_urls() {
        assert_eq!(
            normalize("file:///tmp/My%20Diagrams/%C3%BCber.drawio").unwrap(),
            PathBuf::from("/tmp/My Diagrams/über.drawio")
        );
        assert_eq!(
            normalize("file://localhost/tmp/a.drawio").unwrap(),
            PathBuf::from("/tmp/a.drawio")
        );
        assert!(normalize("file:///tmp/%zz.drawio").is_err());
        // a plain path keeps its percent signs
        assert_eq!(
            normalize("/tmp/100%.drawio").unwrap(),
            PathBuf::from("/tmp/100%.drawio")
        );
    }

    #[test]
    fn accepts_drawio_extensions_case_insensitively() {
        assert!(check_kind(Path::new("/a/b.drawio")).is_ok());
        assert!(check_kind(Path::new("/a/b.DIO")).is_ok());
        assert!(check_kind(Path::new("/a/b.xml")).is_ok());
        assert!(check_kind(Path::new("/a/b.pdf")).is_err());
        assert!(check_kind(Path::new("/a/b")).is_err());
    }
}
