//! HTML to policy text, as `lib/privacy-policy.ts` does it with regular
//! expressions: the chrome strip, the block-to-newline pass, entity
//! decoding, whitespace normalisation, the word count and the topic check.
//!
//! Two of Node's patterns use a backreference (`</\1>`) to pair a container
//! with its own closing tag, which the `regex` crate does not support.
//! Those two are scanners here — the opening tag is matched by regex, then
//! the first closing tag of the same name is searched from the end of the
//! opening tag, and on a miss the scan resumes one character after the
//! opening `<`, which is precisely what a backtracking engine does with a
//! global regex — so nested, unclosed and oddly closed containers behave as
//! they do on Node.
//!
//! JavaScript's `i` flag folds case through `toUpperCase`; Rust's `(?i)`
//! through Unicode simple case folding. They agree on every ASCII tag and
//! attribute these patterns look for.
use crate::{
    jsnum::js_number_spelling,
    jsstr::{is_js_whitespace, js_length, js_trim},
};
use regex::Regex;
use std::{borrow::Cow, cmp::Reverse, sync::OnceLock};

pub const POLICY_MIN_WORDS: usize = 400;
pub const POLICY_MIN_CHARS: usize = 2000;
pub const POLICY_MIN_TOPIC_HITS: usize = 1;

/// JavaScript's `\s` without the `u` flag, as the body of a character
/// class, for the patterns that put it inside one (`[^"'>\s]`).
pub(crate) const WS_CHARS: &str = r"\t\n\x0b\x0c\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

/// A regex written in JavaScript's dialect: `\s` outside a class and
/// `[\s\S]` take their JavaScript meanings. Write `\b` as `(?-u:\b)`.
pub(crate) fn js(source: &str) -> Regex {
    let ws = format!("[{WS_CHARS}]");
    Regex::new(&source.replace(r"[\s\S]", "(?s:.)").replace(r"\s", &ws))
        .expect("static JavaScript regex")
}

macro_rules! re {
    ($name:ident, $source:expr) => {{
        static $name: OnceLock<Regex> = OnceLock::new();
        $name.get_or_init(|| js($source))
    }};
}

/// `POLICY_TOPIC_GUIDES`: each lens's label and keywords, in Node's order.
/// The validator counts the lenses with a hit; the summariser's digest
/// quotes the text around them.
pub(crate) const TOPIC_GUIDES: [(&str, &[&str]); 8] = [
    (
        "Collection Scope",
        &[
            "collect",
            "information we collect",
            "personal information",
            "device information",
            "usage information",
            "automatically collect",
        ],
    ),
    (
        "Product Use",
        &[
            "use your information",
            "provide",
            "operate",
            "improve",
            "personalize",
            "security",
            "support",
        ],
    ),
    (
        "Ads & Marketing",
        &[
            "advertising",
            "marketing",
            "promotional",
            "remarketing",
            "newsletter",
            "interest-based",
        ],
    ),
    (
        "Third-Party Sharing",
        &[
            "share",
            "disclose",
            "service providers",
            "vendors",
            "partners",
            "affiliates",
            "law enforcement",
        ],
    ),
    (
        "Tracking & Analytics",
        &[
            "analytics",
            "cookies",
            "sdk",
            "tracking",
            "identifier",
            "advertising id",
            "pixel",
        ],
    ),
    (
        "User Controls",
        &[
            "access", "delete", "deletion", "opt out", "opt-out", "choices", "rights", "request",
        ],
    ),
    (
        "Data Retention",
        &[
            "retain",
            "retention",
            "store your information",
            "keep your information",
            "as long as necessary",
        ],
    ),
    (
        "Children & Minors",
        &["children", "child", "under 13", "under 16", "minor", "age"],
    ),
];

/// `countWords`: `text.split(/\s+/).filter(Boolean).length`.
pub fn count_words(text: &str) -> usize {
    text.split(is_js_whitespace)
        .filter(|w| !w.is_empty())
        .count()
}

/// `countPolicyTopicHits`: how many of the eight lens groups have at least
/// one keyword in the lowercased text.
pub fn count_policy_topic_hits(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let lower = text.to_lowercase();
    TOPIC_GUIDES
        .iter()
        .filter(|(_, keywords)| keywords.iter().any(|k| lower.contains(k)))
        .count()
}

