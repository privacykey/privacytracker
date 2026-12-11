//! Stored operational state. Reading it never resumes, heals or starts a job.
use super::{
    settings::get_setting_with,
    stats::{query, text, truthy, Result},
    user_content::{integer, parse},
};
use crate::jsnum::js_number;
use rusqlite::Connection;
use serde::de::{self, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::{json, Map, Value};
use std::{borrow::Cow, fmt};

#[derive(Clone, Copy)]
pub(super) enum Job {
    Wayback,
    Sync,
    Policy,
}

struct Run {
    running: bool,
    mutex_held: bool,
    stale: bool,
    status: String,
    state: Option<Value>,
    summary: Value,
    current_app_name: Value,
}

/// Raw rows fetched under the DB lock for `job_status` / `active_tasks`,
/// allowing JSON parsing to happen after the mutex guard is released.
pub(super) struct RawJob {
    pub(super) raw_state: String,
    pub(super) mutex_held: bool,
}

pub(super) struct RawActiveTasks {
    pub(super) wayback: RawJob,
    pub(super) sync: RawJob,
    pub(super) policy: RawJob,
    pub(super) policy_runs: Vec<Value>,
}

fn job_keys(job: Job) -> (&'static str, &'static str) {
    match job {
        Job::Wayback => ("wayback_bulk_state", "wayback_import_running"),
        Job::Sync => ("sync_bulk_state", "sync_running"),
        Job::Policy => ("policy_bulk_state", "policy_sync_running"),
    }
}

pub(super) fn read_raw_job(conn: &Connection, job: Job) -> Result<RawJob> {
    let (key, mutex) = job_keys(job);
    Ok(RawJob {
        raw_state: get_setting_with(conn, key, "")?,
        mutex_held: get_setting_with(conn, mutex, "")? == "true",
    })
}

pub(super) fn read_raw_active_tasks(conn: &Connection) -> Result<RawActiveTasks> {
    let wayback = read_raw_job(conn, Job::Wayback)?;
    let sync = read_raw_job(conn, Job::Sync)?;
    let policy = read_raw_job(conn, Job::Policy)?;
    let policy_runs = query(
        conn,
        "SELECT p.app_id, p.run_started_at, p.updated_at, p.last_run_log, a.name AS app_name FROM privacy_policy_analyses p LEFT JOIN apps a ON a.id=p.app_id WHERE p.run_status='running' ORDER BY COALESCE(p.run_started_at,p.updated_at) ASC LIMIT 10",
        &[],
    )?;
    Ok(RawActiveTasks {
        wayback,
        sync,
        policy,
        policy_runs,
    })
}

/// Summary extracted by streaming over the `queue` array without building
/// full `serde_json::Value` objects for thousands of queue entries.
struct StreamedQueue {
    is_array: bool,
    null_entry: bool,
    total: usize,
    pending: usize,
    in_progress: usize,
    done: usize,
    failed: usize,
    /// Matched `appName` when `currentAppId` was already known before `queue`.
    matched_app_name: Option<Value>,
    /// Fallback `(appId, appName)` pairs only populated if `queue` appeared
    /// before `currentAppId` in the JSON object (unusual hand-crafted input).
    deferred_names: Vec<(Value, Value)>,
}

fn is_primitive_id(v: &Value) -> bool {
    truthy(v) && !v.is_object() && !v.is_array()
}

/// Lightweight streaming parser for a single queue entry object: reads ONLY
/// `status`, `appId`, and `appName`, skipping all other fields with zero allocation.
enum EntryParsed {
    Null,
    Primitive,
    Object {
        status: Option<String>,
        app_id: Option<Value>,
        app_name: Option<Value>,
    },
}

struct EntrySeed {
    want_id_fields: bool,
}

impl<'de> de::DeserializeSeed<'de> for EntrySeed {
    type Value = EntryParsed;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> std::result::Result<Self::Value, D::Error> {
        struct EntryVisitor {
            want_id_fields: bool,
        }
        impl<'de> Visitor<'de> for EntryVisitor {
            type Value = EntryParsed;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a queue entry")
            }
            fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> {
                Ok(EntryParsed::Null)
            }
            fn visit_bool<E>(self, _: bool) -> std::result::Result<Self::Value, E> {
                Ok(EntryParsed::Primitive)
            }
            fn visit_i64<E>(self, _: i64) -> std::result::Result<Self::Value, E> {
                Ok(EntryParsed::Primitive)
            }
            fn visit_u64<E>(self, _: u64) -> std::result::Result<Self::Value, E> {
                Ok(EntryParsed::Primitive)
            }
            fn visit_f64<E>(self, _: f64) -> std::result::Result<Self::Value, E> {
                Ok(EntryParsed::Primitive)
            }
            fn visit_str<E>(self, _: &str) -> std::result::Result<Self::Value, E> {
                Ok(EntryParsed::Primitive)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(EntryParsed::Primitive)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<Self::Value, A::Error> {
                let mut status: Option<String> = None;
                let mut app_id: Option<Value> = None;
                let mut app_name: Option<Value> = None;
                while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                    match key.as_ref() {
                        "status" => {
                            let val: Value = map.next_value()?;
                            status = val.as_str().map(str::to_owned);
                        }
                        "appId" if self.want_id_fields => {
                            app_id = Some(map.next_value()?);
                        }
                        "appName" if self.want_id_fields => {
                            app_name = Some(map.next_value()?);
                        }
                        _ => {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(EntryParsed::Object {
                    status,
                    app_id,
                    app_name,
                })
            }
        }
        deserializer.deserialize_any(EntryVisitor {
            want_id_fields: self.want_id_fields,
        })
    }
}

struct QueueSeed<'a> {
    known_current_app_id: Option<&'a Value>,
}

impl<'de> de::DeserializeSeed<'de> for QueueSeed<'_> {
    type Value = StreamedQueue;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> std::result::Result<Self::Value, D::Error> {
        struct QueueVisitor<'a> {
            known_current_app_id: Option<&'a Value>,
        }
        impl<'de> Visitor<'de> for QueueVisitor<'_> {
            type Value = StreamedQueue;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a queue value")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<Self::Value, A::Error> {
                let mut out = StreamedQueue {
                    is_array: true,
                    null_entry: false,
                    total: 0,
                    pending: 0,
                    in_progress: 0,
                    done: 0,
                    failed: 0,
                    matched_app_name: None,
                    deferred_names: Vec::new(),
                };
                let target_id = self.known_current_app_id.filter(|v| is_primitive_id(v));
                let record_deferred = self.known_current_app_id.is_none();
                while let Some(entry) = seq.next_element_seed(EntrySeed {
                    want_id_fields: record_deferred || (target_id.is_some() && out.matched_app_name.is_none()),
                })? {
                    out.total += 1;
                    match entry {
                        EntryParsed::Null => {
                            out.null_entry = true;
                        }
                        EntryParsed::Primitive => {}
                        EntryParsed::Object {
                            status,
                            app_id,
                            app_name,
                        } => {
                            match status.as_deref() {
                                Some("pending") => out.pending += 1,
                                Some("in_progress") => out.in_progress += 1,
                                Some("done") => out.done += 1,
                                Some("failed") => out.failed += 1,
                                _ => {}
                            }
                            if let Some(target) = target_id {
                                if out.matched_app_name.is_none() && app_id.as_ref() == Some(target) {
                                    out.matched_app_name = Some(app_name.unwrap_or(Value::Null));
                                }
                            } else if record_deferred {
                                if let Some(id) = app_id {
                                    out.deferred_names.push((id, app_name.unwrap_or(Value::Null)));
                                }
                            }
                        }
                    }
                }
                Ok(out)
            }
            fn visit_bool<E>(self, _: bool) -> std::result::Result<Self::Value, E> {
                Ok(Self::non_array())
            }
            fn visit_i64<E>(self, _: i64) -> std::result::Result<Self::Value, E> {
                Ok(Self::non_array())
            }
            fn visit_u64<E>(self, _: u64) -> std::result::Result<Self::Value, E> {
                Ok(Self::non_array())
            }
            fn visit_f64<E>(self, _: f64) -> std::result::Result<Self::Value, E> {
                Ok(Self::non_array())
            }
            fn visit_str<E>(self, _: &str) -> std::result::Result<Self::Value, E> {
                Ok(Self::non_array())
            }
            fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> {
                Ok(Self::non_array())
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(Self::non_array())
            }
        }
        impl QueueVisitor<'_> {
            fn non_array() -> StreamedQueue {
                StreamedQueue {
                    is_array: false,
                    null_entry: false,
                    total: 0,
                    pending: 0,
                    in_progress: 0,
                    done: 0,
                    failed: 0,
                    matched_app_name: None,
                    deferred_names: Vec::new(),
                }
            }
        }
        deserializer.deserialize_any(QueueVisitor {
            known_current_app_id: self.known_current_app_id,
        })
    }
}

