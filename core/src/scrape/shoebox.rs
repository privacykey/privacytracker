//! `extractFromShoebox`: Apple's pre-redesign Ember/FastBoot cache, which
//! every Wayback capture from 2021 until November 2025 depends on. One
//! try/catch wraps the whole walk, so the single throw inside it — a
//! candidate whose JSON is `null` — ends the extraction with nothing.
use super::js::{js_regex, truthy};
use crate::jsstr::js_object_key_order;
use regex::Regex;
use serde::de::{self, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::{json, Map, Value};
use std::{borrow::Cow, fmt, sync::OnceLock};

fn script_open_pattern() -> &'static Regex {
    static P: OnceLock<Regex> = OnceLock::new();
    P.get_or_init(|| {
        js_regex(
            r#"(?i)<script[^>]*(?-u:\b)type="fastboot/shoebox"[^>]*(?-u:\b)id="(shoebox-[^"]*)"[^>]*>"#,
        )
    })
}

fn script_close_pattern() -> &'static Regex {
    static P: OnceLock<Regex> = OnceLock::new();
    P.get_or_init(|| js_regex(r"(?i)</script(?-u:\b)[^>]*>"))
}

fn id_pattern() -> &'static Regex {
    static P: OnceLock<Regex> = OnceLock::new();
    P.get_or_init(|| Regex::new("(?i)media-api|apps|ember-data").expect("static regex"))
}

/// Ember writes the shoebox body HTML-escaped; single-pass decoder matching
/// Node's six entity replacements (`&quot;`, `&#x27;`, `&#39;`, `&lt;`, `&gt;`, `&amp;`).
/// Because `&` is only emitted by `&amp;` (last in Node's chain), no earlier replacement
/// can create a new entity for a later pass, so one pass is byte-for-byte identical.
fn decode(body: &str) -> Cow<'_, str> {
    if !body.contains('&') {
        return Cow::Borrowed(body);
    }
    let bytes = body.as_bytes();
    let mut out = String::with_capacity(body.len());
    let mut last = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            let rest = &body[i..];
            let replacement = if rest.starts_with("&quot;") {
                Some((6, '"'))
            } else if rest.starts_with("&#x27;") {
                Some((6, '\''))
            } else if rest.starts_with("&#39;") {
                Some((5, '\''))
            } else if rest.starts_with("&lt;") {
                Some((4, '<'))
            } else if rest.starts_with("&gt;") {
                Some((4, '>'))
            } else if rest.starts_with("&amp;") {
                Some((5, '&'))
            } else {
                None
            };
            if let Some((len, ch)) = replacement {
                out.push_str(&body[last..i]);
                out.push(ch);
                i += len;
                last = i;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&body[last..]);
    Cow::Owned(out)
}

/// Selective streaming parser for an inner shoebox JSON string: keeps only
/// `d[0].attributes.privacy` and `data.attributes.privacy`, skipping all
/// other fields (editorial, screenshots, reviews, etc.) with `IgnoredAny`.
fn parse_shoebox_entry(raw: &str) -> Result<Value, ()> {
    struct AttrSeed;
    impl<'de> de::DeserializeSeed<'de> for AttrSeed {
        type Value = Value;
        fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
            struct AttrVisitor;
            impl<'de> Visitor<'de> for AttrVisitor {
                type Value = Value;
                fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                    f.write_str("attributes object")
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
                    let mut out = Map::new();
                    while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                        if key == "privacy" {
                            out.insert("privacy".into(), map.next_value::<Value>()?);
                        } else {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                    Ok(Value::Object(out))
                }
                fn visit_bool<E>(self, _: bool) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_i64<E>(self, _: i64) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_u64<E>(self, _: u64) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_f64<E>(self, _: f64) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_str<E>(self, _: &str) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_unit<E>(self) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                    Ok(Value::Null)
                }
            }
            deserializer.deserialize_any(AttrVisitor)
        }
    }
    struct RecordSeed;
    impl<'de> de::DeserializeSeed<'de> for RecordSeed {
        type Value = Value;
        fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
            struct RecordVisitor;
            impl<'de> Visitor<'de> for RecordVisitor {
                type Value = Value;
                fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                    f.write_str("record object")
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
                    let mut out = Map::new();
                    while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                        if key == "attributes" {
                            out.insert("attributes".into(), map.next_value_seed(AttrSeed)?);
                        } else {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                    Ok(Value::Object(out))
                }
                fn visit_bool<E>(self, _: bool) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_i64<E>(self, _: i64) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_u64<E>(self, _: u64) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_f64<E>(self, _: f64) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_str<E>(self, _: &str) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_unit<E>(self) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                    Ok(Value::Null)
                }
            }
            deserializer.deserialize_any(RecordVisitor)
        }
    }
    struct FirstRecordArraySeed;
    impl<'de> de::DeserializeSeed<'de> for FirstRecordArraySeed {
        type Value = Value;
        fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
            struct ArrVisitor;
            impl<'de> Visitor<'de> for ArrVisitor {
                type Value = Value;
                fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                    f.write_str("d array")
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
                    let mut out = Vec::new();
                    if let Some(first) = seq.next_element_seed(RecordSeed)? {
                        out.push(first);
                        while seq.next_element::<IgnoredAny>()?.is_some() {}
                    }
                    Ok(Value::Array(out))
                }
                fn visit_bool<E>(self, _: bool) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_i64<E>(self, _: i64) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_u64<E>(self, _: u64) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_f64<E>(self, _: f64) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_str<E>(self, _: &str) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_unit<E>(self) -> Result<Value, E> { Ok(Value::Null) }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
                    while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                    Ok(Value::Null)
                }
            }
            deserializer.deserialize_any(ArrVisitor)
        }
    }
    struct EntryVisitor;
    impl<'de> Visitor<'de> for EntryVisitor {
        type Value = Value;
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("shoebox entry")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
            let mut out = Map::new();
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key == "d" {
                    out.insert("d".into(), map.next_value_seed(FirstRecordArraySeed)?);
                } else if key == "data" {
                    out.insert("data".into(), map.next_value_seed(RecordSeed)?);
                } else {
                    let _: IgnoredAny = map.next_value()?;
                }
            }
            Ok(Value::Object(out))
        }
        fn visit_bool<E>(self, _: bool) -> Result<Value, E> { Ok(Value::Null) }
        fn visit_i64<E>(self, _: i64) -> Result<Value, E> { Ok(Value::Null) }
        fn visit_u64<E>(self, _: u64) -> Result<Value, E> { Ok(Value::Null) }
        fn visit_f64<E>(self, _: f64) -> Result<Value, E> { Ok(Value::Null) }
        fn visit_str<E>(self, _: &str) -> Result<Value, E> { Ok(Value::Null) }
        fn visit_unit<E>(self) -> Result<Value, E> { Ok(Value::Null) }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(Value::Null)
        }
    }
    let mut de = serde_json::Deserializer::from_str(raw);
    let val = de.deserialize_any(EntryVisitor).map_err(|_| ())?;
    de.end().map_err(|_| ())?;
    Ok(val)
}

