//! Policy summaries written by the user's MCP client, from
//! `lib/policy-mcp.ts` and the six handlers under `app/api/policy/mcp/`.
//!
//! - `GET`/`PUT /api/policy/mcp`: whether the setting is on, how many
//!   captures are owed a summary, and the instructions' version.
//! - `GET /api/policy/mcp/queue`: those captures, a page at a time.
//! - `GET /api/policy/mcp/instructions`: the system prompt, the
//!   direct-summary task without the app and the policy, and the schema.
//! - `GET /api/policy/mcp/source`: one 40,000-unit page of a capture's
//!   text inside an untrusted-data block.
//! - `POST /api/policy/mcp/summary`: the client's summary, checked by a
//!   strict validator before the lenient normaliser, and stored through
//!   `persist_ready_summary`, the provider path's own write, as
//!   `mcp:<model>`.
//!
//! Every route but the first answers 409 while the setting is off, before
//! it reads a body (`precheck`). Gated by
//! `core/tests/fixtures/policy-mcp-cases.json`, which `policy_mcp_tests.rs`
//! replays.
#![allow(clippy::result_large_err)] // `Err` is the response the route returns.
use super::{
    activity_log::record_activity_named,
    body::{body_error_response, BodyOutcome},
    json::json_response,
    policy::normalize_policy_summary,
    policy_store::{col, read_row},
    policy_summary::persist_ready_summary,
    settings::get_setting_with,
    writes::{js_entries, Cx, RouteSpec, WriteRequest},
};
use crate::{
    jsstr::{js_length, js_trim},
    policy::prompts::{
        build_task_prompt, final_summary_schema, wrap_untrusted, POLICY_LENS_KEYS,
        POLICY_SYSTEM_PROMPT,
    },
    scrape::{
        js::truthy,
        persist::{Ids, Writer},
    },
};
use axum::{
    body::Body,
    http::{Method, StatusCode},
    response::Response,
};
use rusqlite::{types::Value as Sql, Connection};
use serde_json::{json, Map, Value};

/// `POLICY_MCP_SETTING_KEY`.
pub(super) const POLICY_MCP_SETTING_KEY: &str = "policy_mcp_submissions_enabled";
/// `POLICY_MCP_WAITING_ERROR`.
pub(super) const POLICY_MCP_WAITING_ERROR: &str =
    "Waiting for your MCP client to summarise this policy.";
const MODEL_PREFIX: &str = "mcp:";
const PAGE_CHARS: usize = 40_000;
const INSTRUCTIONS_REVISION: &str = "1";
pub(super) const SUMMARY_BODY_LIMIT: usize = 64 * 1024;
pub(super) const TOGGLE_BODY_LIMIT: usize = 1024;
const QUEUE_DEFAULT_LIMIT: u64 = 5;
const QUEUE_MAX_LIMIT: u64 = 25;
const MAX_SUMMARY_ERRORS: usize = 20;
const OVERVIEW_MAX: usize = 2000;
const HIGHLIGHT_MAX: usize = 500;
const LENS_SUMMARY_MAX: usize = 1000;
const SAFETY_PARAGRAPH_MAX: usize = 2000;
const SAFETY_CONCERN_MAX: usize = 500;
const RATINGS: [&str; 4] = ["favorable", "mixed", "concerning", "unclear"];

pub(super) const STATUS: &str = "/api/policy/mcp";
pub(super) const QUEUE: &str = "/api/policy/mcp/queue";
pub(super) const INSTRUCTIONS: &str = "/api/policy/mcp/instructions";
pub(super) const SOURCE: &str = "/api/policy/mcp/source";
pub(super) const SUMMARY: &str = "/api/policy/mcp/summary";

/// `ELIGIBLE_WHERE`: the captures `canSummariseStoredPolicy` accepts
/// unforced, with text and a hash, and no run in progress.
const ELIGIBLE_WHERE: &str = "a.status IN ('source_ready', 'needs_ai_config', 'analysis_error')\n     AND (a.model IS NULL OR a.model != 'imported')\n     AND a.source_text IS NOT NULL AND a.source_text != ''\n     AND a.content_hash IS NOT NULL AND a.content_hash != ''\n     AND (a.run_status IS NULL OR a.run_status != 'running')";