struct StreamedState {
    fields: Map<String, Value>,
    queue: Option<StreamedQueue>,
}

const STREAMED_KEYS: [&str; 19] = [
    "version",
    "runId",
    "startedAt",
    "updatedAt",
    "initiator",
    "status",
    "phase",
    "force",
    "currentAppId",
    "totals",
    "pausedAt",
    "pauseCause",
    "pauseRequestedAt",
    "cancelRequestedAt",
    "waitingUntil",
    "waitReason",
    "consecutiveThrottles",
    "survey",
    "estimate",
];

fn parse_streamed_state(raw: &str) -> Option<StreamedState> {
    if raw.is_empty() {
        return None;
    }
    struct RootVisitor;
    impl<'de> Visitor<'de> for RootVisitor {
        type Value = Option<StreamedState>;
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("any JSON value")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<Self::Value, A::Error> {
            let mut fields = Map::new();
            let mut queue: Option<StreamedQueue> = None;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key == "queue" {
                    let known = fields.get("currentAppId");
                    queue = Some(map.next_value_seed(QueueSeed {
                        known_current_app_id: known,
                    })?);
                } else if STREAMED_KEYS.contains(&key.as_ref()) {
                    let val: Value = map.next_value()?;
                    fields.insert(key.into_owned(), val);
                } else {
                    let _: IgnoredAny = map.next_value()?;
                }
            }
            Ok(Some(StreamedState { fields, queue }))
        }
        fn visit_bool<E>(self, _: bool) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_i64<E>(self, _: i64) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_u64<E>(self, _: u64) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_f64<E>(self, _: f64) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_str<E>(self, _: &str) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(None)
        }
    }
    let mut de = serde_json::Deserializer::from_str(raw);
    let parsed = de.deserialize_any(RootVisitor).ok()?;
    de.end().ok()?;
    parsed
}

