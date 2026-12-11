//! Port of `lib/scheduler.ts`'s `getSetting` — the key/value read every
//! settings-backed route goes through.
//!
//! Returns a `Result` rather than swallowing errors, because the Node routes
//! do NOT agree on what a failure means: `/api/date-format` wraps the read in
//! a try/catch and answers 200 with the default, while others let it
//! propagate. Each handler decides, exactly as its Node counterpart does.

use std::collections::HashMap;

use rusqlite::OptionalExtension;

use super::AppState;

pub fn get_setting(state: &AppState, key: &str, default: &str) -> rusqlite::Result<String> {
    let conn = state.db();
    get_setting_with(&conn, key, default)
}

/// Read several `app_settings` keys in a single `WHERE key IN (...)` query
/// while holding the connection lock once. Missing keys are simply absent from
/// the returned map.
pub fn get_settings_map(
    conn: &rusqlite::Connection,
    keys: &[&str],
) -> rusqlite::Result<HashMap<String, String>> {
    let mut map = HashMap::with_capacity(keys.len());
    if keys.is_empty() {
        return Ok(map);
    }
    let placeholders = vec!["?"; keys.len()].join(", ");
    let sql = format!("SELECT key, value FROM app_settings WHERE key IN ({placeholders})");
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(keys.iter().copied()), |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (k, v) = row?;
        map.insert(k, v);
    }
    Ok(map)
}

/// Port of `setSetting` — `INSERT OR REPLACE`, so the row is rewritten
/// rather than updated in place. Lock-held variant only: the single caller
/// so far (`/api/settings/desktop` marking the runtime) already holds it.
pub fn set_setting_with(
    conn: &rusqlite::Connection,
    key: &str,
    value: &str,
) -> rusqlite::Result<()> {
    conn.prepare_cached("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)")?
        .execute([key, value])?;
    Ok(())
}

/// The same read for a handler that already holds the connection lock —
/// calling `get_setting` there would deadlock on the mutex.
pub fn get_setting_with(
    conn: &rusqlite::Connection,
    key: &str,
    default: &str,
) -> rusqlite::Result<String> {
    let value: Option<String> = conn
        .prepare_cached("SELECT value FROM app_settings WHERE key = ?")?
        .query_row([key], |row| row.get(0))
        .optional()?;
    Ok(value.unwrap_or_else(|| default.to_string()))
}