/// Privacy items in the modern item shape (`identifier`, `title`,
/// `categories`), or empty.
pub fn extract(html: &str) -> Vec<Value> {
    if !html.contains("shoebox-") && !html.contains("SHOEBOX-") {
        // Fast ASCII check; only skip if neither common casing nor case-insensitive match exists.
        if !html.as_bytes().windows(8).any(|w| w.eq_ignore_ascii_case(b"shoebox-")) {
            return vec![];
        }
    }
    let open_re = script_open_pattern();
    let close_re = script_close_pattern();
    let id_re = id_pattern();
    let mut candidates: Vec<&str> = Vec::new();
    let mut pos = 0;
    while let Some(caps) = open_re.captures_at(html, pos) {
        let open = caps.get(0).unwrap();
        let Some(close) = close_re.find_at(html, open.end()) else {
            break;
        };
        if id_re.is_match(&caps[1]) {
            candidates.push(&html[open.end()..close.start()]);
        }
        pos = close.end();
    }
    for body in candidates {
        let Ok(outer) = serde_json::from_str::<Value>(&decode(body)) else {
            continue;
        };
        // `Object.values(outer)`: an object's values in JavaScript key order,
        // an array's elements, a string's characters — and a throw on null.
        let values: Vec<Value> = match outer {
            Value::Object(mut map) => {
                let keys: Vec<String> = js_object_key_order(map.keys().map(String::as_str))
                    .into_iter()
                    .map(str::to_string)
                    .collect();
                keys.into_iter()
                    .filter_map(|k| map.remove(&k))
                    .collect()
            }
            Value::Array(items) => items,
            Value::String(s) => s.chars().map(|c| Value::String(c.to_string())).collect(),
            Value::Null => return vec![],
            _ => vec![],
        };
        for value in values {
            let entry = match value {
                Value::String(s) => match parse_shoebox_entry(&s) {
                    Ok(parsed) => parsed,
                    Err(()) => continue,
                },
                other => other,
            };
            let record = match &entry["d"] {
                Value::Array(d) if !d.is_empty() => &d[0],
                _ => &entry["data"],
            };
            let Value::Array(types) = &record["attributes"]["privacy"]["privacyTypes"] else {
                continue;
            };
            if types.is_empty() {
                continue;
            }
            return types
                .iter()
                .filter(|t| truthy(t) && t["identifier"].is_string())
                .map(|t| {
                    let identifier = t["identifier"].clone();
                    let title = match (&t["privacyType"], &t["title"]) {
                        (Value::String(s), _) | (_, Value::String(s)) => Value::String(s.clone()),
                        _ => identifier.clone(),
                    };
                    let categories: Vec<Value> = match &t["dataCategories"] {
                        Value::Array(list) => list
                            .iter()
                            .filter(|c| truthy(c) && c["identifier"].is_string())
                            .map(|c| {
                                let id = c["identifier"].clone();
                                let name = match (&c["dataCategory"], &c["title"]) {
                                    (Value::String(s), _) | (_, Value::String(s)) => {
                                        Value::String(s.clone())
                                    }
                                    _ => id.clone(),
                                };
                                json!({"identifier": id, "title": name})
                            })
                            .collect(),
                        _ => vec![],
                    };
                    json!({"identifier": identifier, "title": title, "categories": categories})
                })
                .collect();
        }
    }
    vec![]
}
