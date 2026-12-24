//! Client-side staging for image attachments (`/image`).
//!
//! This module holds the framework-free pieces: quote-aware path tokenization,
//! file validation, magic-byte media sniffing, size/label formatting and the
//! JSON payload constructors. The [`App`](crate::model::App) owns the staged
//! list and the RPC correlation; everything here is unit-testable without a
//! terminal or daemon.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use unicode_width::UnicodeWidthStr;

/// Daemon-enforced decoded size limit for one image (20 MiB).
pub const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;

/// Daemon-enforced maximum number of image refs on one `turn.submit`.
pub const MAX_PENDING_IMAGES: usize = 10;

/// One uploaded image waiting to be attached to the next submission.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingAttachment {
    /// Daemon attachment id (`att_…`), used as the submit ref.
    pub id: String,
    /// Display name (the local file name).
    pub name: String,
    /// Sniffed MIME type, e.g. `image/png`.
    pub media_type: String,
    /// Decoded byte size.
    pub size: u64,
}

/// Metadata extracted from an `attachment.put` result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PutAttachmentMeta {
    pub id: String,
    pub media_type: String,
    pub size: u64,
}

/// Parses the `result.attachment` object of `attachment.put`. Accepts a bare
/// attachment object as well for robustness.
pub fn parse_put_result(result: &Value) -> Option<PutAttachmentMeta> {
    let attachment = result.get("attachment").unwrap_or(result);
    Some(PutAttachmentMeta {
        id: attachment.get("id")?.as_str()?.to_string(),
        media_type: attachment
            .get("mediaType")
            .and_then(Value::as_str)
            .unwrap_or("application/octet-stream")
            .to_string(),
        size: attachment.get("size").and_then(Value::as_u64).unwrap_or(0),
    })
}

/// Shell-like tokenization of the `/image` argument string.
///
/// Whitespace separates tokens outside quotes. Single quotes preserve every
/// character literally; double quotes preserve characters but honor `\"` as an
/// escaped quote. A backslash outside quotes only escapes the following
/// whitespace/quote; otherwise it is kept literally so Windows paths such as
/// `C:\Users\me\photo.png` survive intact. An unterminated quote is an error.
pub fn tokenize_paths(input: &str) -> Result<Vec<String>, String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut have_token = false;
    let mut quote: Option<char> = None;
    let mut chars = input.chars().peekable();

    while let Some(c) = chars.next() {
        match quote {
            Some('\'') => {
                if c == '\'' {
                    quote = None;
                } else {
                    current.push(c);
                }
            }
            Some('"') => {
                if c == '"' {
                    quote = None;
                } else if c == '\\' && chars.peek().copied() == Some('"') {
                    current.push('"');
                    chars.next();
                } else {
                    // Keep backslashes literal (Windows separators / UNC paths).
                    current.push(c);
                }
            }
            // `quote` is only ever `'` or `"`; this arm satisfies exhaustiveness.
            Some(_) => current.push(c),
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    have_token = true;
                }
                '\\' => match chars.peek().copied() {
                    Some(next) if next.is_whitespace() || next == '"' || next == '\'' => {
                        current.push(next);
                        chars.next();
                        have_token = true;
                    }
                    _ => current.push('\\'),
                },
                c if c.is_whitespace() => {
                    if have_token {
                        tokens.push(std::mem::take(&mut current));
                        have_token = false;
                    }
                }
                other => {
                    current.push(other);
                    have_token = true;
                }
            },
        }
    }

    if let Some(open) = quote {
        return Err(format!("unterminated {open} quote in image path arguments"));
    }
    if have_token {
        tokens.push(current);
    }
    Ok(tokens)
}

/// Resolves a user-supplied path against the session cwd. Relative paths are
/// anchored to `cwd`; absolute paths are returned unchanged.
pub fn resolve_path(token: &str, cwd: &str) -> PathBuf {
    let path = Path::new(token);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        Path::new(cwd).join(path)
    }
}

/// A validated, read image ready to upload.
pub struct PreparedImage {
    pub file_name: String,
    pub bytes: Vec<u8>,
    pub media_type: &'static str,
}