pub(super) fn handles(spec: &RouteSpec) -> bool {
    [STATUS, QUEUE, INSTRUCTIONS, SOURCE, SUMMARY].contains(&spec.path)
}

fn answer(status: StatusCode, body: Value) -> Response {
    json_response(status, &body)
}

fn refuse(status: StatusCode, code: &str, error: &str) -> Response {
    answer(status, json!({ "error": error, "code": code }))
}

/// `policyMcpInvalidRequest`.
fn invalid_request(error: &str) -> Response {
    refuse(StatusCode::BAD_REQUEST, "invalid_request", error)
}

/// A thrown handler: Next answers 500 with no body.
fn uncaught(e: impl std::fmt::Display) -> Response {
    super::diag::log_error(format!("[policy-mcp] {e}"));
    Response::builder()
        .status(StatusCode::INTERNAL_SERVER_ERROR)
        .body(Body::empty())
        .unwrap()
}

fn is_enabled(conn: &Connection) -> rusqlite::Result<bool> {
    Ok(get_setting_with(conn, POLICY_MCP_SETTING_KEY, "false")? == "true")
}

/// The 409 every route but `/api/policy/mcp` answers while the setting is
/// off, ahead of its body read.
pub(super) fn precheck(conn: &Connection, spec: &RouteSpec) -> Result<(), Response> {
    if spec.path == STATUS {
        return Ok(());
    }
    match is_enabled(conn) {
        Ok(true) => Ok(()),
        Ok(false) => Err(refuse(
            StatusCode::CONFLICT,
            "mcp_submissions_disabled",
            "Summarising with an MCP client is turned off. Turn it on in Settings → AI summaries.",
        )),
        Err(e) => Err(uncaught(e)),
    }
}

/// `getActiveFocus().audience`: the stored value, `self` when unset.
fn active_audience(conn: &Connection) -> rusqlite::Result<String> {
    let stored = get_setting_with(conn, "flag.focus.audience", "")?;
    Ok(if stored.is_empty() {
        "self".to_string()
    } else {
        stored
    })
}

fn instructions_version(audience: &str) -> String {
    format!("{INSTRUCTIONS_REVISION}-{audience}")
}

fn count_waiting(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row(
        &format!(
            "SELECT COUNT(*) AS n\n         FROM privacy_policy_analyses a\n         JOIN apps p ON p.id = a.app_id\n        WHERE {ELIGIBLE_WHERE}"
        ),
        [],
        |r| r.get(0),
    )
}

/// The query's first value for `name`, as `searchParams.get` reads it.
fn param<'q>(query: &'q [(String, String)], name: &str) -> Option<&'q str> {
    query
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.as_str())
}

/// `intParam`: the fallback when absent, `None` when present but not a
/// whole number from `min` to `max`.
fn int_param(
    query: &[(String, String)],
    name: &str,
    fallback: u64,
    min: u64,
    max: u64,
) -> Option<u64> {
    let Some(raw) = param(query, name) else {
        return Some(fallback);
    };
    if !(1..=9).contains(&raw.len()) || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let value: u64 = raw.parse().ok()?;
    (min..=max).contains(&value).then_some(value)
}

fn is_token(s: &str, max: usize, allowed: impl Fn(u8) -> bool) -> bool {
    (1..=max).contains(&s.len()) && s.bytes().all(allowed)
}

/// `/^\d{1,20}$/`.
fn is_app_id(s: &str) -> bool {
    is_token(s, 20, |b| b.is_ascii_digit())
}

/// `/^[A-Za-z0-9]{1,128}$/`.
fn is_content_hash(s: &str) -> bool {
    is_token(s, 128, |b| b.is_ascii_alphanumeric())
}

/// `/^[A-Za-z0-9._:/-]{1,80}$/`.
fn is_model(s: &str) -> bool {
    is_token(s, 80, |b| {
        b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'/' | b'-')
    })
}

