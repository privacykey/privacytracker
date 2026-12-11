//! The JavaScript semantics the parser leans on, over `serde_json::Value`
//! (which is what `JSON.parse` hands the Node scraper). `Value` indexing
//! already behaves like optional chaining — a missing key, or any index
//! into a non-container, yields `Null` where JavaScript yields
//! `undefined` — so only truthiness, the `.length` read, `[0]`, `for…of`
//! and `String()` need spelling out. `String()` lives in `jsstr`.
use crate::{jsnum::js_number_spelling, jsstr::js_length};
use regex::Regex;
use serde::de::{self, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};
use std::{borrow::Cow, fmt};

/// JavaScript `\s` without the `u` flag: WhiteSpace plus LineTerminator.
pub(crate) const WS: &str = r"[\t\n\x0b\x0c\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
/// JavaScript `.` without the `s` flag: anything but a LineTerminator.
pub(super) const DOT: &str = r"[^\n\r\u{2028}\u{2029}]";

/// Compile a regex written in JavaScript's dialect: `\s` and `[\s\S]` take
/// their JavaScript meanings. Write `.` as [`DOT`] and `\b` as `(?-u:\b)`
/// (ASCII, as JavaScript's is) at the call site — neither is rewritten.
pub(crate) fn js_regex(source: &str) -> Regex {
    debug_assert!(
        !source.contains(r"\."),
        "spell an escaped dot outside js_regex"
    );
    Regex::new(&source.replace(r"[\s\S]", "(?s:.)").replace(r"\s", WS))
        .expect("static JavaScript regex")
}

/// `!!v`.
pub(crate) fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `!!v?.length`: arrays and strings have one, an object has whatever it
/// says, and nothing else has one at all.
pub(super) fn has_length(v: &Value) -> bool {
    match v {
        Value::Array(a) => !a.is_empty(),
        Value::String(s) => js_length(s) > 0,
        Value::Object(o) => o.get("length").is_some_and(truthy),
        _ => false,
    }
}

/// `v?.[i]`: an array element, an object's `"i"` key, or a string's
/// character.
pub(super) fn at(v: &Value, i: usize) -> Value {
    match v {
        Value::Array(a) => a.get(i).cloned().unwrap_or(Value::Null),
        Value::Object(o) => o.get(&i.to_string()).cloned().unwrap_or(Value::Null),
        Value::String(s) => s
            .chars()
            .nth(i)
            .map(|c| Value::String(c.to_string()))
            .unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

/// Zero-clone borrow of `v?.[i]` for array/object containers (returns `&Value::Null`
/// for absent/non-container values; string indexing is not borrowed because callers
/// immediately index named properties like `["data"]`, which yield `Null` on strings).
pub(super) fn at_ref(v: &Value, i: usize) -> &Value {
    static NULL: Value = Value::Null;
    match v {
        Value::Array(a) => a.get(i).unwrap_or(&NULL),
        Value::Object(o) => {
            if i == 0 {
                o.get("0").unwrap_or(&NULL)
            } else {
                o.get(&i.to_string()).unwrap_or(&NULL)
            }
        }
        _ => &NULL,
    }
}

/// What `for (… of v)` walks: array elements, or a string's characters as
/// one-character strings. Anything else throws a `TypeError`; the caller
/// decides whether the Node source catches it.
pub(super) fn iterate(v: &Value) -> Result<Vec<Value>, NotIterable> {
    match v {
        Value::Array(a) => Ok(a.clone()),
        Value::String(s) => Ok(s.chars().map(|c| Value::String(c.to_string())).collect()),
        other => Err(NotIterable(other.clone())),
    }
}

/// The `TypeError` from iterating a non-iterable, spelled as V8 spells it.
#[derive(Debug)]
pub(super) struct NotIterable(Value);

impl NotIterable {
    /// V8's message when the iterated expression is not a plain identifier
    /// (`item.categories ?? []`): the value's type, and for a primitive its
    /// spelling.
    pub(super) fn typed_message(&self) -> String {
        let kind = match &self.0 {
            Value::Number(n) => format!(
                "number {}",
                js_number_spelling(n.as_f64().unwrap_or(f64::NAN))
            ),
            Value::Bool(b) => format!("boolean {b}"),
            Value::Null => "null".to_string(),
            _ => "object".to_string(),
        };
        format!("{kind} is not iterable (cannot read property Symbol(Symbol.iterator))")
    }

    /// V8's message when the iterated expression is a plain identifier.
    pub(super) fn named_message(&self, name: &str) -> String {
        format!("{name} is not iterable")
    }
}

/// Keys inside `data[0].data.shelfMapping` read by the full App Store page parser
/// (`page.rs`, `flags.rs`, `accessibility.rs`, `plan.rs`, `related.rs`).
const FULL_SHELF_KEYS: &[&str] = &[
    "privacyTypes",
    "privacyHeader",
    "inAppPurchases",
    "information",
    "accessibilityHeader",
    "accessibilityFeatures",
    "customersAlsoBoughtAppsCollection",
    "customersAlsoBoughtApps",
    "youMightAlsoLike",
    "youMightAlsoLikeApps",
    "moreByThisDeveloperCollection",
    "moreByThisDeveloper",
    "moreByDeveloper",
];

/// Keys inside `data[0].data.shelfMapping` read by the Wayback archived parser.
const ARCHIVE_SHELF_KEYS: &[&str] = &["privacyTypes", "privacyHeader"];

/// Keys inside `data[0].data` read by the full vs. archived parsers.
const FULL_DATA_KEYS: &[&str] = &["title", "shelfMapping", "additionalAttributes", "pageData"];
const ARCHIVE_DATA_KEYS: &[&str] = &["shelfMapping", "pageData"];

/// Filtered map deserializer: keeps only keys in `allowed` (optionally routing
/// one nested key through a nested seed) and skips every other key with
/// `IgnoredAny` (zero heap allocation). Non-map JSON values deserialize cleanly
/// into their exact `Value` so JavaScript edge cases behave identically.
struct FilteredObjectSeed {
    allowed: &'static [&'static str],
    nested_key: Option<&'static str>,
    nested_allowed: &'static [&'static str],
}

