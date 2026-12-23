//! Allowed hours and a daily limit for a profile. Time counts while video plays.
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use chrono::{NaiveDate, Timelike};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use crate::{
    db::setting,
    http::{ApiError, ApiResult, AppState},
};

/// A longer silence than this means that nobody was watching in between.
const GAP: Duration = Duration::from_secs(45);

/// When each profile last reported playback.
pub type Clock = Mutex<HashMap<i64, Instant>>;

/// The household's day and hour. A container usually runs in UTC, so the admin's browser saves its zone.
fn local_now(db: &Connection) -> rusqlite::Result<(NaiveDate, i64)> {
    let zone = setting(db, "timezone")?.and_then(|name| name.parse::<chrono_tz::Tz>().ok());
    Ok(match zone {
        Some(zone) => {
            let now = chrono::Utc::now().with_timezone(&zone);
            (now.date_naive(), i64::from(now.hour()))
        }
        None => {
            let now = chrono::Local::now();
            (now.date_naive(), i64::from(now.hour()))
        }
    })
}

type Limits = (Option<i64>, Option<i64>, Option<i64>);

fn limits(db: &Connection, profile: i64) -> rusqlite::Result<Limits> {
    Ok(db
        .query_row(
            "SELECT hours_from, hours_to, daily_minutes FROM profiles WHERE id = ?",
            [profile],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?
        .unwrap_or_default())
}

fn used(db: &Connection, profile: i64, day: NaiveDate) -> rusqlite::Result<f64> {
    Ok(db
        .query_row(
            "SELECT seconds FROM watch_time WHERE profile_id = ? AND day = ?",
            params![profile, day.to_string()],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(0.0))
}

fn within(from: i64, to: i64, hour: i64) -> bool {
    if from < to {
        from <= hour && hour < to
    } else {
        from == to || hour >= from || hour < to
    }
}

/// Why this profile cannot play now, if so. Music has no daily limit.
pub fn blocked(db: &Connection, profile: i64, video: bool) -> rusqlite::Result<Option<String>> {
    let (from, to, minutes) = limits(db, profile)?;
    if from.is_none() && minutes.is_none() {
        return Ok(None);
    }
    let (day, hour) = local_now(db)?;
    if let (Some(from), Some(to)) = (from, to)
        && !within(from, to, hour)
    {
        return Ok(Some(format!(
            "this profile can play between {from}:00 and {to}:00"
        )));
    }
    if let Some(minutes) = minutes.filter(|_| video)
        && used(db, profile, day)? >= minutes as f64 * 60.0
    {
        return Ok(Some(format!(
            "today's watching time ({minutes} min) is used up"
        )));
    }
    Ok(None)
}

pub fn check(db: &Connection, profile: i64, video: bool) -> ApiResult<()> {
    match blocked(db, profile, video)? {
        Some(reason) => Err(ApiError::forbidden(reason)),
        None => Ok(()),
    }
}

/// Counts the time since this profile's last report. Two devices at once count once.
pub fn note(db: &Connection, state: &AppState, profile: i64) -> rusqlite::Result<()> {
    if limits(db, profile)?.2.is_none() {
        return Ok(());
    }
    let elapsed = {
        let mut clock = state.screen.lock().unwrap();
        let now = Instant::now();
        clock
            .insert(profile, now)
            .map_or(Duration::ZERO, |last| now - last)
    };
    if elapsed.is_zero() || elapsed > GAP {
        return Ok(());
    }
    add(db, profile, elapsed.as_secs_f64())
}

/// Negative seconds give extra time today.
pub fn add(db: &Connection, profile: i64, seconds: f64) -> rusqlite::Result<()> {
    let (day, _) = local_now(db)?;
    db.execute(
        "DELETE FROM watch_time WHERE profile_id = ? AND day < ?",
        params![profile, (day - chrono::Days::new(30)).to_string()],
    )?;
    db.execute(
        "INSERT INTO watch_time (profile_id, day, seconds) VALUES (?, ?, ?)
         ON CONFLICT(profile_id, day) DO UPDATE SET seconds = seconds + excluded.seconds",
        params![profile, day.to_string(), seconds],
    )?;
    Ok(())
}

/// Limit and use today, or None for a profile without a daily limit.
pub fn today(db: &Connection, profile: i64) -> rusqlite::Result<Option<Value>> {
    let Some(minutes) = limits(db, profile)?.2 else {
        return Ok(None);
    };
    let seconds = used(db, profile, local_now(db)?.0)?;
    let left = (minutes as f64 - seconds / 60.0).max(0.0).ceil();
    Ok(Some(
        json!({ "limitMinutes": minutes, "leftMinutes": left as i64 }),
    ))
}

#[cfg(test)]
#[test]
fn overnight_hours_and_same_day_hours() {
    for (from, to, hour, open) in [
        (7, 20, 7, true),
        (7, 20, 20, false),
        (22, 6, 23, true),
        (22, 6, 5, true),
        (22, 6, 12, false),
    ] {
        assert_eq!(within(from, to, hour), open, "{from}-{to} at {hour}");
    }
}
