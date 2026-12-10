//! Saved review decisions shared by the desktop and server dashboards.
use std::collections::{HashMap, HashSet};

use super::{
    scope::Scope,
    settings::get_setting_with,
    stats::{query, text},
};
use rusqlite::{types::Value as Sql, Connection};
use serde_json::{json, Value};

pub(super) fn tokens(conn: &Connection, id: &str) -> rusqlite::Result<Vec<String>> {
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    let mut stmt = conn.prepare_cached(
        "SELECT t.identifier AS kind, c.identifier AS category, d.title AS item \
           FROM privacy_types t \
           LEFT JOIN privacy_categories c ON c.type_id = t.id \
           LEFT JOIN privacy_data_types d ON d.category_id = c.id \
          WHERE t.app_id = ?",
    )?;
    let rows = stmt.query_map([id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
        ))
    })?;
    for row in rows {
        let (kind, category, item) = row?;
        let t1 = json!([kind]).to_string();
        if seen.insert(t1.clone()) {
            result.push(t1);
        }
        if let Some(ref cat) = category {
            let t2 = json!([kind, cat]).to_string();
            if seen.insert(t2.clone()) {
                result.push(t2);
            }
        }
        if let Some(ref it) = item {
            let t3 = json!([kind, category, it]).to_string();
            if seen.insert(t3.clone()) {
                result.push(t3);
            }
        }
    }
    Ok(result)
}
pub(super) fn acceptance(conn: &Connection, id: &str) -> rusqlite::Result<Value> {
    Ok(json!({"profile":get_setting_with(conn,"privacy_profile", "")?, "tokens":tokens(conn,id)?}))
}
pub(super) fn accepted(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    accepted_with_collections(conn, id, None)
}
fn collection_map(conn: &Connection) -> rusqlite::Result<HashMap<String, Vec<String>>> {
    let mut map = HashMap::<String, Vec<String>>::new();
    let mut stmt = conn.prepare_cached(
        "SELECT t.app_id, t.identifier, c.identifier, d.title \
           FROM privacy_types t \
           LEFT JOIN privacy_categories c ON c.type_id = t.id \
           LEFT JOIN privacy_data_types d ON d.category_id = c.id \
          WHERE EXISTS (SELECT 1 FROM app_settings s WHERE s.key = 'review.accept.' || t.app_id)",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
        ))
    })?;
    for row in rows {
        let (app_id, kind, category, item) = row?;
        let items = map.entry(app_id).or_default();
        items.push(json!([kind]).to_string());
        if let Some(ref cat) = category {
            items.push(json!([kind, cat]).to_string());
        }
        if let Some(ref it) = item {
            items.push(json!([kind, category, it]).to_string());
        }
    }
    Ok(map)
}
fn parse_defer(raw: &str) -> Option<i64> {
    raw.parse::<i64>()
        .ok()
        .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
}
struct ReviewBatchState {
    profile: String,
    accepts: HashMap<String, String>,
    defers: HashMap<String, i64>,
    user_verdicts: HashMap<String, String>,
}
fn load_review_batch(conn: &Connection) -> rusqlite::Result<ReviewBatchState> {
    let mut profile = String::new();
    let mut accepts = HashMap::new();
    let mut defers = HashMap::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT key, value FROM app_settings \
              WHERE key = 'privacy_profile' \
                 OR (key >= 'review.accept.' AND key < 'review.accept/') \
                 OR (key >= 'review.defer.' AND key < 'review.defer/')",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (k, v) = row?;
            if k == "privacy_profile" {
                profile = v;
            } else if let Some(id) = k.strip_prefix("review.accept.") {
                if !v.is_empty() {
                    accepts.insert(id.to_owned(), v);
                }
            } else if let Some(id) = k.strip_prefix("review.defer.") {
                if let Some(n) = parse_defer(&v) {
                    defers.insert(id.to_owned(), n);
                }
            }
        }
    }
    let mut user_verdicts = HashMap::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT app_id, verdict FROM app_verdicts WHERE source = 'user'",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (app_id, verdict) = row?;
            user_verdicts.insert(app_id, verdict);
        }
    }
    Ok(ReviewBatchState {
        profile,
        accepts,
        defers,
        user_verdicts,
    })
}
fn is_accepted_batched(
    id: &str,
    batch: &ReviewBatchState,
    collections: &HashMap<String, Vec<String>>,
) -> bool {
    if batch.user_verdicts.get(id).map(String::as_str) != Some("safe") {
        return false;
    }
    let Some(raw) = batch.accepts.get(id) else {
        return false;
    };
    let Ok(saved) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    if saved["profile"].as_str() != Some(batch.profile.as_str()) {
        return false;
    }
    let Some(baseline) = saved["tokens"].as_array() else {
        return false;
    };
    let baseline_set: HashSet<&str> = baseline.iter().filter_map(Value::as_str).collect();
    collections
        .get(id)
        .map(|list| list.iter().all(|t| baseline_set.contains(t.as_str())))
        .unwrap_or(true)
}
fn accepted_with_collections(
    conn: &Connection,
    id: &str,
    collections: Option<&HashMap<String, Vec<String>>>,
) -> rusqlite::Result<bool> {
    let own = query(
        conn,
        "SELECT verdict FROM app_verdicts WHERE app_id = ? AND source = 'user'",
        &[Sql::Text(id.into())],
    )?;
    if own.first().is_none_or(|r| r["verdict"] != "safe") {
        return Ok(false);
    }
    let saved: Value =
        serde_json::from_str(&get_setting_with(conn, &format!("review.accept.{id}"), "")?)
            .unwrap_or(Value::Null);
    let Some(baseline) = saved["tokens"].as_array() else {
        return Ok(false);
    };
    let baseline_set: HashSet<&str> = baseline.iter().filter_map(Value::as_str).collect();
    Ok(
        saved["profile"] == get_setting_with(conn, "privacy_profile", "")?
            && collections
                .map(|m| m.get(id).cloned().unwrap_or_default())
                .map(Ok)
                .unwrap_or_else(|| tokens(conn, id))?
                .iter()
                .all(|token| baseline_set.contains(token.as_str())),
    )
}
pub(super) fn deferred(conn: &Connection, id: &str) -> rusqlite::Result<Option<i64>> {
    Ok(parse_defer(&get_setting_with(
        conn,
        &format!("review.defer.{id}"),
        "",
    )?))
}