/// `policyPageBounds`, over UTF-16 code units: 40,000-unit pages, each
/// ending one unit early where a cut would split a surrogate pair.
fn page_bounds(units: &[u16]) -> Vec<(usize, usize)> {
    let mut bounds = Vec::new();
    let mut start = 0;
    while start < units.len() {
        let mut end = (start + PAGE_CHARS).min(units.len());
        if end < units.len() && (0xD800..=0xDBFF).contains(&units[end - 1]) {
            end -= 1;
        }
        bounds.push((start, end));
        start = end;
    }
    bounds
}

pub(super) fn perform(cx: &mut Cx<'_, '_>, req: WriteRequest<'_>) -> Response {
    let conn = cx.w.conn;
    let outcome = match (req.spec.path, &req.spec.method) {
        (STATUS, &Method::GET) => describe(conn)
            .map(|body| answer(StatusCode::OK, body))
            .map_err(|e| e.to_string()),
        (STATUS, &Method::PUT) => match read_body(req.body) {
            Ok(body) => set_enabled(cx.w, &body),
            Err(response) => return response,
        },
        (QUEUE, _) => queue(conn, req.query),
        (INSTRUCTIONS, _) => instructions(conn),
        (SOURCE, _) => source(conn, req.query, cx.ids),
        (SUMMARY, _) => match read_body(req.body) {
            Ok(body) => submit(cx.w, cx.ids, cx.now, &body),
            Err(response) => return response,
        },
        _ => return uncaught("unrouted"),
    };
    outcome.unwrap_or_else(uncaught)
}

/// The route's `readBoundedJson` and its catch: the 413 and 408 shared,
/// anything else a 400 in the reader's words.
fn read_body(outcome: BodyOutcome) -> Result<Value, Response> {
    if let Some(response) = body_error_response(&outcome) {
        return Err(response);
    }
    match outcome {
        BodyOutcome::Json(value) => Ok(value),
        BodyOutcome::Empty => Err(invalid_request("Request body is empty")),
        _ => Err(invalid_request("Invalid JSON body")),
    }
}

/// `describePolicyMcp`.
fn describe(conn: &Connection) -> rusqlite::Result<Value> {
    Ok(json!({
        "enabled": is_enabled(conn)?,
        "waiting": count_waiting(conn)?,
        "instructionsVersion": instructions_version(&active_audience(conn)?),
    }))
}

/// `setPolicyMcpEnabled`.
fn set_enabled(w: &mut Writer<'_>, body: &Value) -> Result<Response, String> {
    let Some(enabled) = body
        .as_object()
        .and_then(|o| o.get("enabled"))
        .and_then(Value::as_bool)
    else {
        return Ok(invalid_request("enabled must be true or false"));
    };
    w.run(
        "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
        vec![
            json!(POLICY_MCP_SETTING_KEY),
            json!(if enabled { "true" } else { "false" }),
        ],
    )?;
    let body = describe(w.conn).map_err(|e| e.to_string())?;
    Ok(answer(StatusCode::OK, body))
}