/// `normalizeExtractedText`: single-pass equivalent of the six chained
/// whitespace replacements (`\r` drop, `\u{a0}` -> space, `[\t\x0c\x0b]+` -> space,
/// ` {2,}` -> space, `\n +` / ` +\n` -> `\n`, `\n{3,}` -> `\n\n`, then `js_trim`).
pub fn normalize_extracted_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    let mut pending_newlines = 0usize;
    for ch in text.chars() {
        match ch {
            '\r' => {}
            '\u{a0}' | ' ' | '\t' | '\x0c' | '\x0b' => {
                // Any space immediately after a newline is dropped (`\n +` -> `\n`).
                if pending_newlines == 0 {
                    pending_space = true;
                }
            }
            '\n' => {
                // Any space immediately before a newline is dropped (` +\n` -> `\n`).
                pending_space = false;
                if pending_newlines < 2 {
                    pending_newlines += 1;
                }
            }
            other => {
                if pending_newlines > 0 {
                    for _ in 0..pending_newlines {
                        out.push('\n');
                    }
                    pending_newlines = 0;
                    pending_space = false;
                } else if pending_space {
                    out.push(' ');
                    pending_space = false;
                }
                out.push(other);
            }
        }
    }
    js_trim(&out).to_string()
}

/// `Number.parseInt(s, radix)` for the digit run an entity regex has
/// already constrained: the leading digits valid in the radix, or `None`
/// for none at all (`NaN`). Decimal goes through a correctly rounded
/// parse; hex accumulates, which agrees up to 2^53.
fn parse_int_prefix(s: &str, radix: u32) -> Option<f64> {
    let digits: &str = {
        let end = s
            .char_indices()
            .find(|(_, c)| !c.is_digit(radix))
            .map_or(s.len(), |(i, _)| i);
        &s[..end]
    };
    if digits.is_empty() {
        return None;
    }
    if radix == 10 {
        return digits.parse::<f64>().ok();
    }
    Some(digits.chars().fold(0f64, |acc, c| {
        acc * radix as f64 + c.to_digit(radix).unwrap() as f64
    }))
}