/// Size guard shared by the metadata and post-read checks.
pub fn ensure_image_size(size: u64, label: &str) -> Result<(), String> {
    if size > MAX_IMAGE_BYTES {
        Err(format!(
            "{label}: {size} bytes exceeds the {} MiB limit",
            MAX_IMAGE_BYTES / (1024 * 1024)
        ))
    } else {
        Ok(())
    }
}

/// Validates and reads one image path: existence, regular file, readability,
/// size cap and magic-byte image detection.
pub fn prepare_image(token: &str, cwd: &str) -> Result<PreparedImage, String> {
    let path = resolve_path(token, cwd);
    let metadata = std::fs::metadata(&path)
        .map_err(|error| format!("{token}: cannot access file: {error}"))?;
    if !metadata.is_file() {
        return Err(format!("{token}: not a regular file"));
    }
    ensure_image_size(metadata.len(), token)?;
    let mut file = std::fs::File::open(&path)
        .map_err(|error| format!("{token}: cannot read file: {error}"))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    std::io::Read::read_to_end(&mut file, &mut bytes)
        .map_err(|error| format!("{token}: cannot read file: {error}"))?;
    ensure_image_size(bytes.len() as u64, token)?;
    let media_type = match sniff_media_type(&bytes) {
        Some(media_type) => media_type,
        None => {
            let mismatch_hint = media_type_for_extension(&path)
                .map(|declared| {
                    format!(" (extension suggests {declared}, but magic bytes do not match)")
                })
                .unwrap_or_default();
            return Err(format!(
                "{token}: not a supported image (expected png, jpeg, webp or gif){mismatch_hint}"
            ));
        }
    };
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| token.to_string());
    Ok(PreparedImage {
        file_name,
        bytes,
        media_type,
    })
}