/// Streaming variant of `describe()` for `job_status` and `active_job`:
/// tallies the queue and finds `currentAppName` without allocating a full DOM.
fn describe_from_raw(raw: &RawJob, job: Job) -> Result<Run> {
    let wayback = matches!(job, Job::Wayback);
    let parsed = parse_streamed_state(&raw.raw_state).filter(|s| {
        let ver = s.fields.get("version");
        let valid_ver = matches!(
            ver,
            Some(v) if *v == 1 || (wayback && (*v == 2 || *v == 3))
        );
        valid_ver
            && s.fields.get("runId").is_some_and(Value::is_string)
            && s.queue.as_ref().is_some_and(|q| q.is_array)
    });
    let mutex_held = raw.mutex_held;
    let mut summary = Value::Null;
    let mut current_app_name = Value::Null;
    let mut remaining = 0;
    let state = match parsed {
        Some(mut s) => {
            if wayback {
                let status = match s.fields.get("status").map(text).unwrap_or("") {
                    st @ ("running" | "paused" | "pause_requested" | "cancel_requested") => st,
                    _ => "running",
                }
                .to_owned();
                if s.fields.get("version") != Some(&json!(3)) {
                    s.fields.insert("version".into(), json!(2));
                }
                s.fields.insert("status".into(), json!(status));
            }
            let q = s.queue.expect("validated queue");
            if q.null_entry {
                return Err("null bulk queue entry".into());
            }
            remaining = q.pending + q.in_progress;
            summary = json!({
                "total": q.total,
                "pending": q.pending,
                "inProgress": q.in_progress,
                "done": q.done,
                "failed": q.failed,
                "remaining": remaining
            });
            if let Some(cur) = s.fields.get("currentAppId") {
                if is_primitive_id(cur) {
                    if let Some(name) = q.matched_app_name {
                        current_app_name = name;
                    } else if !q.deferred_names.is_empty() {
                        current_app_name = q
                            .deferred_names
                            .into_iter()
                            .find(|(id, _)| id == cur)
                            .map(|(_, name)| name)
                            .unwrap_or(Value::Null);
                    }
                }
            }
            Some(Value::Object(s.fields))
        }
        None => None,
    };
    let stale = mutex_held && remaining == 0;
    let status = if stale {
        "stale"
    } else {
        state
            .as_ref()
            .and_then(|v| v["status"].as_str())
            .unwrap_or(if mutex_held { "running" } else { "idle" })
    }
    .to_owned();
    let running = if wayback {
        mutex_held && !stale && status != "paused"
    } else {
        state.is_some() || mutex_held
    };
    Ok(Run {
        running,
        mutex_held,
        stale,
        status,
        state,
        summary,
        current_app_name,
    })
}