/// `decodeHtmlEntities`. `String.fromCodePoint` throws a `RangeError` for
/// a code point past U+10FFFF, spelled as Node spells it; that is the one
/// way this returns `Err`. A surrogate code point, which JavaScript keeps
/// as a lone surrogate no Rust string can hold, decodes to U+FFFD instead —
/// a divergence no fixture can even record, since JSON cannot carry it.
pub fn decode_html_entities(value: &str) -> Result<String, String> {
    if !value.contains('&') {
        return Ok(value.to_string());
    }
    const NAMED: [(&str, &str); 16] = [
        ("amp", "&"),
        ("lt", "<"),
        ("gt", ">"),
        ("quot", "\""),
        ("apos", "'"),
        ("nbsp", " "),
        ("ndash", "-"),
        ("mdash", "-"),
        ("rsquo", "'"),
        ("lsquo", "'"),
        ("ldquo", "\""),
        ("rdquo", "\""),
        ("hellip", "..."),
        ("copy", "(c)"),
        ("reg", "(R)"),
        ("trade", "(TM)"),
    ];
    let bytes = value.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut last = 0;
    let mut i = 0;
    while i < len {
        if bytes[i] == b'&' {
            let start = i + 1;
            let mut j = start;
            let valid = if start < len && bytes[start] == b'#' {
                j += 1;
                if j < len && (bytes[j] == b'x' || bytes[j] == b'X') {
                    j += 1;
                    let d_start = j;
                    while j < len && bytes[j].is_ascii_hexdigit() {
                        j += 1;
                    }
                    j > d_start && j < len && bytes[j] == b';'
                } else {
                    let d_start = j;
                    // Matches `(?i)&(#x?[0-9a-f]+);` (which also accepts a-f after `#`!).
                    while j < len && bytes[j].is_ascii_hexdigit() {
                        j += 1;
                    }
                    j > d_start && j < len && bytes[j] == b';'
                }
            } else {
                while j < len && bytes[j].is_ascii_alphabetic() {
                    j += 1;
                }
                j > start && j < len && bytes[j] == b';'
            };
            if valid {
                let body = &value[start..j];
                let end = j + 1;
                out.push_str(&value[last..i]);
                last = end;
                let numeric = body
                    .strip_prefix("#x")
                    .or_else(|| body.strip_prefix("#X"))
                    .map(|hex| parse_int_prefix(hex, 16))
                    .or_else(|| body.strip_prefix('#').map(|dec| parse_int_prefix(dec, 10)));
                match numeric {
                    Some(Some(code)) if code.is_finite() => {
                        if code > 0x10FFFF as f64 {
                            return Err(format!("Invalid code point {}", js_number_spelling(code)));
                        }
                        out.push(char::from_u32(code as u32).unwrap_or('\u{fffd}'));
                    }
                    Some(_) => out.push_str(&value[i..end]),
                    None => match NAMED
                        .iter()
                        .find(|(name, _)| name.eq_ignore_ascii_case(body))
                    {
                        Some((_, replacement)) => out.push_str(replacement),
                        None => out.push_str(&value[i..end]),
                    },
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&value[last..]);
    Ok(out)
}

/// `CHROME_CLASS_PATTERN`.
fn chrome_class() -> &'static Regex {
    re!(
        CHROME,
        r"(?i)(cookie|consent|banner|navbar|nav-|menu|footer|subscribe|signup|breadcrumb|hero-|cta-|sidebar|social|related|share|toolbar|modal|popup)"
    )
}

/// One `<tag …>…</tag …>` block, closing tag tolerant of attributes and
/// whitespace, as every strip pattern spells it.
fn tag_block(name: &str) -> Regex {
    js(&format!(
        r"(?i)<{name}(?-u:\b)[^>]*>[\s\S]*?</{name}(?-u:\b)[^>]*>"
    ))
}

/// Node's `<(div|section|aside|header|footer|ul|ol)\b[^>]*\sclass="[^"]*"[^>]*>[\s\S]*?<\/\1\b[^>]*>`
/// with its callback: a container whose class matches the chrome pattern
/// becomes a space, any other stays. See the module note on scanners.
fn strip_class_containers(html: &str) -> String {
    let open = re!(
        OPEN,
        r#"(?i)<(div|section|aside|header|footer|ul|ol)(?-u:\b)[^>]*\sclass="[^"]*"[^>]*>"#
    );
    let class_attr = re!(CLASS_ATTR, r#"(?i)\sclass="([^"]*)""#);
    static CLOSERS: OnceLock<Vec<(String, Regex)>> = OnceLock::new();
    let closers = CLOSERS.get_or_init(|| {
        ["div", "section", "aside", "header", "footer", "ul", "ol"]
            .iter()
            .map(|t| (t.to_string(), js(&format!(r"(?i)</{t}(?-u:\b)[^>]*>"))))
            .collect()
    });
    let mut out = String::with_capacity(html.len());
    let mut copied = 0;
    let mut search_from = 0;
    // Per name, the lowest position from which its closer was found absent:
    // a search from there or later finds nothing either. Without this each
    // unclosed opener scanned to the end of the document on its own, which
    // a page of unclosed chrome containers turned into one scan per opener.
    let mut none_from: Vec<Option<usize>> = vec![None; closers.len()];
    while let Some(m) = open.captures_at(html, search_from) {
        let whole = m.get(0).unwrap();
        let tag = m[1].to_lowercase();
        let index = closers.iter().position(|(t, _)| *t == tag).unwrap();
        let closer = &closers[index].1;
        let found = match none_from[index] {
            Some(none) if whole.end() >= none => None,
            _ => closer.find_at(html, whole.end()),
        };
        match found {
            Some(close) => {
                out.push_str(&html[copied..whole.start()]);
                let full = &html[whole.start()..close.end()];
                let chrome = class_attr
                    .captures(full)
                    .is_some_and(|c| chrome_class().is_match(&c[1]));
                if chrome {
                    out.push(' ');
                } else {
                    out.push_str(full);
                }
                copied = close.end();
                search_from = close.end();
            }
            None => {
                none_from[index] =
                    Some(none_from[index].map_or(whole.end(), |n| n.min(whole.end())));
                search_from = whole.start() + 1;
            }
        }
    }
    out.push_str(&html[copied..]);
    out
}

/// Single linear pass over `html` bytes to record which chrome tags / attributes
/// appear at all, so `strip_chrome_tags` skips every absent tag regex.
fn scan_chrome_presence(html: &str) -> (u16, bool, bool) {
    const TAGS: [&[u8]; 9] = [
        b"script",
        b"style",
        b"noscript",
        b"svg",
        b"nav",
        b"header",
        b"aside",
        b"footer",
        b"form",
    ];
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut tag_mask = 0u16;
    let mut has_role = false;
    let mut has_class = false;
    let mut i = 0;
    while i < len {
        match bytes[i] {
            b'<' => {
                let start = i + 1;
                if start < len && bytes[start].is_ascii_alphabetic() {
                    let mut end = start + 1;
                    while end < len && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
                        end += 1;
                    }
                    let word = &bytes[start..end];
                    for (bit, &tag) in TAGS.iter().enumerate() {
                        if word.len() == tag.len() && word.eq_ignore_ascii_case(tag) {
                            tag_mask |= 1u16 << bit;
                            break;
                        }
                    }
                    i = end;
                    continue;
                }
            }
            b'r' | b'R' if !has_role && i + 5 <= len => {
                if bytes[i..i + 5].eq_ignore_ascii_case(b"role=") {
                    has_role = true;
                }
            }
            b'c' | b'C' if !has_class && i + 6 <= len => {
                if bytes[i..i + 6].eq_ignore_ascii_case(b"class=") {
                    has_class = true;
                }
            }
            _ => {}
        }
        i += 1;
    }
    (tag_mask, has_role, has_class)
}

/// `stripChromeTags`.
pub fn strip_chrome_tags(html: &str) -> String {
    static BLOCKS: OnceLock<Vec<Regex>> = OnceLock::new();
    let blocks = BLOCKS.get_or_init(|| {
        [
            "script", "style", "noscript", "svg", "nav", "header", "aside", "footer", "form",
        ]
        .iter()
        .map(|t| tag_block(t))
        .collect()
    });
    let (tag_mask, has_role, has_class) = scan_chrome_presence(html);
    let mut s: Cow<'_, str> = Cow::Borrowed(html);
    for (bit, block) in blocks.iter().enumerate() {
        if (tag_mask & (1u16 << bit)) == 0 {
            continue;
        }
        if let Cow::Owned(next) = block.replace_all(&s, " ") {
            s = Cow::Owned(next);
        }
    }
    if has_role {
        let role = re!(
            ROLE,
            r#"(?i)<[^>]+\srole="(navigation|banner|contentinfo|complementary|search)"[^>]*>[\s\S]*?</[^>]+\s*>"#
        );
        if let Cow::Owned(next) = role.replace_all(&s, " ") {
            s = Cow::Owned(next);
        }
    }
    if has_class {
        strip_class_containers(&s)
    } else {
        s.into_owned()
    }
}

fn is_block_tag_name(name: &[u8]) -> bool {
    const BLOCKS: [&[u8]; 18] = [
        b"p",
        b"div",
        b"li",
        b"section",
        b"article",
        b"main",
        b"header",
        b"h1",
        b"h2",
        b"h3",
        b"h4",
        b"h5",
        b"h6",
        b"tr",
        b"td",
        b"blockquote",
        b"ul",
        b"ol",
    ];
    BLOCKS
        .iter()
        .any(|t| name.len() == t.len() && name.eq_ignore_ascii_case(t))
}

/// Exact single-pass replacement for the 4 tag regexes in `htmlBlockToText`:
/// `<br\s*/?>`, `</(block)>`, `<(block)[^>]*>`, `<[^>]+>`.
/// Note: `<(block)[^>]*>` matches a prefix tag name without a word boundary
/// (e.g. `<p` in `<pre>`), matching Node's `BLOCK_OPEN` regex exactly.
fn is_block_open_prefix(inner: &[u8]) -> bool {
    const BLOCKS: [&[u8]; 18] = [
        b"p",
        b"div",
        b"li",
        b"section",
        b"article",
        b"main",
        b"header",
        b"h1",
        b"h2",
        b"h3",
        b"h4",
        b"h5",
        b"h6",
        b"tr",
        b"td",
        b"blockquote",
        b"ul",
        b"ol",
    ];
    BLOCKS
        .iter()
        .any(|t| inner.len() >= t.len() && inner[..t.len()].eq_ignore_ascii_case(t))
}

fn is_br_tag(inner: &str) -> bool {
    if inner.len() < 2 || !inner.as_bytes()[..2].eq_ignore_ascii_case(b"br") {
        return false;
    }
    let rest = inner[2..].trim_start_matches(is_js_whitespace);
    rest.is_empty() || rest == "/"
}

/// `htmlBlockToText`.
pub fn html_block_to_text(html: &str) -> Result<String, String> {
    let bytes = html.as_bytes();
    let mut out = String::with_capacity(html.len());
    let mut last = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            // Find the next `>`. If immediately followed by `>` (`<>`), `<[^>]+>`
            // does not match empty tags, so leave `<>` as literal text.
            if let Some(rel_end) = bytes[i + 1..].iter().position(|&b| b == b'>') {
                if rel_end > 0 {
                    let close = i + 1 + rel_end;
                    let inner = &html[i + 1..close];
                    let inner_bytes = inner.as_bytes();
                    out.push_str(&html[last..i]);
                    let is_newline = is_br_tag(inner)
                        || (inner_bytes[0] == b'/' && is_block_tag_name(&inner_bytes[1..]))
                        || is_block_open_prefix(inner_bytes);
                    out.push(if is_newline { '\n' } else { ' ' });
                    i = close + 1;
                    last = i;
                    continue;
                }
            }
        }
        i += 1;
    }
    out.push_str(&html[last..]);
    Ok(normalize_extracted_text(&decode_html_entities(&out)?))
}