impl<'de> de::DeserializeSeed<'de> for FilteredObjectSeed {
    type Value = Value;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct FilteredVisitor(FilteredObjectSeed);
        impl<'de> Visitor<'de> for FilteredVisitor {
            type Value = Value;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
                Ok(Value::Bool(v))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
                Ok(Value::from(v))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
                Ok(Value::from(v))
            }
            fn visit_f64<E>(self, v: f64) -> Result<Value, E> {
                Ok(serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number))
            }
            fn visit_str<E>(self, v: &str) -> Result<Value, E> {
                Ok(Value::String(v.to_owned()))
            }
            fn visit_string<E>(self, v: String) -> Result<Value, E> {
                Ok(Value::String(v))
            }
            fn visit_unit<E>(self) -> Result<Value, E> {
                Ok(Value::Null)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
                let mut out = Vec::new();
                while let Some(v) = seq.next_element::<Value>()? {
                    out.push(v);
                }
                Ok(Value::Array(out))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
                let mut out = Map::new();
                while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                    if self.0.nested_key == Some(key.as_ref()) {
                        let val = map.next_value_seed(FilteredObjectSeed {
                            allowed: self.0.nested_allowed,
                            nested_key: None,
                            nested_allowed: &[],
                        })?;
                        out.insert(key.into_owned(), val);
                    } else if self.0.allowed.contains(&key.as_ref()) {
                        let val: Value = map.next_value()?;
                        out.insert(key.into_owned(), val);
                    } else {
                        let _: IgnoredAny = map.next_value()?;
                    }
                }
                Ok(Value::Object(out))
            }
        }
        deserializer.deserialize_any(FilteredVisitor(self))
    }
}

/// Deserializes `data[0]` keeping only its `"data"` field (filtered through `data_seed`).
struct FirstItemSeed {
    full_page: bool,
}

impl<'de> de::DeserializeSeed<'de> for FirstItemSeed {
    type Value = Value;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        let data_seed = FilteredObjectSeed {
            allowed: if self.full_page {
                FULL_DATA_KEYS
            } else {
                ARCHIVE_DATA_KEYS
            },
            nested_key: Some("shelfMapping"),
            nested_allowed: if self.full_page {
                FULL_SHELF_KEYS
            } else {
                ARCHIVE_SHELF_KEYS
            },
        };
        struct ItemVisitor {
            data_seed: FilteredObjectSeed,
        }
        impl<'de> Visitor<'de> for ItemVisitor {
            type Value = Value;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
                Ok(Value::Bool(v))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
                Ok(Value::from(v))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
                Ok(Value::from(v))
            }
            fn visit_f64<E>(self, v: f64) -> Result<Value, E> {
                Ok(serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number))
            }
            fn visit_str<E>(self, v: &str) -> Result<Value, E> {
                Ok(Value::String(v.to_owned()))
            }
            fn visit_string<E>(self, v: String) -> Result<Value, E> {
                Ok(Value::String(v))
            }
            fn visit_unit<E>(self) -> Result<Value, E> {
                Ok(Value::Null)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
                let mut out = Vec::new();
                while let Some(v) = seq.next_element::<Value>()? {
                    out.push(v);
                }
                Ok(Value::Array(out))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
                let mut out = Map::new();
                while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                    if key == "data" {
                        let val = map.next_value_seed(FilteredObjectSeed {
                            allowed: self.data_seed.allowed,
                            nested_key: self.data_seed.nested_key,
                            nested_allowed: self.data_seed.nested_allowed,
                        })?;
                        out.insert(key.into_owned(), val);
                    } else {
                        let _: IgnoredAny = map.next_value()?;
                    }
                }
                Ok(Value::Object(out))
            }
        }
        deserializer.deserialize_any(ItemVisitor { data_seed })
    }
}

/// Deserializes the unwrapped `data` array/object keeping only element `0`
/// (skipping `data[1..]` with `IgnoredAny`).
struct DataPayloadSeed {
    full_page: bool,
}