fn describe(conn: &Connection, job: Job) -> Result<Run> {
    let (key, mutex) = job_keys(job);
    let wayback = matches!(job, Job::Wayback);
    let mut state = parse(&get_setting_with(conn, key, "")?).ok().filter(|v| {
        v.is_object()
            && (v["version"] == 1 || (wayback && (v["version"] == 2 || v["version"] == 3)))
            && v["runId"].is_string()
            && v["queue"].is_array()
    });
    if wayback {
        if let Some(v) = state.as_mut() {
            let status = match text(&v["status"]) {
                s @ ("running" | "paused" | "pause_requested" | "cancel_requested") => s,
                _ => "running",
            }
            .to_owned();
            // A v1 blob reads as v2, as Node reads it; v3 is the survey
            // runner's own, which Node does not read.
            if v["version"] != 3 {
                v["version"] = json!(2);
            }
            v["status"] = json!(status);
        }
    }
    let mutex_held = get_setting_with(conn, mutex, "")? == "true";
    let mut summary = Value::Null;
    let mut current_app_name = Value::Null;
    let mut remaining = 0;
    if let Some(v) = &state {
        let queue = v["queue"].as_array().expect("validated queue");
        let (mut pending, mut in_progress, mut done, mut failed) = (0, 0, 0, 0);
        for entry in queue {
            // The Node reader only validates the outer blob. A null queue
            // entry throws in summariseState; primitive entries are ignored.
            if entry.is_null() {
                return Err("null bulk queue entry".into());
            }
            match text(&entry["status"]) {
                "pending" => pending += 1,
                "in_progress" => in_progress += 1,
                "done" => done += 1,
                "failed" => failed += 1,
                _ => (),
            }
        }
        remaining = pending + in_progress;
        summary = json!({"total":queue.len(),"pending":pending,"inProgress":in_progress,"done":done,"failed":failed,"remaining":remaining});
        if truthy(&v["currentAppId"]) {
            // JS === compares object/array identities, not their contents.
            if !v["currentAppId"].is_object() && !v["currentAppId"].is_array() {
                current_app_name = queue
                    .iter()
                    .find(|e| e.get("appId") == v.get("currentAppId"))
                    .map(|e| e["appName"].clone())
                    .unwrap_or(Value::Null);
            }
        }
    }
    let stale = mutex_held && remaining == 0;
    let status = if stale {
        "stale"
    } else {
        state
            .as_ref()
            .and_then(|v| v["status"].as_str())
            .unwrap_or(if mutex_held { "running" } else { "idle" })
    }
    .to_owned();
    let running = if wayback {
        mutex_held && !stale && status != "paused"
    } else {
        state.is_some() || mutex_held
    };
    Ok(Run {
        running,
        mutex_held,
        stale,
        status,
        state,
        summary,
        current_app_name,
    })
}