/// Detects the image format from magic bytes. The daemon performs the same
/// sniff and rejects a declared MIME that disagrees with the bytes, so the
/// client declares the sniffed type rather than trusting the extension.
pub fn sniff_media_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// Extension-based MIME hint, used to enrich the magic-mismatch diagnostic.
/// Uploads declare [`sniff_media_type`] so the daemon's declared-vs-detected
/// cross-check cannot reject a mislabeled file.
pub fn media_type_for_extension(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

/// Human-readable byte size matching the composer chip style (`128KB`).
pub fn format_size(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = 1024 * 1024;
    if bytes < KB {
        format!("{bytes}B")
    } else if bytes < MB {
        format!("{}KB", (bytes + KB / 2) / KB)
    } else {
        format!("{:.1}MB", bytes as f64 / MB as f64)
    }
}

/// The composer chip label, e.g. `📎 photo.png · 128KB`.
pub fn chip_label(attachment: &PendingAttachment) -> String {
    format!("📎 {} · {}", attachment.name, format_size(attachment.size))
}

/// Greedy flow layout of chip labels into rows that fit `width` terminal
/// columns, with `gap` blank columns between items. Returns the chip indices
/// per row. A chip wider than the row is placed alone and left to the renderer
/// to truncate.
pub fn flow_chip_rows(labels: &[String], width: usize, gap: usize) -> Vec<Vec<usize>> {
    let width = width.max(1);
    let gap = gap.max(1);
    let mut rows: Vec<Vec<usize>> = Vec::new();
    let mut row: Vec<usize> = Vec::new();
    let mut used = 0usize;
    for (index, label) in labels.iter().enumerate() {
        let label_width = UnicodeWidthStr::width(label.as_str());
        let needed = if row.is_empty() {
            label_width
        } else {
            used.saturating_add(gap).saturating_add(label_width)
        };
        if !row.is_empty() && needed > width {
            rows.push(std::mem::take(&mut row));
            used = 0;
        }
        used = if row.is_empty() {
            label_width
        } else {
            used.saturating_add(gap).saturating_add(label_width)
        };
        row.push(index);
    }
    if !row.is_empty() {
        rows.push(row);
    }
    rows
}

/// `attachment.put` params. `data` must be standard-padded base64.
pub fn put_params(session_id: &str, data_base64: &str, media_type: &str, name: &str) -> Value {
    json!({
        "sessionId": session_id,
        "data": data_base64,
        "mediaType": media_type,
        "name": name,
    })
}

/// `turn.submit` params with ordered attachment refs. The `attachments` key is
/// omitted when there are no staged images so text-only payloads stay identical
/// to the historical shape.
pub fn submit_params(session_id: &str, text: &str, attachments: &[PendingAttachment]) -> Value {
    let mut params = json!({
        "sessionId": session_id,
        "text": text,
    });
    if !attachments.is_empty() {
        params["attachments"] = json!(attachments
            .iter()
            .map(|attachment| json!({ "id": attachment.id }))
            .collect::<Vec<_>>());
    }
    params
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "unagent-attach-{label}-{unique}-{}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    const PNG_BYTES: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00];

    #[test]
    fn tokenizes_multiple_paths_with_and_without_quotes() {
        let tokens = tokenize_paths("photo.png /tmp/a b.jpg relative/c.webp").unwrap();
        assert_eq!(
            tokens,
            vec!["photo.png", "/tmp/a", "b.jpg", "relative/c.webp"]
        );

        let quoted =
            tokenize_paths("\"/tmp/my photo.png\" '~/pics/one two.jpg' plain.gif").unwrap();
        assert_eq!(
            quoted,
            vec!["/tmp/my photo.png", "~/pics/one two.jpg", "plain.gif"]
        );
    }

    #[test]
    fn tokenizer_honors_escapes_and_rejects_unterminated_quotes() {
        let escaped = tokenize_paths(r#"a\ b.png "c\"d.jpg""#).unwrap();
        assert_eq!(escaped, vec!["a b.png", "c\"d.jpg"]);

        assert!(tokenize_paths("\"broken.png").is_err());
        assert!(tokenize_paths("'broken.png").is_err());
    }

    #[test]
    fn tokenizer_preserves_windows_backslash_paths() {
        let tokens = tokenize_paths(r"C:\Users\me\photo.png D:\pics\a b.jpg").unwrap();
        assert_eq!(
            tokens,
            vec![r"C:\Users\me\photo.png", r"D:\pics\a", "b.jpg"]
        );

        let quoted = tokenize_paths(r#""C:\Users\Jane Doe\my photo.png""#).unwrap();
        assert_eq!(quoted, vec![r"C:\Users\Jane Doe\my photo.png"]);
    }

    #[test]
    fn resolves_relative_paths_against_cwd_and_keeps_absolute() {
        assert_eq!(resolve_path("x.png", "/work"), PathBuf::from("/work/x.png"));
        assert_eq!(
            resolve_path("/abs/x.png", "/work"),
            PathBuf::from("/abs/x.png")
        );
    }

    #[test]
    fn prepare_image_reads_valid_png_and_rejects_missing_directory_and_text() {
        let dir = temp_dir("prepare");
        let image = dir.join("shot.png");
        fs::write(&image, PNG_BYTES).unwrap();
        let prepared = prepare_image("shot.png", dir.to_str().unwrap()).expect("png accepted");
        assert_eq!(prepared.file_name, "shot.png");
        assert_eq!(prepared.media_type, "image/png");
        assert_eq!(prepared.bytes, PNG_BYTES);

        assert!(prepare_image("missing.png", dir.to_str().unwrap()).is_err());
        assert!(prepare_image(&dir.display().to_string(), dir.to_str().unwrap()).is_err());
        let text = dir.join("notes.txt");
        fs::write(&text, b"not an image").unwrap();
        assert!(prepare_image("notes.txt", dir.to_str().unwrap()).is_err());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn size_guard_allows_limit_and_rejects_one_byte_over() {
        assert!(ensure_image_size(MAX_IMAGE_BYTES, "x.png").is_ok());
        assert!(ensure_image_size(MAX_IMAGE_BYTES + 1, "x.png").is_err());
    }

    #[test]
    fn sniffs_all_supported_formats_and_rejects_unknown() {
        assert_eq!(sniff_media_type(PNG_BYTES), Some("image/png"));
        assert_eq!(
            sniff_media_type(&[0xFF, 0xD8, 0xFF, 0xE0]),
            Some("image/jpeg")
        );
        assert_eq!(sniff_media_type(b"GIF89a......"), Some("image/gif"));
        let webp = b"RIFF\x24\x00\x00\x00WEBPVP8 ";
        assert_eq!(sniff_media_type(webp), Some("image/webp"));
        assert_eq!(sniff_media_type(b"hello world"), None);
    }

    #[test]
    fn extension_media_type_mapping_is_case_insensitive() {
        assert_eq!(
            media_type_for_extension(Path::new("a.JPEG")),
            Some("image/jpeg")
        );
        assert_eq!(
            media_type_for_extension(Path::new("a.jpeg")),
            Some("image/jpeg")
        );
        assert_eq!(media_type_for_extension(Path::new("a.bmp")), None);
    }

    #[test]
    fn formats_sizes_like_composer_chips() {
        assert_eq!(format_size(0), "0B");
        assert_eq!(format_size(512), "512B");
        assert_eq!(format_size(128 * 1024), "128KB");
        assert_eq!(format_size(1024), "1KB");
        assert_eq!(format_size(1536), "2KB");
        assert_eq!(format_size(2 * 1024 * 1024), "2.0MB");
    }

    #[test]
    fn chip_label_includes_icon_name_and_size() {
        let chip = PendingAttachment {
            id: "att_1".into(),
            name: "photo.png".into(),
            media_type: "image/png".into(),
            size: 128 * 1024,
        };
        assert_eq!(chip_label(&chip), "📎 photo.png · 128KB");
    }

    #[test]
    fn flow_layout_packs_chips_by_width() {
        let labels = vec![
            "12345".to_string(),
            "67890".to_string(),
            "abcde".to_string(),
        ];
        // Width 11 fits "12345 67890" (5+1+5=11) but not the third.
        let rows = flow_chip_rows(&labels, 11, 1);
        assert_eq!(rows, vec![vec![0, 1], vec![2]]);

        let one_row = flow_chip_rows(&labels, 100, 1);
        assert_eq!(one_row, vec![vec![0, 1, 2]]);
    }

    #[test]
    fn put_params_carries_session_base64_and_name() {
        let params = put_params("sess-1", "Zm9v", "image/png", "a.png");
        assert_eq!(params["sessionId"], "sess-1");
        assert_eq!(params["data"], "Zm9v");
        assert_eq!(params["mediaType"], "image/png");
        assert_eq!(params["name"], "a.png");
    }

    #[test]
    fn submit_params_adds_refs_and_allows_empty_text_for_images() {
        let attachments = vec![
            PendingAttachment {
                id: "att_1".into(),
                name: "a.png".into(),
                media_type: "image/png".into(),
                size: 10,
            },
            PendingAttachment {
                id: "att_2".into(),
                name: "b.jpg".into(),
                media_type: "image/jpeg".into(),
                size: 20,
            },
        ];
        let params = submit_params("sess-1", "", &attachments);
        assert_eq!(params["sessionId"], "sess-1");
        assert_eq!(params["text"], "");
        assert_eq!(
            params["attachments"],
            json!([{"id": "att_1"}, {"id": "att_2"}])
        );

        let text_only = submit_params("sess-1", "hello", &[]);
        assert!(text_only.get("attachments").is_none());
        assert_eq!(text_only["text"], "hello");
    }

    #[test]
    fn parse_put_result_reads_attachment_object() {
        let result = json!({"attachment": {
            "id": "att_9", "mediaType": "image/gif", "sha256": "ab",
            "size": 42, "locator": "blob:ab", "name": "x.gif"
        }});
        let meta = parse_put_result(&result).expect("meta");
        assert_eq!(meta.id, "att_9");
        assert_eq!(meta.media_type, "image/gif");
        assert_eq!(meta.size, 42);
        assert!(parse_put_result(&json!({})).is_none());
    }
}
