//! Grouped alternatives and the whole-install Markdown export.
use super::{
    grid_meta, review,
    scope::Scope,
    stats::{query, text, Result},
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::HashMap;

fn snapshots_for(
    conn: &Connection,
    app_ids: &[String],
) -> rusqlite::Result<HashMap<String, Vec<Value>>> {
    let mut types_by_app: HashMap<String, Vec<(String, Value, Value)>> = HashMap::new();
    let mut type_ids: Vec<String> = Vec::new();
    for chunk in app_ids.chunks(500) {
        let sql = format!(
            "SELECT id, app_id, identifier, title FROM privacy_types WHERE app_id IN ({})",
            vec!["?"; chunk.len()].join(", ")
        );
        let mut stmt = conn.prepare(&sql)?;
        let params: Vec<&dyn rusqlite::ToSql> =
            chunk.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
        let rows = stmt.query_map(params.as_slice(), |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                super::row::column(r, "identifier")?,
                super::row::column(r, "title")?,
            ))
        })?;
        for row in rows {
            let (id, app_id, identifier, title) = row?;
            type_ids.push(id.clone());
            types_by_app
                .entry(app_id)
                .or_default()
                .push((id, identifier, title));
        }
    }

    let mut cats_by_type: HashMap<String, Vec<Value>> = HashMap::new();
    for chunk in type_ids.chunks(500) {
        let sql = format!(
            "SELECT type_id, identifier, title FROM privacy_categories WHERE type_id IN ({})",
            vec!["?"; chunk.len()].join(", ")
        );
        let mut stmt = conn.prepare(&sql)?;
        let params: Vec<&dyn rusqlite::ToSql> =
            chunk.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
        let rows = stmt.query_map(params.as_slice(), |r| {
            Ok((
                r.get::<_, String>(0)?,
                super::row::column(r, "identifier")?,
                super::row::column(r, "title")?,
            ))
        })?;
        for row in rows {
            let (type_id, identifier, title) = row?;
            cats_by_type
                .entry(type_id)
                .or_default()
                .push(json!({"identifier": identifier, "title": title}));
        }
    }

    let mut out = HashMap::new();
    for (app_id, types) in types_by_app {
        let built: Vec<Value> = types
            .into_iter()
            .map(|(tid, identifier, title)| {
                let categories = cats_by_type.remove(&tid).unwrap_or_default();
                json!({"identifier": identifier, "title": title, "categories": categories})
            })
            .collect();
        out.insert(app_id, built);
    }
    Ok(out)
}
pub(super) fn groups(conn: &Connection, scope: &Scope) -> Result<Vec<Value>> {
    let rows = query(conn, &format!("SELECT s.*, CASE WHEN t.id IS NULL THEN 0 ELSE 1 END AS candidate_is_tracked, t.priceFormatted AS candidate_price_formatted, t.priceCurrency AS candidate_price_currency, t.hasIap AS candidate_has_iap, a.name AS source_name, a.iconUrl AS source_icon, a.developer AS source_developer, a.priceFormatted AS source_price_formatted, a.priceCurrency AS source_price_currency, a.hasIap AS source_has_iap FROM shortlist_entries s JOIN apps a ON a.id = s.source_app_id LEFT JOIN apps t ON t.id = s.candidate_apple_id{} ORDER BY s.added_at DESC",scope.fragment("WHERE","a.id")), &scope.params())?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let mut source_ids: Vec<String> = Vec::new();
    let mut seen_sources = std::collections::HashSet::new();
    let mut footprint_ids: Vec<String> = Vec::new();
    let mut seen_fp = std::collections::HashSet::new();
    for r in &rows {
        let src = text(&r["source_app_id"]);
        if seen_sources.insert(src.to_owned()) {
            source_ids.push(src.to_owned());
        }
        if seen_fp.insert(src.to_owned()) {
            footprint_ids.push(src.to_owned());
        }
        let cand = text(&r["candidate_apple_id"]);
        if !cand.is_empty() && seen_fp.insert(cand.to_owned()) {
            footprint_ids.push(cand.to_owned());
        }
    }
    let (badges, mismatches) = grid_meta::shortlist_profile_maps_for(conn, Some(&footprint_ids))?;
    let mut snaps = snapshots_for(conn, &source_ids).unwrap_or_default();
    // Vec, not a JS object: numeric app IDs must retain insertion order.
    let mut groups: Vec<Value> = Vec::new();
    let mut by_app = HashMap::new();
    for r in rows {
        let id = text(&r["source_app_id"]);
        let index = match by_app.get(id).copied() {
            Some(i) => i,
            None => {
                let mut source = json!({"id":r["source_app_id"],"name":r["source_name"],"iconUrl":r["source_icon"].as_str().unwrap_or(""),"developer":r["source_developer"].as_str().unwrap_or("")});
                if let Some(types) = snaps.remove(id) {
                    if !types.is_empty() {
                        source["privacyTypes"] = json!(types);
                    }
                }
                if let Some(mismatch) = mismatches.get(id) {
                    source["profileMismatch"] = mismatch.clone();
                }
                source["priceFormatted"] = r["source_price_formatted"].clone();
                source["priceCurrency"] = r["source_price_currency"].clone();
                source["hasIap"] = r["source_has_iap"].clone();
                by_app.insert(id.to_owned(), groups.len());
                groups.push(json!({"sourceApp":source,"entries":[]}));
                groups.len() - 1
            }
        };
        groups[index]["entries"]
            .as_array_mut()
            .unwrap()
            .push(review::shortlist_entry(&r, &badges));
    }
    Ok(groups)
}
pub(super) fn list(conn: &Connection, scope: &Scope) -> Result<Value> {
    let groups = groups(conn, scope)?;
    let pairs = query(
        conn,
        "SELECT source_app_id,candidate_apple_id FROM shortlist_entries",
        &[],
    )?
    .into_iter()
    .map(|r| json!({"sourceAppId":r["source_app_id"],"candidateAppleId":r["candidate_apple_id"]}))
    .collect::<Vec<_>>();
    let total = if scope.all() {
        query(conn, "SELECT COUNT(*) AS n FROM shortlist_entries", &[])?[0]["n"].clone()
    } else {
        json!(groups
            .iter()
            .map(|g| g["entries"].as_array().unwrap().len())
            .sum::<usize>())
    };
    Ok(json!({"groups":groups,"pairs":pairs,"total":total}))
}
pub(super) fn markdown(groups: &[Value], date: &str) -> String {
    if groups.is_empty() {
        return "# App alternatives shortlist\n\n_No alternatives shortlisted yet._\n".into();
    }
    let mut lines = vec![
        "# App alternatives shortlist".into(),
        "".into(),
        format!("_Exported {date} from privacytracker._"),
        "".into(),
    ];
    for group in groups {
        let source = &group["sourceApp"];
        let dev = text(&source["developer"]);
        lines.push(format!(
            "## Alternatives to {}{}",
            text(&source["name"]),
            if dev.is_empty() {
                String::new()
            } else {
                format!(" · {dev}")
            }
        ));
        lines.push("".into());
        for e in group["entries"].as_array().unwrap() {
            let dev = text(&e["candidateDeveloper"]);
            let modes = e["modes"]
                .as_array()
                .unwrap()
                .iter()
                .map(text)
                .collect::<Vec<_>>();
            lines.push(format!(
                "- [{}]({}){}{}{}",
                text(&e["candidateName"]),
                text(&e["candidateStoreUrl"]),
                if dev.is_empty() {
                    String::new()
                } else {
                    format!(" — {dev}")
                },
                if e["candidateIsTracked"] == true {
                    " _(tracked)_"
                } else {
                    ""
                },
                if modes == ["privacy"] {
                    String::new()
                } else {
                    format!(" _(saved for {})_", modes.join(" + "))
                }
            ));
            let note = text(&e["note"]);
            if !note.is_empty() {
                lines.push(format!("  - {note}"));
            }
        }
        lines.push("".into());
    }
    lines.join("\n")
}