/// Property reads without `?? null` omit missing fields, preserving literal order.
fn copy_fields(out: &mut Map<String, Value>, state: &Value, keys: &[&str]) {
    for key in keys {
        if let Some(value) = state.get(*key) {
            out.insert((*key).into(), value.clone());
        }
    }
}

/// `describeCurrentRun()` as it is, the whole state blob included — what
/// the diagnostics bundle embeds. The job routes answer a projection of
/// this ([`job_status`]); a support ticket gets the queue too.
pub(super) fn describe_run(conn: &Connection, job: Job) -> Result<Value> {
    let info = describe(conn, job)?;
    let mut out = Map::new();
    out.insert("running".into(), json!(info.running));
    out.insert("mutexHeld".into(), json!(info.mutex_held));
    if matches!(job, Job::Wayback) {
        out.insert("status".into(), json!(info.status));
    }
    out.insert("state".into(), info.state.unwrap_or(Value::Null));
    out.insert("summary".into(), info.summary);
    out.insert("currentAppName".into(), info.current_app_name);
    out.insert("stale".into(), json!(info.stale));
    Ok(Value::Object(out))
}

pub(super) fn job_status_from_raw(raw: &RawJob, job: Job) -> Result<Value> {
    let info = describe_from_raw(raw, job)?;
    let wayback = matches!(job, Job::Wayback);
    let mut out = Map::new();
    out.insert("running".into(), json!(info.running));
    out.insert("mutexHeld".into(), json!(info.mutex_held));
    if wayback {
        out.insert("status".into(), json!(info.status));
    }
    out.insert("stale".into(), json!(info.stale));
    out.insert("currentAppName".into(), info.current_app_name);
    out.insert("summary".into(), info.summary);
    let projected = info
        .state
        .map(|s| {
            let mut m = Map::new();
            copy_fields(
                &mut m,
                &s,
                &["runId", "startedAt", "updatedAt", "initiator"],
            );
            if wayback {
                copy_fields(&mut m, &s, &["status"]);
                for k in [
                    "pausedAt",
                    "pauseCause",
                    "pauseRequestedAt",
                    "cancelRequestedAt",
                ] {
                    m.insert(k.into(), s[k].clone());
                }
            } else {
                copy_fields(&mut m, &s, &["phase", "force"]);
            }
            copy_fields(&mut m, &s, &["currentAppId", "totals"]);
            // The survey runner's progress, each key only while it is
            // set. Older blobs project as they always have: some carry an
            // unrelated `phase`.
            if wayback && s["version"] == 3 {
                copy_fields(
                    &mut m,
                    &s,
                    &[
                        "phase",
                        "waitingUntil",
                        "waitReason",
                        "consecutiveThrottles",
                        "survey",
                        "estimate",
                    ],
                );
            }
            Value::Object(m)
        })
        .unwrap_or(Value::Null);
    out.insert("state".into(), projected);
    Ok(Value::Object(out))
}

pub(super) fn job_status(conn: &Connection, job: Job) -> Result<Value> {
    let raw = read_raw_job(conn, job)?;
    job_status_from_raw(&raw, job)
}

fn active_job_from_raw(raw: &RawJob, job: Job) -> Result<Value> {
    let r = describe_from_raw(raw, job)?;
    let mut out = Map::new();
    out.insert("running".into(), json!(r.running));
    out.insert("mutexHeld".into(), json!(r.mutex_held));
    out.insert("stale".into(), json!(r.stale));
    if matches!(job, Job::Wayback) {
        out.insert("status".into(), json!(r.status));
    }
    let s = r.state.unwrap_or(Value::Null);
    out.insert("initiator".into(), s["initiator"].clone());
    out.insert("currentAppName".into(), r.current_app_name);
    out.insert("summary".into(), r.summary);
    for key in ["totals", "runId", "startedAt", "updatedAt"] {
        out.insert(key.into(), s[key].clone());
    }
    Ok(Value::Object(out))
}