/// `listPolicyMcpQueue`.
fn queue(conn: &Connection, query: &[(String, String)]) -> Result<Response, String> {
    let Some(limit) = int_param(query, "limit", QUEUE_DEFAULT_LIMIT, 1, QUEUE_MAX_LIMIT) else {
        return Ok(invalid_request(&format!(
            "limit must be a whole number from 1 to {QUEUE_MAX_LIMIT}"
        )));
    };
    let Some(offset) = int_param(query, "offset", 0, 0, 999_999_999) else {
        return Ok(invalid_request("offset must be a whole number from 0"));
    };
    let rows = super::stats::query(
        conn,
        &format!(
            "SELECT a.app_id AS appId, p.name AS name, p.developer AS developer,\n              a.policy_url AS policyUrl, a.content_hash AS contentHash,\n              a.source_text AS sourceText\n         FROM privacy_policy_analyses a\n         JOIN apps p ON p.id = a.app_id\n        WHERE {ELIGIBLE_WHERE}\n        ORDER BY a.updated_at ASC, a.app_id ASC\n        LIMIT ? OFFSET ?"
        ),
        &[Sql::Integer(limit as i64), Sql::Integer(offset as i64)],
    )
    .map_err(|e| e.to_string())?;
    let items: Vec<Value> = rows
        .iter()
        .map(|row| {
            let text = row["sourceText"].as_str().unwrap_or_default();
            let units: Vec<u16> = text.encode_utf16().collect();
            json!({
                "appId": row["appId"],
                "name": row["name"],
                "developer": row["developer"],
                "policyUrl": row["policyUrl"],
                "contentHash": row["contentHash"],
                "charCount": units.len(),
                "pageCount": page_bounds(&units).len(),
            })
        })
        .collect();
    let total = count_waiting(conn).map_err(|e| e.to_string())?;
    Ok(answer(
        StatusCode::OK,
        json!({ "items": items, "total": total, "limit": limit, "offset": offset }),
    ))
}

/// `describePolicyMcpInstructions`.
fn instructions(conn: &Connection) -> Result<Response, String> {
    let audience = active_audience(conn).map_err(|e| e.to_string())?;
    let guardian = audience == "guardian";
    Ok(answer(
        StatusCode::OK,
        json!({
            "version": instructions_version(&audience),
            "audience": audience,
            "systemPrompt": POLICY_SYSTEM_PROMPT,
            "taskPrompt": build_task_prompt(guardian),
            "schema": final_summary_schema(guardian),
        }),
    ))
}

fn stale_content_hash() -> Response {
    refuse(
        StatusCode::CONFLICT,
        "stale_content_hash",
        "The policy text changed since the queue listed it. Fetch the queue again.",
    )
}