fn extract_tag_inner<'a>(open: &Regex, close: &Regex, html: &'a str) -> Option<&'a str> {
    let m_open = open.find(html)?;
    let m_close = close.find_at(html, m_open.end())?;
    Some(&html[m_open.end()..m_close.start()])
}

/// `extractPolicyTextFromHtml`: the title, then the `<main>`, `<article>`
/// or `<body>` text if it is long enough, else the longest policy-looking
/// container in the whole document, else the short first pass for the
/// validator to flag.
pub fn extract_policy_text_from_html(
    html: &str,
    fallback_title: &str,
) -> Result<(String, String), String> {
    let raw_title = extract_tag_inner(
        re!(TITLE_OPEN, r"(?i)<title(?-u:\b)[^>]*>"),
        re!(TITLE_CLOSE, r"(?i)</title(?-u:\b)[^>]*>"),
        html,
    )
    .unwrap_or("");
    let decoded_title = decode_html_entities(raw_title)?;
    let trimmed = js_trim(&decoded_title);
    let title = if trimmed.is_empty() {
        fallback_title.to_string()
    } else {
        trimmed.to_string()
    };

    let primary = extract_tag_inner(
        re!(MAIN_OPEN, r"(?i)<main(?-u:\b)[^>]*>"),
        re!(MAIN_CLOSE, r"(?i)</main(?-u:\b)[^>]*>"),
        html,
    )
    .or_else(|| {
        extract_tag_inner(
            re!(ARTICLE_OPEN, r"(?i)<article(?-u:\b)[^>]*>"),
            re!(ARTICLE_CLOSE, r"(?i)</article(?-u:\b)[^>]*>"),
            html,
        )
    })
    .or_else(|| {
        extract_tag_inner(
            re!(BODY_OPEN, r"(?i)<body(?-u:\b)[^>]*>"),
            re!(BODY_CLOSE, r"(?i)</body(?-u:\b)[^>]*>"),
            html,
        )
    })
    .unwrap_or(html);

    let first_pass = html_block_to_text(&strip_chrome_tags(primary))?;
    if js_length(&first_pass) >= POLICY_MIN_CHARS {
        return Ok((title, first_pass));
    }

    // Second pass: Node's
    // `<(div|section|article|main)\b[^>]*\s(?:id|class)="([^"]*(?:policy|…)[^"]*)"[^>]*>([\s\S]*?)<\/\1>`
    // in an `exec` loop, as a scanner (see the module note).
    let open = re!(
        CONTAINER,
        r#"(?i)<(div|section|article|main)(?-u:\b)[^>]*\s(?:id|class)="([^"]*(?:policy|privacy|legal|terms|content|main|body|document)[^"]*)"[^>]*>"#
    );
    static CLOSERS: OnceLock<Vec<(String, Regex)>> = OnceLock::new();
    let closers = CLOSERS.get_or_init(|| {
        ["div", "section", "article", "main"]
            .iter()
            .map(|t| (t.to_string(), Regex::new(&format!("(?i)</{t}>")).unwrap()))
            .collect()
    });
    let mut candidates: Vec<String> = Vec::new();
    let mut search_from = 0;
    // As in `strip_class_containers`: a closer found absent from a position
    // is absent from every later one, so an unclosed container costs one
    // scan to the end, not one per opener.
    let mut none_from: Vec<Option<usize>> = vec![None; closers.len()];
    while let Some(m) = open.captures_at(html, search_from) {
        let whole = m.get(0).unwrap();
        let tag = m[1].to_lowercase();
        let attr = &m[2];
        let index = closers.iter().position(|(t, _)| *t == tag).unwrap();
        let closer = &closers[index].1;
        let found = match none_from[index] {
            Some(none) if whole.end() >= none => None,
            _ => closer.find_at(html, whole.end()),
        };
        let Some(close) = found else {
            none_from[index] = Some(none_from[index].map_or(whole.end(), |n| n.min(whole.end())));
            search_from = whole.start() + 1;
            continue;
        };
        let inner = &html[whole.end()..close.start()];
        search_from = close.end();
        if chrome_class().is_match(attr) {
            continue;
        }
        let inner_text = html_block_to_text(&strip_chrome_tags(inner))?;
        if js_length(&inner_text) >= POLICY_MIN_CHARS {
            candidates.push(inner_text);
        }
    }
    if !candidates.is_empty() {
        // A stable sort, as `Array.prototype.sort` is: equal lengths keep
        // document order.
        candidates.sort_by_key(|c| Reverse(js_length(c)));
        return Ok((title, candidates.swap_remove(0)));
    }
    Ok((title, first_pass))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entities_decode_and_overflow_throws() {
        assert_eq!(
            decode_html_entities("A &amp; B &#x27;c&#39; &hellip; &unknown; &#8212;").unwrap(),
            "A & B 'c' ... &unknown; \u{2014}"
        );
        assert_eq!(
            decode_html_entities("&#1114112;").unwrap_err(),
            "Invalid code point 1114112"
        );
        // Decimal parsing stops at the first non-digit, as parseInt does.
        assert_eq!(decode_html_entities("&#65a;").unwrap(), "A");
    }

    #[test]
    fn class_container_scanner_matches_backtracking() {
        // The outer chrome container ends at the FIRST closing div, as a
        // lazy `[\s\S]*?` with a backreference does; the tail survives.
        let html = r#"<div class="sidebar-wrap"><div class="content">INNER</div>OUTER TAIL</div>"#;
        assert_eq!(strip_class_containers(html), " OUTER TAIL</div>");
        // An unclosed container is not a match; scanning moves on.
        assert_eq!(
            strip_class_containers(r#"<div class="menu"><span>Unclosed"#),
            r#"<div class="menu"><span>Unclosed"#
        );
        // A closing tag with attributes still closes.
        assert_eq!(
            strip_class_containers(r#"<ul class="navbar"><li>x</li></ul foo="y">rest"#),
            " rest"
        );
    }

    #[test]
    fn unclosed_containers_are_searched_once_per_name() {
        // Several unclosed openers of one name: the first miss settles every
        // later one, and the result is what the plain scan gives.
        let unclosed = r#"<div class="menu">a<div class="menu">b<div class="footer">c"#;
        assert_eq!(strip_class_containers(unclosed), unclosed);
        // A miss for one name says nothing about another: the section still
        // closes and is still stripped, and the div after it still is not.
        let mixed = r#"<div class="menu"><section class="menu">x</section><div class="menu">y"#;
        assert_eq!(
            strip_class_containers(mixed),
            r#"<div class="menu"> <div class="menu">y"#
        );
        // A later closer of the same name, after an earlier miss, is seen:
        // the miss was recorded from the first opener's end, and the opener
        // that closes starts before that position only if it contains the
        // first one, which the scan takes as the match.
        let late = r#"<ul class="navbar">a<ul class="navbar">b</ul>c"#;
        assert_eq!(strip_class_containers(late), " c");
        // The second pass has the same memo: an unclosed policy container
        // is skipped once, and the one that closes is still found.
        let page = format!(
            r#"<div class="policy">lost<div id="legal">{}</div>"#,
            "privacy words ".repeat(200)
        );
        let (_, text) = extract_policy_text_from_html(&page, "t").unwrap();
        assert!(text.starts_with("lost\nprivacy words"), "{text}");
    }

    #[test]
    fn words_and_topics() {
        assert_eq!(count_words(""), 0);
        assert_eq!(count_words("  a\u{a0}b\n c "), 3);
        assert_eq!(count_policy_topic_hits("We collect data and share it."), 2);
        assert_eq!(count_policy_topic_hits("lorem ipsum"), 0);
    }
}