pub(super) fn active_tasks_from_raw(raw: RawActiveTasks) -> Result<Value> {
    let wayback = active_job_from_raw(&raw.wayback, Job::Wayback)?;
    let sync = active_job_from_raw(&raw.sync, Job::Sync)?;
    let policy = active_job_from_raw(&raw.policy, Job::Policy)?;
    let runs = raw
        .policy_runs
        .into_iter()
        .map(|r| {
            let log = parse(text(&r["last_run_log"])).unwrap_or(Value::Null);
            let tail = log
                .as_array()
                .and_then(|a| a.last())
                .unwrap_or(&Value::Null);
            json!({"appId":r["app_id"],"appName":r["app_name"],"runStartedAt":r["run_started_at"],"updatedAt":r["updated_at"],"lastPhase":tail["phase"].as_str(),"lastPhaseNote":tail["note"].as_str()})
        })
        .collect::<Vec<_>>();
    Ok(json!({"wayback":wayback,"sync":sync,"policy":policy,"policyRuns":runs}))
}

pub(super) fn active_tasks(conn: &Connection) -> Result<Value> {
    let raw = read_raw_active_tasks(conn)?;
    active_tasks_from_raw(raw)
}

pub(super) fn cooldowns(conn: &Connection, now: i64) -> Result<Value> {
    let read = |category| -> Result<Value> {
        let until = integer(&get_setting_with(
            conn,
            &format!("rate_limit_{category}_until"),
            "0",
        )?)
        .unwrap_or(0.0);
        let active = until > now as f64;
        let reason = if active {
            get_setting_with(conn, &format!("rate_limit_{category}_reason"), "")?
        } else {
            String::new()
        };
        Ok(
            json!({"category":category,"active":active,"resumeAt":js_number(if active { until } else { 0.0 }),"reason":reason}),
        )
    };
    Ok(json!({"search":read("search")?,"scrape":read("scrape")?,"serverNow":now}))
}

pub(super) fn ai_debug_log(conn: &Connection) -> Result<Value> {
    let rows = query(conn, "SELECT id, created_at AS createdAt, app_id AS appId, app_name AS appName, provider, model, phase, prompt, response, duration_ms AS durationMs, error FROM ai_debug_log ORDER BY created_at DESC LIMIT 50", &[])?;
    let rows = rows
        .into_iter()
        .map(|mut r| {
            r.as_object_mut()
                .unwrap()
                .retain(|k, v| k == "id" || k == "createdAt" || !v.is_null());
            r
        })
        .collect::<Vec<_>>();
    Ok(json!({"rows":rows}))
}

pub(super) fn manual_detail(conn: &Connection, id: &str) -> Result<Option<Value>> {
    let params = [id.to_owned().into()];
    let Some(mut app) = query(conn, "SELECT id,name,source,developer,privacy_policy_url AS privacyPolicyUrl,source_url AS sourceUrl,notes,first_seen AS firstSeen,updated_at AS updatedAt FROM manual_apps WHERE id=?", &params)?.into_iter().next() else { return Ok(None); };
    let meta = super::routes_manual::source_metadata(text(&app["source"]));
    app["source"] = meta["value"].clone();
    let events = query(conn, "SELECT id,manual_app_id AS manualAppId,event_type AS type,occurred_at AS occurredAt,detail FROM manual_app_events WHERE manual_app_id=? ORDER BY occurred_at DESC,rowid DESC LIMIT 200", &params)?
        .into_iter().map(|mut e| {
            if e["type"].is_null() { e["type"] = json!("scrape"); }
            e["detail"] = parse(text(&e["detail"])).unwrap_or(Value::Null); e
        }).collect::<Vec<_>>();
    let current = query(conn, "SELECT id,manual_app_id AS manualAppId,content_hash AS contentHash,first_fetched_at AS firstFetchedAt,last_fetched_at AS lastFetchedAt,policy_url AS policyUrl,source_final_url AS sourceFinalUrl,source_title AS sourceTitle,source_content_type AS sourceContentType,source_origin AS sourceOrigin,source_word_count AS sourceWordCount,source_text AS sourceText FROM manual_app_policy_versions WHERE manual_app_id=? ORDER BY last_fetched_at DESC LIMIT 1", &params)?.into_iter().next().unwrap_or(Value::Null);
    Ok(Some(
        json!({"app":app,"events":events,"currentVersion":current,"meta":meta}),
    ))
}