impl<'de> de::DeserializeSeed<'de> for DataPayloadSeed {
    type Value = Value;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        struct PayloadVisitor {
            full_page: bool,
        }
        impl<'de> Visitor<'de> for PayloadVisitor {
            type Value = Value;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
                Ok(Value::Bool(v))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
                Ok(Value::from(v))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
                Ok(Value::from(v))
            }
            fn visit_f64<E>(self, v: f64) -> Result<Value, E> {
                Ok(serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number))
            }
            fn visit_str<E>(self, v: &str) -> Result<Value, E> {
                Ok(Value::String(v.to_owned()))
            }
            fn visit_string<E>(self, v: String) -> Result<Value, E> {
                Ok(Value::String(v))
            }
            fn visit_unit<E>(self) -> Result<Value, E> {
                Ok(Value::Null)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
                let mut out = Vec::new();
                if let Some(first) = seq.next_element_seed(FirstItemSeed {
                    full_page: self.full_page,
                })? {
                    out.push(first);
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                }
                Ok(Value::Array(out))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
                let mut out = Map::new();
                while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                    if key == "0" {
                        let val = map.next_value_seed(FirstItemSeed {
                            full_page: self.full_page,
                        })?;
                        out.insert(key.into_owned(), val);
                    } else {
                        let _: IgnoredAny = map.next_value()?;
                    }
                }
                Ok(Value::Object(out))
            }
        }
        deserializer.deserialize_any(PayloadVisitor {
            full_page: self.full_page,
        })
    }
}

/// Streaming selective parser for `<script id="serialized-server-data">`.
/// Unwraps `Array.isArray(raw) ? raw : (raw.data ?? [])` while skipping all
/// unused App Store shelves (reviews, screenshots, editorial, etc.) with zero
/// heap allocation. Preserves exact `Err` on malformed JSON or `null` root
/// when `reject_null_root` is true (`page.rs`).
pub(super) fn parse_server_data(
    json_str: &str,
    full_page: bool,
    reject_null_root: bool,
) -> Result<Value, ()> {
    struct RootVisitor {
        full_page: bool,
        reject_null_root: bool,
    }
    impl<'de> Visitor<'de> for RootVisitor {
        type Value = Result<Value, ()>;
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("any JSON value")
        }
        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            if self.reject_null_root {
                Ok(Err(()))
            } else {
                Ok(Ok(Value::Array(vec![])))
            }
        }
        fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
            Ok(Ok(Value::Array(vec![])))
        }
        fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
            Ok(Ok(Value::Array(vec![])))
        }
        fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
            Ok(Ok(Value::Array(vec![])))
        }
        fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
            Ok(Ok(Value::Array(vec![])))
        }
        fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
            Ok(Ok(Value::Array(vec![])))
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut out = Vec::new();
            if let Some(first) = seq.next_element_seed(FirstItemSeed {
                full_page: self.full_page,
            })? {
                out.push(first);
                while seq.next_element::<IgnoredAny>()?.is_some() {}
            }
            Ok(Ok(Value::Array(out)))
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut data: Option<Value> = None;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key == "data" {
                    let val = map.next_value_seed(DataPayloadSeed {
                        full_page: self.full_page,
                    })?;
                    data = Some(val);
                } else {
                    let _: IgnoredAny = map.next_value()?;
                }
            }
            Ok(Ok(match data {
                Some(v) if !v.is_null() => v,
                _ => Value::Array(vec![]),
            }))
        }
    }
    let mut de = serde_json::Deserializer::from_str(json_str);
    let inner = de
        .deserialize_any(RootVisitor {
            full_page,
            reject_null_root,
        })
        .map_err(|_| ())?;
    de.end().map_err(|_| ())?;
    inner
}

#[cfg(test)]
mod tests {
    use super::{at, has_length, iterate, truthy};
    use serde_json::json;

    #[test]
    fn javascript_truthiness_and_length() {
        assert!(!truthy(&json!(null)));
        assert!(!truthy(&json!(0)));
        assert!(!truthy(&json!("")));
        assert!(truthy(&json!([])));
        assert!(truthy(&json!({})));
        assert!(has_length(&json!("a")));
        assert!(!has_length(&json!([])));
        assert!(has_length(&json!({"length": "0"})));
        assert!(!has_length(&json!({"length": 0})));
        assert!(!has_length(&json!(5)));
    }

    #[test]
    fn index_and_iteration_follow_javascript() {
        assert_eq!(at(&json!("abc"), 0), json!("a"));
        assert_eq!(at(&json!({"0": 1}), 0), json!(1));
        assert_eq!(at(&json!(5), 0), json!(null));
        assert_eq!(iterate(&json!("ab")).unwrap(), vec![json!("a"), json!("b")]);
        // Every message is from node -e.
        assert_eq!(
            iterate(&json!(5)).unwrap_err().typed_message(),
            "number 5 is not iterable (cannot read property Symbol(Symbol.iterator))"
        );
        assert_eq!(
            iterate(&json!({})).unwrap_err().typed_message(),
            "object is not iterable (cannot read property Symbol(Symbol.iterator))"
        );
        assert_eq!(
            iterate(&json!(true)).unwrap_err().named_message("items"),
            "items is not iterable"
        );
    }
}
