//! Dashboard triage, age summary and the entry-level universal changelog.
use super::{
    scope::Scope,
    stats::{parse_json, query, text, truthy, Result, DAY},
};
use crate::jsstr::is_js_whitespace;
use rusqlite::{types::Value as SqlValue, Connection};
use serde_json::{json, Value};

pub(super) fn rating_min_age(raw: &str) -> Option<i64> {
    // /(\d+)\s*\+/ takes precedence over /\+\s*(\d+)/, even when the
    // latter appears earlier. ASCII digits and JS whitespace are intentional.
    let chars: Vec<char> = raw.chars().collect();
    let digits = |start: usize| {
        let mut end = start;
        while end < chars.len() && chars[end].is_ascii_digit() {
            end += 1;
        }
        (end, chars[start..end].iter().collect::<String>())
    };
    let valid = |s: String| s.parse::<i64>().ok().filter(|n| *n > 0 && *n < 100);
    let mut i = 0;
    while i < chars.len() {
        if chars[i].is_ascii_digit() {
            let (end, s) = digits(i);
            let mut next = end;
            while next < chars.len() && is_js_whitespace(chars[next]) {
                next += 1;
            }
            if chars.get(next) == Some(&'+') {
                return valid(s);
            }
            i = end;
        } else {
            i += 1;
        }
    }
    for i in 0..chars.len() {
        if chars[i] != '+' {
            continue;
        }
        let mut start = i + 1;
        while start < chars.len() && is_js_whitespace(chars[start]) {
            start += 1;
        }
        let (end, s) = digits(start);
        if end > start {
            return valid(s);
        }
    }
    None
}
pub(super) fn age_summary(conn: &Connection) -> Result<Value> {
    let raw = super::settings::get_setting_with(conn, "guardian_child_age_band", "")?;
    let cap = match raw.as_str() {
        "under_9" => 4,
        "9_12" => 9,
        "13_15" => 13,
        "16_17" => 16,
        "18_plus" => 99,
        _ => return Ok(json!({"band":null,"count":0})),
    };
    let count = query(
        conn,
        "SELECT ageRating FROM apps WHERE ageRating IS NOT NULL",
        &[],
    )?
    .iter()
    .filter(|r| rating_min_age(text(&r["ageRating"])).is_some_and(|n| n > cap))
    .count();
    Ok(json!({"band":raw,"count":count}))
}
fn top_change(entries: &[Value]) -> Option<Value> {
    if entries.is_empty() {
        return Some(Value::Null);
    }
    let top = entries
        .iter()
        .find(|e| e["type"] == "added")
        .or_else(|| entries.iter().find(|e| e["type"] == "removed"))
        .unwrap_or(&entries[0]);
    top.get("description").cloned()
}
fn set_top(row: &mut Value, top: Option<Value>) {
    if let Some(top) = top {
        row["topChange"] = top;
    }
}
fn entries(raw: &Value) -> Result<Vec<Value>> {
    let parsed = if truthy(raw) {
        parse_json(raw).unwrap_or(json!([]))
    } else {
        json!([])
    };
    let list = parsed.as_array().ok_or("changes is not an array")?;
    if list.iter().any(Value::is_null) {
        return Err("null change".into());
    }
    Ok(list.clone())
}
pub(super) fn empty_triage() -> Value {
    json!({
"changesThisWeek":0,
"higherRisk":[],
"highRiskCount":0,
"lastSyncedAt":0,
"moderateRiskCount":0,
"quiet":true,
"recentActivity":[],
"reviewable":[],
"stale":[],
"staleCount":0,
"totalApps":0,
"totalCategories":0})
}
pub(super) fn triage(conn: &Connection, scope: &Scope, now: i64) -> Result<Value> {
    struct TriageRow {
        id: String,
        name: Value,
        icon_url: Value,
        developer: Value,
        last_synced: i64,
        category_count: i64,
        track_count: i64,
        linked_count: i64,
        unlinked_count: i64,
        risk_score: i64,
        risk_level: &'static str,
        change_count: i64,
        acknowledged_at: i64,
    }
    impl TriageRow {
        fn to_base_json(&self) -> Value {
            json!({
                "id": self.id,
                "name": self.name,
                "iconUrl": self.icon_url,
                "developer": self.developer,
                "lastSynced": self.last_synced,
                "categoryCount": self.category_count,
                "trackCount": self.track_count,
                "linkedCount": self.linked_count,
                "unlinkedCount": self.unlinked_count,
                "riskScore": self.risk_score,
                "riskLevel": self.risk_level,
            })
        }
        fn to_reviewable_base_json(&self) -> Value {
            json!({
                "id": self.id,
                "name": self.name,
                "iconUrl": self.icon_url,
                "developer": self.developer,
                "lastSynced": self.last_synced,
                "categoryCount": self.category_count,
                "trackCount": self.track_count,
                "linkedCount": self.linked_count,
                "unlinkedCount": self.unlinked_count,
                "riskScore": self.risk_score,
                "riskLevel": self.risk_level,
                "changeCount": self.change_count,
                "acknowledgedAt": self.acknowledged_at,
            })
        }
    }

    let sql = format!(
        "WITH privacy_counts AS (
           SELECT
             t.app_id,
             COUNT(c.id) AS categoryCount,
             SUM(CASE WHEN c.id IS NOT NULL AND t.identifier = 'DATA_USED_TO_TRACK_YOU' THEN 1 ELSE 0 END) AS trackCount,
             SUM(CASE WHEN c.id IS NOT NULL AND t.identifier = 'DATA_LINKED_TO_YOU' THEN 1 ELSE 0 END) AS linkedCount,
             SUM(CASE WHEN c.id IS NOT NULL AND t.identifier = 'DATA_NOT_LINKED_TO_YOU' THEN 1 ELSE 0 END) AS unlinkedCount
           FROM privacy_types t
           LEFT JOIN privacy_categories c ON c.type_id = t.id
           GROUP BY t.app_id
         )
         SELECT a.id, a.name, a.iconUrl, a.developer, a.lastSynced, a.changeCount, a.changes_acknowledged_at,
           COALESCE(pc.categoryCount, 0) AS categoryCount,
           COALESCE(pc.trackCount, 0) AS trackCount,
           COALESCE(pc.linkedCount, 0) AS linkedCount,
           COALESCE(pc.unlinkedCount, 0) AS unlinkedCount
         FROM apps a
         LEFT JOIN privacy_counts pc ON pc.app_id = a.id
         {} ORDER BY a.name ASC",
        scope.fragment("WHERE", "a.id")
    );
    let mut stmt = conn.prepare(&sql)?;
    let mapped = stmt.query_map(rusqlite::params_from_iter(scope.params()), |r| {
        let t = r.get::<_, i64>(8)?;
        let l = r.get::<_, i64>(9)?;
        let u = r.get::<_, i64>(10)?;
        Ok(TriageRow {
            id: r.get::<_, String>(0)?,
            name: super::row::column(r, "name")?,
            icon_url: super::row::column(r, "iconUrl")?,
            developer: super::row::column(r, "developer")?,
            last_synced: r.get::<_, Option<i64>>(4)?.unwrap_or(0),
            change_count: r.get::<_, Option<i64>>(5)?.unwrap_or(0),
            acknowledged_at: r.get::<_, Option<i64>>(6)?.unwrap_or(0),
            category_count: r.get::<_, i64>(7)?,
            track_count: t,
            linked_count: l,
            unlinked_count: u,
            risk_score: t * 10 + l * 3 + u,
            risk_level: if t >= 1 {
                "high"
            } else if l >= 3 {
                "moderate"
            } else if l >= 1 || u >= 1 {
                "low"
            } else {
                "minimal"
            },
        })
    })?;
    let mut apps: Vec<TriageRow> = Vec::new();
    let mut total_categories: i64 = 0;
    let mut high: usize = 0;
    let mut moderate: usize = 0;
    let mut stale_count: usize = 0;
    let mut last: i64 = 0;
    let mut changed_indices: Vec<usize> = Vec::new();
    let mut higher_indices: Vec<usize> = Vec::new();
    let mut stale_indices: Vec<usize> = Vec::new();

    for row in mapped {
        let app = row?;
        let idx = apps.len();
        total_categories += app.category_count;
        if app.risk_level == "high" {
            high += 1;
            higher_indices.push(idx);
        } else if app.risk_level == "moderate" {
            moderate += 1;
            higher_indices.push(idx);
        }
        if now - app.last_synced > 30 * DAY {
            stale_count += 1;
            stale_indices.push(idx);
        }
        if app.last_synced > last {
            last = app.last_synced;
        }
        if app.change_count > 0 {
            changed_indices.push(idx);
        }
        apps.push(app);
    }

    // Batch-fetch the latest unacknowledged change snapshot for all changed apps in one query.
    let mut latest_snap: std::collections::HashMap<String, (i64, Option<String>)> =
        std::collections::HashMap::new();
    if !changed_indices.is_empty() {
        let snap_sql = format!(
            "WITH ranked AS (
               SELECT ps.app_id, ps.scraped_at, ps.changes_summary,
                 ROW_NUMBER() OVER (PARTITION BY ps.app_id ORDER BY ps.scraped_at DESC) AS rn
               FROM privacy_snapshots ps
               JOIN apps a ON a.id = ps.app_id
               WHERE a.changeCount > 0
                 AND ps.changes_detected = 1
                 AND ps.scraped_at > COALESCE(a.changes_acknowledged_at, 0)
                 {}
             )
             SELECT app_id, scraped_at, changes_summary FROM ranked WHERE rn = 1",
            scope.fragment("AND", "a.id")
        );
        let mut sstmt = conn.prepare(&snap_sql)?;
        let srows = sstmt.query_map(rusqlite::params_from_iter(scope.params()), |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?;
        for s in srows {
            let (app_id, scraped_at, summary) = s?;
            latest_snap.insert(app_id, (scraped_at, summary));
        }
    }
    let mut reviewable_candidates: Vec<(i64, usize)> = changed_indices
        .iter()
        .map(|&idx| {
            let app = &apps[idx];
            let ts = latest_snap
                .get(&app.id)
                .map(|(t, _)| *t)
                .unwrap_or(app.last_synced);
            (ts, idx)
        })
        .collect();
    reviewable_candidates.sort_by_key(|(ts, _)| std::cmp::Reverse(*ts));
    let quiet = reviewable_candidates.is_empty() && stale_count == 0 && !apps.is_empty();
    reviewable_candidates.truncate(6);
    let mut reviewable = Vec::with_capacity(reviewable_candidates.len());
    for (_, idx) in reviewable_candidates {
        let app = &apps[idx];
        let mut row = app.to_reviewable_base_json();
        let mut categories = Vec::new();
        let mut top = Some(Value::Null);
        if let Some((scraped_at, summary)) = latest_snap.get(&app.id) {
            row["lastChangeAt"] = json!(*scraped_at);
            if let Some(s) = summary {
                let sv = Value::String(s.clone());
                if let Ok(entries) = entries(&sv) {
                    top = top_change(&entries);
                    for cat in ["privacy-label", "accessibility", "privacy-policy"] {
                        if entries
                            .iter()
                            .any(|e| e["category"].as_str().unwrap_or("privacy-label") == cat)
                        {
                            categories.push(cat);
                        }
                    }
                }
            }
        } else {
            row["lastChangeAt"] = json!(app.last_synced);
        }
        set_top(&mut row, top);
        row["categories"] = json!(categories);
        reviewable.push(row);
    }
    higher_indices.sort_by_key(|&i| std::cmp::Reverse(apps[i].risk_score));
    higher_indices.truncate(6);
    let higher: Vec<Value> = higher_indices
        .into_iter()
        .map(|i| apps[i].to_base_json())
        .collect();
    stale_indices.sort_by_key(|&i| apps[i].last_synced);
    stale_indices.truncate(6);
    let stale: Vec<Value> = stale_indices
        .into_iter()
        .map(|i| apps[i].to_base_json())
        .collect();
    let mut params = vec![SqlValue::Integer(now - 7 * DAY)];
    params.extend(scope.params());
    let week=query(conn,&format!("SELECT ps.app_id, ps.scraped_at, ps.changes_summary, a.name, a.iconUrl FROM privacy_snapshots ps JOIN apps a ON a.id=ps.app_id WHERE ps.changes_detected=1 AND ps.scraped_at > ? {} ORDER BY ps.scraped_at DESC LIMIT 8",scope.fragment("AND","a.id")),&params)?;
    let mut changes_week = 0;
    let mut activity = Vec::new();
    for row in week {
        let entries = entries(&row["changes_summary"])?;
        changes_week += entries.len();
        let mut out = json!({
"appId":row["app_id"],
"appName":row["name"],
"iconUrl":row["iconUrl"],
"scrapedAt":row["scraped_at"],
"addedCount":entries.iter().filter(|e|e["type"]=="added").count(),
"removedCount":entries.iter().filter(|e|e["type"]=="removed").count(),
"modifiedCount":entries.iter().filter(|e|e["type"]=="modified").count()});
        set_top(&mut out, top_change(&entries));
        activity.push(out);
    }
    Ok(json!({
"totalApps":apps.len(),
"totalCategories":total_categories,
"highRiskCount":high,
"moderateRiskCount":moderate,
"staleCount":stale_count,
"lastSyncedAt":last,
"changesThisWeek":changes_week,
"reviewable":reviewable,
"higherRisk":higher,
"stale":stale,
"recentActivity":activity,
"quiet":quiet}))
}