pub(super) fn decisions(conn: &Connection, scope: &Scope, now: i64) -> rusqlite::Result<Value> {
    let apps = query(
        conn,
        &format!(
            "SELECT a.id FROM apps a {} ORDER BY a.id",
            scope.fragment("WHERE", "a.id")
        ),
        &scope.params(),
    )?;
    let batch = load_review_batch(conn)?;
    let collections = if batch.accepts.is_empty() {
        HashMap::new()
    } else {
        collection_map(conn)?
    };
    let mut accepted_ids = Vec::new();
    let mut deferred_ids = Vec::new();
    let mut reopened_ids = Vec::new();
    for app in apps {
        let id = text(&app["id"]);
        let is_accepted = is_accepted_batched(id, &batch, &collections);
        let until = batch.defers.get(id).copied();
        if is_accepted {
            accepted_ids.push(id.to_string());
        }
        if until.is_some_and(|n| n > now) {
            deferred_ids.push(id.to_string());
        }
        if until.is_some_and(|n| n <= now)
            || (batch.accepts.contains_key(id)
                && !is_accepted
                && batch.user_verdicts.get(id).map(String::as_str) == Some("safe"))
        {
            reopened_ids.push(id.to_string());
        }
    }
    Ok(
        json!({"acceptedAppIds":accepted_ids,"deferredAppIds":deferred_ids,"reopenedAppIds":reopened_ids}),
    )
}
pub(super) fn overview(
    conn: &Connection,
    scope: &Scope,
    since: Option<i64>,
    now: i64,
) -> rusqlite::Result<Value> {
    struct OverviewRow {
        id: String,
        name: Value,
        icon_url: Value,
        change_count: i64,
        decision: &'static str,
        remind_at: Option<i64>,
    }
    let sql = format!(
        "SELECT a.id, a.name, a.iconUrl, a.changeCount FROM apps a {} ORDER BY a.name, a.id",
        scope.fragment("WHERE", "a.id")
    );
    let mut stmt = conn.prepare(&sql)?;
    let raw_rows = stmt.query_map(rusqlite::params_from_iter(scope.params()), |r| {
        Ok((
            r.get::<_, String>(0)?,
            super::row::column(r, "name")?,
            super::row::column(r, "iconUrl")?,
            r.get::<_, Option<i64>>(3)?.unwrap_or(0),
        ))
    })?;
    let batch = load_review_batch(conn)?;
    let collections = if batch.accepts.is_empty() {
        HashMap::new()
    } else {
        collection_map(conn)?
    };
    let mut rows: Vec<OverviewRow> = Vec::new();
    let mut due = 0;
    let mut replacements = 0;
    let mut pending_changes = 0;
    for item in raw_rows {
        let (id, name, icon_url, change_count) = item?;
        if change_count > 0 {
            pending_changes += 1;
        }
        let until = batch.defers.get(&id).copied();
        if until.is_some_and(|n| n <= now) {
            due += 1;
        }
        let verdict = batch.user_verdicts.get(&id).map(String::as_str);
        if verdict == Some("replace") {
            replacements += 1;
        }
        let decision: &'static str = if until.is_some_and(|n| n <= now) {
            "due"
        } else if until.is_some() {
            "later"
        } else if verdict == Some("safe") && is_accepted_batched(&id, &batch, &collections) {
            "kept"
        } else if verdict == Some("replace") {
            "replace"
        } else if verdict == Some("uninstall") {
            "uninstall"
        } else {
            "review"
        };
        rows.push(OverviewRow {
            id,
            name,
            icon_url,
            change_count,
            decision,
            remind_at: until,
        });
    }
    rows.sort_by_key(|a| {
        if a.remind_at.is_some_and(|n| n <= now) {
            0
        } else if a.decision == "replace" {
            1
        } else if a.change_count > 0 {
            2
        } else {
            3
        }
    });
    rows.truncate(8);
    let apps: Vec<Value> = rows
        .into_iter()
        .map(|a| {
            json!({
                "id": a.id,
                "name": a.name,
                "iconUrl": a.icon_url,
                "changeCount": a.change_count,
                "decision": a.decision,
                "remindAt": a.remind_at
            })
        })
        .collect();
    let new_changes = match since {
        None => None,
        Some(s) => {
            let mut params = vec![Sql::Integer(s)];
            params.extend(scope.params());
            let sql = format!(
                "SELECT COUNT(DISTINCT ps.app_id) \
                   FROM privacy_snapshots ps \
                   JOIN apps a ON a.id = ps.app_id \
                  WHERE ps.changes_detected = 1 \
                    AND COALESCE(ps.source, 'live') = 'live' \
                    AND ps.scraped_at > ?{}",
                scope.fragment("AND", "a.id")
            );
            let n: i64 =
                conn.query_row(&sql, rusqlite::params_from_iter(params), |r| r.get(0))?;
            Some(n)
        }
    };
    Ok(
        json!({"apps": apps, "pendingChanges": pending_changes, "newChanges": new_changes, "dueCount": due, "replacementCount": replacements}),
    )
}