/// `readPolicyMcpSource`.
fn source(
    conn: &Connection,
    query: &[(String, String)],
    ids: &mut dyn Ids,
) -> Result<Response, String> {
    let app_id = param(query, "appId").unwrap_or("");
    if !is_app_id(app_id) {
        return Ok(invalid_request("appId must be a numeric App Store id"));
    }
    let content_hash = param(query, "contentHash").unwrap_or("");
    if !is_content_hash(content_hash) {
        return Ok(invalid_request(
            "contentHash must be the hash the queue listed",
        ));
    }
    let Some(page) = int_param(query, "page", 1, 1, 999_999_999) else {
        return Ok(invalid_request("page must be a whole number from 1"));
    };
    let row = read_row(conn, app_id)?;
    let text = col(row.as_ref(), "source_text");
    let text = text.as_str().unwrap_or_default();
    if row.is_none() || text.is_empty() {
        return Ok(refuse(
            StatusCode::NOT_FOUND,
            "not_found",
            "No stored policy text for this app",
        ));
    }
    if col(row.as_ref(), "content_hash").as_str() != Some(content_hash) {
        return Ok(stale_content_hash());
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let bounds = page_bounds(&units);
    let page = page as usize;
    if page > bounds.len() {
        return Ok(invalid_request(&format!(
            "page must be from 1 to {} for this policy",
            bounds.len()
        )));
    }
    let (start, end) = bounds[page - 1];
    let slice = String::from_utf16_lossy(&units[start..end]);
    Ok(answer(
        StatusCode::OK,
        json!({
            "appId": app_id,
            "contentHash": content_hash,
            "page": page,
            "pageCount": bounds.len(),
            "charCount": units.len(),
            "text": wrap_untrusted("POLICY_TEXT", &slice, &ids.nonce()),
        }),
    ))
}

/// `checkText`: a non-empty string once trimmed, at most `max` units long.
fn check_text(errors: &mut Vec<String>, value: Option<&Value>, path: &str, max: usize) {
    match value.and_then(Value::as_str).map(js_trim) {
        None | Some("") => errors.push(format!("{path} must be a non-empty string")),
        Some(trimmed) if js_length(trimmed) > max => {
            errors.push(format!("{path} must be at most {max} characters"));
        }
        Some(_) => {}
    }
}

fn check_keys(errors: &mut Vec<String>, value: &Map<String, Value>, allowed: &[&str], path: &str) {
    for (key, _) in js_entries(value) {
        if !allowed.contains(&key.as_str()) {
            errors.push(format!("{path} has an unknown key: {key}"));
        }
    }
}

/// `validatePolicyMcpSummary`: every problem, in Node's order, at most
/// twenty; empty when the summary is acceptable.
pub(super) fn validate_summary(input: Option<&Value>, guardian: bool) -> Vec<String> {
    let Some(input) = input.and_then(Value::as_object) else {
        return vec!["summary must be an object".to_string()];
    };
    let mut errors = Vec::new();
    let allowed: &[&str] = if guardian {
        &["overview", "highlights", "lenses", "safetySummary"]
    } else {
        &["overview", "highlights", "lenses"]
    };
    check_keys(&mut errors, input, allowed, "summary");

    check_text(&mut errors, input.get("overview"), "overview", OVERVIEW_MAX);

    match input.get("highlights").and_then(Value::as_array) {
        Some(highlights) => {
            if !(3..=5).contains(&highlights.len()) {
                errors.push("highlights must have 3 to 5 items".to_string());
            }
            for (index, item) in highlights.iter().enumerate() {
                check_text(
                    &mut errors,
                    Some(item),
                    &format!("highlights[{index}]"),
                    HIGHLIGHT_MAX,
                );
            }
        }
        None => errors.push("highlights must be an array of 3 to 5 strings".to_string()),
    }

    let lens_count = POLICY_LENS_KEYS.len();
    match input.get("lenses").and_then(Value::as_array) {
        Some(lenses) => {
            if lenses.len() != lens_count {
                errors.push(format!("lenses must have exactly {lens_count} items"));
            }
            let mut seen: Vec<&str> = Vec::new();
            for (index, lens) in lenses.iter().enumerate() {
                let path = format!("lenses[{index}]");
                let Some(lens) = lens.as_object() else {
                    errors.push(format!("{path} must be an object"));
                    continue;
                };
                check_keys(&mut errors, lens, &["key", "rating", "summary"], &path);
                match lens.get("key").and_then(Value::as_str) {
                    Some(key) if POLICY_LENS_KEYS.contains(&key) => {
                        if seen.contains(&key) {
                            errors.push(format!("{path}.key repeats {key}"));
                        } else {
                            seen.push(key);
                        }
                    }
                    _ => errors.push(format!(
                        "{path}.key must be one of: {}",
                        POLICY_LENS_KEYS.join(", ")
                    )),
                }
                if !lens
                    .get("rating")
                    .and_then(Value::as_str)
                    .is_some_and(|r| RATINGS.contains(&r))
                {
                    errors.push(format!(
                        "{path}.rating must be one of: {}",
                        RATINGS.join(", ")
                    ));
                }
                check_text(
                    &mut errors,
                    lens.get("summary"),
                    &format!("{path}.summary"),
                    LENS_SUMMARY_MAX,
                );
            }
            for key in POLICY_LENS_KEYS {
                if !seen.contains(&key) {
                    errors.push(format!("lenses is missing {key}"));
                }
            }
        }
        None => errors.push(format!("lenses must be an array of {lens_count} objects")),
    }

    if guardian {
        match input.get("safetySummary") {
            None => errors.push("safetySummary is required".to_string()),
            Some(Value::Object(safety)) => {
                check_keys(
                    &mut errors,
                    safety,
                    &["paragraph", "concerns"],
                    "safetySummary",
                );
                check_text(
                    &mut errors,
                    safety.get("paragraph"),
                    "safetySummary.paragraph",
                    SAFETY_PARAGRAPH_MAX,
                );
                match safety.get("concerns").and_then(Value::as_array) {
                    Some(concerns) => {
                        if concerns.len() > 5 {
                            errors.push(
                                "safetySummary.concerns must have at most 5 items".to_string(),
                            );
                        }
                        for (index, item) in concerns.iter().enumerate() {
                            check_text(
                                &mut errors,
                                Some(item),
                                &format!("safetySummary.concerns[{index}]"),
                                SAFETY_CONCERN_MAX,
                            );
                        }
                    }
                    None => errors.push(
                        "safetySummary.concerns must be an array of up to 5 strings".to_string(),
                    ),
                }
            }
            Some(_) => errors.push("safetySummary must be an object".to_string()),
        }
    }
    errors.truncate(MAX_SUMMARY_ERRORS);
    errors
}

/// `awaitingSummary`: what the queue lists, but for a run in progress.
fn awaiting_summary(row: &Value) -> bool {
    let status = row.get("status").and_then(Value::as_str).unwrap_or("");
    row.get("content_hash").is_some_and(truthy)
        && row.get("model").and_then(Value::as_str) != Some("imported")
        && row.get("source_text").is_some_and(truthy)
        && matches!(
            status,
            "source_ready" | "needs_ai_config" | "analysis_error"
        )
}

/// `submitPolicyMcpSummary`.
fn submit(
    w: &mut Writer<'_>,
    ids: &mut dyn Ids,
    now: i64,
    body: &Value,
) -> Result<Response, String> {
    let Some(body) = body.as_object() else {
        return Ok(invalid_request("The request body must be a JSON object"));
    };
    let Some(app_id) = body
        .get("appId")
        .and_then(Value::as_str)
        .filter(|s| is_app_id(s))
    else {
        return Ok(invalid_request("appId must be a numeric App Store id"));
    };
    let Some(content_hash) = body
        .get("contentHash")
        .and_then(Value::as_str)
        .filter(|s| is_content_hash(s))
    else {
        return Ok(invalid_request(
            "contentHash must be the hash the queue listed",
        ));
    };
    let Some(model) = body
        .get("model")
        .and_then(Value::as_str)
        .filter(|s| is_model(s))
    else {
        return Ok(invalid_request(
            "model must be 1 to 80 letters, digits or . _ : / -",
        ));
    };
    let summary = body.get("summary");
    let guardian = active_audience(w.conn).map_err(|e| e.to_string())? == "guardian";
    let errors = validate_summary(summary, guardian);
    if !errors.is_empty() {
        return Ok(answer(
            StatusCode::BAD_REQUEST,
            json!({
                "error": "The summary does not match the schema.",
                "code": "invalid_summary",
                "errors": errors,
            }),
        ));
    }
    let summary_json = normalize_policy_summary(summary.unwrap_or(&Value::Null)).to_string();
    let stored_model = format!("{MODEL_PREFIX}{model}");

    // The hash check, the eligibility check and the write see one state.
    let tx = w.conn.unchecked_transaction().map_err(|e| e.to_string())?;
    w.mark("BEGIN");
    let decided = store(
        w,
        ids,
        now,
        app_id,
        content_hash,
        model,
        &stored_model,
        summary_json,
    );
    match decided {
        Ok(response) => {
            w.mark("COMMIT");
            tx.commit().map_err(|e| e.to_string())?;
            Ok(response)
        }
        Err(e) => {
            w.mark("ROLLBACK");
            drop(tx);
            Err(e)
        }
    }
}

/// The transaction's body.
#[allow(clippy::too_many_arguments)]
fn store(
    w: &mut Writer<'_>,
    ids: &mut dyn Ids,
    now: i64,
    app_id: &str,
    content_hash: &str,
    model: &str,
    stored_model: &str,
    summary_json: String,
) -> Result<Response, String> {
    let app_name: Option<Option<String>> = w
        .conn
        .query_row("SELECT name FROM apps WHERE id = ?", [app_id], |r| r.get(0))
        .map(Some)
        .or_else(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other.to_string()),
        })?;
    let row = read_row(w.conn, app_id)?;
    let (Some(app_name), Some(row)) = (app_name, row) else {
        return Ok(refuse(
            StatusCode::NOT_FOUND,
            "not_found",
            "No stored policy for this app",
        ));
    };
    if row.get("content_hash").and_then(Value::as_str) != Some(content_hash) {
        return Ok(stale_content_hash());
    }
    let done = |unchanged: bool| {
        answer(
            StatusCode::OK,
            json!({ "ok": true, "appId": app_id, "status": "ready", "unchanged": unchanged }),
        )
    };
    // A retry of a submission that already landed changes nothing.
    if row.get("status").and_then(Value::as_str) == Some("ready")
        && row.get("model").and_then(Value::as_str) == Some(stored_model)
        && row.get("summary_json").and_then(Value::as_str) == Some(summary_json.as_str())
    {
        return Ok(done(true));
    }
    if row.get("run_status").and_then(Value::as_str) == Some("running") {
        return Ok(refuse(
            StatusCode::CONFLICT,
            "run_in_progress",
            "privacytracker is working on this policy. Try again shortly.",
        ));
    }
    if !awaiting_summary(&row) {
        return Ok(refuse(
            StatusCode::CONFLICT,
            "not_awaiting_summary",
            "This policy is not waiting for a summary.",
        ));
    }
    let policy_url = row
        .get("policy_url")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let log_json = json!([{
        "phase": "mcp-summary",
        "at": now,
        "note": format!("Summary submitted by your MCP client ({model})."),
    }])
    .to_string();
    persist_ready_summary(
        w,
        &row,
        app_id,
        &policy_url,
        "direct",
        summary_json,
        stored_model.to_string(),
        now,
        log_json,
    )?;
    record_activity_named(
        w,
        ids,
        now,
        "policy_summary",
        "ok",
        Some(app_id),
        app_name.as_deref(),
        Some("Policy summarised by MCP client"),
        Some(&json!({
            "phase": "mcp",
            "resultStatus": "ready",
            "policyUrl": policy_url,
            "model": stored_model,
        })),
        now,
    );
    Ok(done(false))
}

