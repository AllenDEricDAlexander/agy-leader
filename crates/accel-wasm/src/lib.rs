use js_sys::{Array, SyntaxError, JSON};
use sha1::{Digest, Sha1};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn hash_bytes(data: &[u8]) -> String {
    format!("{:x}", Sha1::digest(data))
}

#[wasm_bindgen]
pub fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> String {
    let mut end = max_bytes.min(input.len());
    while !input.is_char_boundary(end) {
        end -= 1;
    }
    input[..end].to_owned()
}

#[wasm_bindgen]
pub fn parse_ndjson_batch(chunk: &str) -> Result<JsValue, JsValue> {
    let result = Array::new();
    for (line_number, line) in ndjson_lines(chunk) {
        // The host JSON parser preserves JavaScript number and string semantics.
        let value = JSON::parse(line).map_err(|_| {
            JsValue::from(SyntaxError::new(&format!(
                "Invalid NDJSON at line {line_number}"
            )))
        })?;
        result.push(&value);
    }
    Ok(result.into())
}

fn ndjson_lines(chunk: &str) -> impl Iterator<Item = (usize, &str)> {
    chunk.split('\n').enumerate().filter_map(|(index, line)| {
        let line = line.trim_matches([' ', '\t', '\r']);
        (!line.is_empty()).then_some((index + 1, line))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha1_matches_published_empty_and_abc_vectors() {
        assert_eq!(hash_bytes(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(
            hash_bytes(b"abc"),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
    }

    #[test]
    fn truncation_stops_at_multibyte_boundaries() {
        assert_eq!(truncate_utf8_bytes("A中🦀B", 0), "");
        assert_eq!(truncate_utf8_bytes("A中🦀B", 3), "A");
        assert_eq!(truncate_utf8_bytes("A中🦀B", 7), "A中");
        assert_eq!(truncate_utf8_bytes("A中🦀B", 8), "A中🦀");
        assert_eq!(truncate_utf8_bytes("A中🦀B", usize::MAX), "A中🦀B");
    }

    #[test]
    fn ndjson_preserves_physical_line_numbers_and_handles_crlf() {
        let lines: Vec<_> = ndjson_lines("\t \r\n {\"file\":1}\r\n\n malformed\n").collect();
        assert_eq!(lines, [(2, r#"{"file":1}"#), (4, "malformed")]);
    }
}
