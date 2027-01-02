use bincode::{Decode, Encode};
use memchr::{memchr_iter, memchr2, memchr3_iter};
use serde::Serialize;
use simd_utf16_len::utf16_len_bytes;
use turbo_tasks_hash::DeterministicHash;

#[turbo_tasks::task_input]
#[derive(
    Default,
    Debug,
    PartialEq,
    Eq,
    Copy,
    Clone,
    Hash,
    PartialOrd,
    Ord,
    Serialize,
    DeterministicHash,
    Encode,
    Decode,
)]
pub struct SourcePos {
    /// The line, 0-indexed.
    pub line: u32,
    /// The column, 0-indexed. When computed by [`SourcePos::update`], this is
    /// counted in UTF-16 code units, as JavaScript source maps expect.
    pub column: u32,
}

impl SourcePos {
    pub fn new(start_line: u32) -> Self {
        Self {
            line: start_line,
            column: 0,
        }
    }

    pub fn max() -> Self {
        Self {
            line: u32::MAX,
            column: u32::MAX,
        }
    }

    /// Increments the line/column position to account for new source code.
    /// Line terminators are the classic "\n", "\r", "\r\n" (which counts as
    /// a single terminator), and JS LINE/PARAGRAPH SEPARATORs.
    ///
    /// `code` is treated as complete text: when source code is passed in multiple calls, it must
    /// be split between chars and line terminators. A UTF-8 sequence or a "\r\n" that is split
    /// across two calls can result in an incorrect position.
    ///
    /// See <https://tc39.es/ecma262/multipage/ecmascript-language-lexical-grammar.html#sec-line-terminators>
    pub fn update(&mut self, mut code: &[u8]) {
        // The extra scan only pays off for large, multiline buffers. Look for two LFs
        // in a short sample, skipping the start so a banner on minified code doesn't
        // trigger the fast path. This heuristic only affects which scanner we use.
        if code.len() >= 1024 && memchr_iter(b'\n', &code[256..512]).nth(1).is_some() {
            // Until the first CR or possible Unicode separator, only LF can end a line.
            // Take the last LF from the back so memchr can count the rest with SIMD.
            let end = memchr2(b'\r', 0xE2, code).unwrap_or(code.len());
            let mut newlines = memchr_iter(b'\n', &code[..end]);
            if let Some(last) = newlines.next_back() {
                self.line += 1 + newlines.count() as u32;
                self.column = 0;
                code = &code[last + 1..];
            }
        }

        // Only the line terminators need to be found, which `memchr` does with SIMD. The
        // columns of all but the last line don't matter, so only the final line segment is
        // counted.
        let mut skip_lf_at = None;
        let mut line_start = None;
        for i in memchr3_iter(b'\n', b'\r', b'\xE2', code) {
            match code[i] {
                b'\n' => {
                    // Count "\r\n" as a single terminator.
                    if skip_lf_at != Some(i) {
                        self.line += 1;
                    }
                    line_start = Some(i + 1);
                }
                b'\r' => {
                    self.line += 1;
                    line_start = Some(i + 1);
                    skip_lf_at = Some(i + 1);
                }
                _ => {
                    // 0xE2 is the leading byte of the UTF-8 encodings of LINE SEPARATOR
                    // (`E2 80 A8`) and PARAGRAPH SEPARATOR (`E2 80 A9`), but also of every other
                    // char in U+2000..=U+2FFF, which are not line terminators.
                    if code.get(i + 1) == Some(&0x80)
                        && code
                            .get(i + 2)
                            .is_some_and(|&b| b & 0b11111110 == 0b10101000)
                    {
                        self.line += 1;
                        line_start = Some(i + 3);
                    }
                }
            }
        }
        match line_start {
            Some(start) => self.column = utf16_len_bytes(&code[start..]) as u32,
            None => self.column += utf16_len_bytes(code) as u32,
        }
    }
}

impl std::cmp::PartialEq<(u32, u32)> for SourcePos {
    fn eq(&self, other: &(u32, u32)) -> bool {
        &(self.line, self.column) == other
    }
}

#[cfg(test)]
mod tests {
    use super::SourcePos;

    fn pos_after(code: &str) -> SourcePos {
        let mut pos = SourcePos::new(0);
        pos.update(code.as_bytes());
        pos
    }

    #[test]
    fn counts_ascii_as_one_column() {
        assert_eq!(pos_after("abc"), (0, 3));
    }

    #[test]
    fn counts_bmp_chars_as_one_column() {
        // 2-byte (U+00E9) and 3-byte (U+20AC) UTF-8 sequences are a single UTF-16 code unit.
        assert_eq!(pos_after("é"), (0, 1));
        assert_eq!(pos_after("€"), (0, 1));
        assert_eq!(pos_after("aé€b"), (0, 4));
    }

    #[test]
    fn counts_astral_chars_as_two_columns() {
        // 4-byte UTF-8 sequences are a surrogate pair in UTF-16.
        assert_eq!(pos_after("🦀"), (0, 2));
        assert_eq!(pos_after("a🦀b"), (0, 4));
        assert_eq!(pos_after("🦀🦀"), (0, 4));
        let mixed = "x🦀é€😀y";
        assert_eq!(pos_after(mixed), (0, mixed.encode_utf16().count() as u32));
    }

    #[test]
    fn handles_line_terminators() {
        assert_eq!(pos_after("ab\ncd"), (1, 2));
        assert_eq!(pos_after("ab\rcd"), (1, 2));
        // "\r\n" is a single line terminator.
        assert_eq!(pos_after("ab\r\ncd"), (1, 2));
        assert_eq!(pos_after("\r\r\n\n"), (3, 0));
    }

    #[test]
    fn handles_line_and_paragraph_separators() {
        assert_eq!(pos_after("ab\u{2028}c"), (1, 1));
        assert_eq!(pos_after("ab\u{2029}c"), (1, 1));
        // Neighbouring 3-byte chars with the same lead byte are not separators.
        assert_eq!(pos_after("\u{2027}\u{202A}"), (0, 2));
        assert_eq!(pos_after("“a” — …\u{2028}“b”"), (1, 3));
    }

    #[test]
    fn resets_column_after_astral_line() {
        assert_eq!(pos_after("🦀\n🦀a"), (1, 3));
    }

    #[test]
    fn counts_lines_in_large_buffers() {
        let mut pos = SourcePos::new(2);
        pos.update(b"prefix");
        let lines = "abc\n".repeat(256);
        pos.update(lines.as_bytes());
        assert_eq!(pos, (258, 0));
        pos.update(format!("{lines}é🦀").as_bytes());
        assert_eq!(pos, (514, 3));
    }

    #[test]
    fn handles_other_terminators_after_many_newlines() {
        let lines = "abc\n".repeat(256);
        assert_eq!(pos_after(&format!("{lines}a\rb\r\nc")), (258, 1));
        assert_eq!(pos_after(&format!("{lines}a\u{2028}b\u{2029}🦀")), (258, 2));
        assert_eq!(pos_after(&format!("{lines}a…b")), (256, 3));
    }

    #[test]
    fn accumulates_across_updates() {
        let mut pos = SourcePos::new(2);
        pos.update("a🦀".as_bytes());
        assert_eq!(pos, (2, 3));
        pos.update("é\nb".as_bytes());
        assert_eq!(pos, (3, 1));
    }
}