#[cfg(test)]
mod tests {
    use super::{is_model, page_bounds, validate_summary, PAGE_CHARS};
    use serde_json::json;

    #[test]
    fn pages_lose_nothing_and_never_split_a_surrogate_pair() {
        let text = format!("{}😀{}", "a".repeat(PAGE_CHARS - 1), "b".repeat(10));
        let units: Vec<u16> = text.encode_utf16().collect();
        let bounds = page_bounds(&units);
        assert_eq!(
            bounds,
            vec![(0, PAGE_CHARS - 1), (PAGE_CHARS - 1, units.len())]
        );
        let joined: Vec<u16> = bounds
            .iter()
            .flat_map(|(s, e)| units[*s..*e].iter().copied())
            .collect();
        assert_eq!(joined, units);
        assert!(page_bounds(&[]).is_empty());
        assert_eq!(page_bounds(&vec![97; PAGE_CHARS]).len(), 1);
        assert_eq!(page_bounds(&vec![97; PAGE_CHARS + 1]).len(), 2);
    }

    #[test]
    fn the_model_name_is_a_short_plain_token() {
        assert!(is_model("claude-sonnet-5.5"));
        assert!(is_model("openai/gpt-5:latest"));
        assert!(!is_model(""));
        assert!(!is_model("has space"));
        assert!(!is_model(&"x".repeat(81)));
    }

    #[test]
    fn the_validator_refuses_what_the_normaliser_would_paper_over() {
        assert_eq!(
            validate_summary(Some(&json!([])), false),
            ["summary must be an object"]
        );
        let errors = validate_summary(Some(&json!({})), false);
        assert_eq!(
            errors,
            [
                "overview must be a non-empty string",
                "highlights must be an array of 3 to 5 strings",
                "lenses must be an array of 8 objects",
            ]
        );
        let guardian = validate_summary(Some(&json!({"2": 1, "extra": 1})), true);
        assert_eq!(guardian[0], "summary has an unknown key: 2");
        assert_eq!(guardian[1], "summary has an unknown key: extra");
        assert_eq!(guardian.last().unwrap(), "safetySummary is required");
    }
}