pub(super) fn universal_changelog(
    conn: &Connection,
    q: &super::routes_stats::Params,
) -> Result<Value> {
    use super::routes_stats::{get, nonnegative_int};
    let limit = nonnegative_int(get(q, "limit"))
        .unwrap_or(100.0)
        .clamp(1.0, 500.0) as usize;
    let offset = nonnegative_int(get(q, "offset")).unwrap_or(0.0) as usize;
    let mut clauses = vec!["s.changes_detected > 0"];
    let mut params = Vec::new();
    for (key, clause) in [("from", "s.scraped_at >= ?"), ("to", "s.scraped_at <= ?")] {
        if let Some(n) = nonnegative_int(get(q, key)) {
            clauses.push(clause);
            params.push(SqlValue::Real(n));
        }
    }
    if let Some(id) = get(q, "appId").filter(|s| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    }) {
        clauses.push("s.app_id = ?");
        params.push(SqlValue::Text(id.into()));
    }
    params.push(SqlValue::Integer((limit * 8).min(4000) as i64));
    let candidates=query(conn,&format!("SELECT s.id AS snapshot_id, s.app_id, a.name, a.iconUrl, a.developer, s.scraped_at, s.changes_summary, s.source, s.triggered_by FROM privacy_snapshots s JOIN apps a ON a.id=s.app_id WHERE {} ORDER BY s.scraped_at DESC LIMIT ?",clauses.join(" AND ")),&params)?;
    let csv = |raw: Option<&str>, valid: &[&str]| {
        raw.unwrap_or("")
            .split(',')
            .map(|s| s.trim_matches(is_js_whitespace))
            .filter(|s| valid.contains(s))
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let types = csv(
        get(q, "type"),
        &["added", "removed", "modified", "policy", "wayback"],
    );
    let categories = csv(
        get(q, "category"),
        &[
            "privacy-label",
            "privacy-policy",
            "wayback-attempt",
            "accessibility",
        ],
    );
    let mut all = Vec::new();
    for r in candidates {
        let entries = if truthy(&r["changes_summary"]) {
            match parse_json(&r["changes_summary"]) {
                Ok(v) => v,
                Err(_) => continue,
            }
        } else {
            json!([])
        };
        // Node's index loop skips objects/numbers with no length; null throws.
        if entries.is_null() {
            return Err("null changes".into());
        }
        let Some(entries) = entries.as_array() else {
            continue;
        };
        for (i, entry) in entries.iter().enumerate() {
            if (!types.is_empty() || !categories.is_empty()) && entry.is_null() {
                return Err("null change".into());
            }
            if !types.is_empty() && !types.iter().any(|t| entry["type"] == *t) {
                continue;
            }
            let category = entry["category"].as_str().unwrap_or("privacy-label");
            if !categories.is_empty() && !categories.iter().any(|c| c == category) {
                continue;
            }
            all.push(json!({
"id":format!("{}:{i}",text(&r["snapshot_id"])),
"appId":r["app_id"],
"appName":r["name"],
"appIconUrl":r["iconUrl"],
"appDeveloper":r["developer"],
"scrapedAt":r["scraped_at"],
"source":if r["source"]=="wayback" {"wayback"} else {"live"},
"triggeredBy":super::changelog::normalize_trigger(r["triggered_by"].as_str(),r["source"].as_str()),
"entry":entry}));
        }
    }
    let total = all.len();
    Ok(json!({"rows":all.into_iter().skip(offset).take(limit).collect::<Vec<_>>(),"total":total}))
}
