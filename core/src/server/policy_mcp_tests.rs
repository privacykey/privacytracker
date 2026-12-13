//! Replays `core/tests/fixtures/policy-mcp-cases.json`.
//!
//! Each case runs as the axum wrapper runs it: the guard and the 409 of a
//! route whose setting is off through `precheck`, the body read under the
//! route's cap, then `perform`, against a database seeded with the case's
//! setup, with the clock frozen and ids and prompt nonces counted as the
//! oracle counts them. A case that repeats keeps one rate limiter across
//! its requests. Compared: the response on the wire, the write stream with
//! its transaction markers, and five tables.
use super::{
    body::{read_json, BodyOutcome},
    policy_store_tests::{compare, runtime, seeded, statements, Utc},
    ratelimit::RateLimiter,
    writes::{self, precheck, WriteRequest},
};
use crate::scrape::{
    persist::Writer,
    persist_tests::{dump, CountingIds},
};
use axum::{
    body::Body,
    http::{HeaderMap, HeaderName, HeaderValue, Method},
};
use serde_json::{json, Value};

const TABLES: [&str; 5] = [
    "privacy_policy_analyses",
    "activity_log",
    "app_settings",
    "audit_log",
    "apps",
];

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../tests/fixtures/policy-mcp-cases.json")).unwrap()
}

/// The response as the oracle recorded it.
fn wire(rt: &tokio::runtime::Runtime, response: axum::response::Response) -> Value {
    let status = response.status().as_u16();
    let header = |name: &str| {
        response
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map_or(Value::Null, |v| json!(v))
    };
    let kind = header("content-type");
    let retry_after = header("retry-after");
    let bytes = rt
        .block_on(axum::body::to_bytes(response.into_body(), usize::MAX))
        .unwrap();
    json!({
        "status": status,
        "type": kind,
        "retryAfter": retry_after,
        "body": String::from_utf8_lossy(&bytes),
    })
}

#[test]
fn policy_mcp_routes_match_node_wire_stream_and_rows() {
    let _env = Utc::new();
    let fixture = fixture();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() >= 120, "fixture has {} cases", cases.len());
    let rt = runtime();
    let mut failures: Vec<String> = vec![];
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let route = case["route"].as_str().unwrap();
        let method = Method::from_bytes(case["method"].as_str().unwrap().as_bytes()).unwrap();
        let spec = writes::lookup(route, &method)
            .unwrap_or_else(|| panic!("{name}: no route {method} {route}"));
        let path = case["path"].as_str().unwrap();
        let query: Vec<(String, String)> = path
            .split_once('?')
            .map(|(_, q)| {
                url::form_urlencoded::parse(q.as_bytes())
                    .into_owned()
                    .collect()
            })
            .unwrap_or_default();
        let conn = seeded(&case["setup"]);
        let now = case["now"].as_i64().unwrap();
        let mut headers = HeaderMap::new();
        for (k, v) in case["headers"].as_object().unwrap() {
            headers.insert(
                HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v.as_str().unwrap()).unwrap(),
            );
        }
        let limiter = RateLimiter::new();
        let mut ids = CountingIds {
            prefix: "00000000-0000-4000-8000-",
            next: 0,
        };
        let mut stream = vec![];
        let mut last = Value::Null;
        for _ in 0..case["repeat"].as_u64().unwrap() {
            let mut w = Writer::new(&conn, Some(&mut stream));
            let response = match precheck(&mut w, &mut ids, &limiter, &headers, spec, None, now) {
                Err(refused) => refused,
                Ok(actor) => {
                    let body = match spec.body_limit {
                        Some(limit) => {
                            let raw = case["body"]
                                .as_str()
                                .map_or_else(Body::empty, |b| Body::from(b.to_string()));
                            rt.block_on(read_json(&headers, raw, limit))
                        }
                        None => BodyOutcome::Empty,
                    };
                    writes::perform(
                        &mut w,
                        &mut ids,
                        WriteRequest {
                            spec,
                            param: None,
                            query: &query,
                            body,
                            headers: &headers,
                            state: None,
                        },
                        &actor,
                        now,
                    )
                }
            };
            last = wire(&rt, response);
        }
        // A throw is Next's bare 500; the message is Node's alone.
        let mut expected = case["expected"].clone();
        expected.as_object_mut().unwrap().remove("thrown");
        let mut wrong = vec![];
        compare(&mut wrong, "wire", &expected, &last);
        compare(&mut wrong, "stream", &case["stream"], &statements(&stream));
        compare(&mut wrong, "rows", &case["rows"], &dump(&conn, &TABLES));
        if !wrong.is_empty() {
            failures.push(format!("{name}\n{}", wrong.join("\n")));
        }
    }
    assert!(
        failures.is_empty(),
        "{} MCP-summary parity failures:\n{}",
        failures.len(),
        failures.join("\n\n")
    );
}
