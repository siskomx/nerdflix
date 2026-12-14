use std::{
    collections::HashMap,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Extension, Json,
    extract::{Path as RoutePath, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use tokio::{
    io::AsyncWriteExt,
    process::{Child, ChildStdin},
    sync::{Notify, oneshot, watch},
    task::{JoinHandle, JoinSet},
};

use crate::{
    account::library_only,
    auth::{Principal, now_ms},
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
    live,
    relay::Relay,
    scanner::index_recording,
};

#[derive(Default)]
pub struct Recorder {
    control: Mutex<HashMap<i64, oneshot::Sender<()>>>,
    wake: Arc<Notify>,
    stopping: watch::Sender<bool>,
}

const STOPPED: &str = "the server stopped during the recording";

const ROW: &str =
    "id,channel_id channelId,channel,title,start,stop,status,error,rule_id ruleId,file";

pub fn routes(api: &mut Api) {
    use Access::Adults;
    api.route("/recordings", Method::GET, Adults, get(list));
    api.route("/recordings", Method::POST, Adults, post(schedule));
    api.route("/recordings/{id}", Method::DELETE, Adults, delete(remove));
    api.route(
        "/recordings/rules/{id}",
        Method::DELETE,
        Adults,
        delete(remove_rule),
    );
}

async fn list(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    with_db(state,|db,_|{
        let recordings=rows(db,&format!("SELECT {ROW} FROM recordings ORDER BY start DESC LIMIT 500"),[])?;
        let mut rules=rows(db,"SELECT r.id,r.channel_id channelId,c.name channel,r.title,r.keep,r.pad_before padBefore,r.pad_after padAfter,
            r.delete_watched deleteWatched FROM recording_rules r LEFT JOIN live_channels c ON c.id=r.channel_id ORDER BY r.title",[])?;
        for row in &mut rules{row["deleteWatched"]=json!(row["deleteWatched"]!=0);}
        Ok(Json(json!({"recordings":recordings,"rules":rules})))
    }).await
}

struct Options {
    keep: Option<i64>,
    before: i64,
    after: i64,
    watched: bool,
}

impl Options {
    fn parse(body: &Value) -> Self {
        let bounded = |key, max| {
            body[key]
                .as_f64()
                .or_else(|| body[key].as_str()?.parse().ok())
                .filter(|v| v.is_finite())
                .map_or(0, |v| (v.floor() as i64).clamp(0, max))
        };
        let keep = bounded("keep", 100);
        Self {
            keep: (keep > 0).then_some(keep),
            before: bounded("padBefore", 3600),
            after: bounded("padAfter", 3600),
            watched: body["deleteWatched"] == true,
        }
    }
}

enum ScheduleResult {
    Created(Value),
    NoChannel,
    NoTuner,
    Duplicate,
}

fn default_tuners() -> i64 {
    std::env::var("LIVE_MAX_PER_SOURCE")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|n| *n != 0)
        .unwrap_or(2)
        .max(1)
}

fn add(
    db: &Connection,
    channel: i64,
    title: &str,
    start: i64,
    stop: i64,
    rule: Option<i64>,
) -> ApiResult<ScheduleResult> {
    let source = db
        .query_row(
            "SELECT c.source_id,c.name,coalesce(s.max_conn,?) FROM live_channels c
        JOIN live_sources s ON s.id=c.source_id WHERE c.id=?",
            params![default_tuners(), channel],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((source, name, tuners)) = source else {
        return Ok(ScheduleResult::NoChannel);
    };
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM recordings WHERE channel_id=? AND start=?)",
        params![channel, start],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(ScheduleResult::Duplicate);
    }
    let busy: Vec<(i64, i64)> = db
        .prepare(
            "SELECT r.start,r.stop FROM recordings r JOIN live_channels c ON c.id=r.channel_id
        WHERE r.status IN ('scheduled','recording') AND c.source_id=? AND r.start<? AND r.stop>?",
        )?
        .query_map(params![source, stop, start], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    if std::iter::once(start)
        .chain(busy.iter().map(|(start, _)| *start))
        .filter(|t| *t >= start && *t < stop)
        .any(|t| busy.iter().filter(|(a, b)| *a <= t && *b > t).count() as i64 >= tuners)
    {
        return Ok(ScheduleResult::NoTuner);
    }
    let id=db.prepare("INSERT INTO recordings (channel_id,channel,title,start,stop,rule_id) VALUES (?,?,?,?,?,?)")?
        .insert(params![channel,name,title,start,stop,rule])?;
    Ok(ScheduleResult::Created(
        rows(
            db,
            &format!("SELECT {ROW} FROM recordings WHERE id=?"),
            [id],
        )?
        .pop()
        .ok_or_else(ApiError::missing)?,
    ))
}

async fn schedule(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult<Response> {
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let title: String = body["title"]
        .as_str()
        .unwrap_or("")
        .trim()
        .chars()
        .take(200)
        .collect();
    let (Some(channel), Some(start), Some(stop)) = (
        body["channelId"].as_i64(),
        body["start"].as_f64(),
        body["stop"].as_f64(),
    ) else {
        return Err(ApiError::bad(
            "channelId, title, start and stop are required",
        ));
    };
    if title.is_empty() {
        return Err(ApiError::bad(
            "channelId, title, start and stop are required",
        ));
    }
    let (start, stop) = (start.floor() as i64, stop.floor() as i64);
    let now = now_ms();
    if stop <= start || stop.saturating_sub(start) > 12 * 3_600_000 || stop <= now {
        return Err(ApiError::bad(
            "the programme must end in the future and last at most 12 hours",
        ));
    }
    let options = Options::parse(&body);
    let series = body["series"] == true;
    let result=with_db(state.clone(),move|db,_|{
        let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let rule=if series{Some(tx.query_row("INSERT INTO recording_rules (channel_id,title,keep,pad_before,pad_after,delete_watched) VALUES (?,?,?,?,?,?)
            ON CONFLICT(channel_id,title) DO UPDATE SET keep=excluded.keep,pad_before=excluded.pad_before,pad_after=excluded.pad_after,delete_watched=excluded.delete_watched
            RETURNING id",params![channel,title,options.keep,options.before,options.after,options.watched],|row|row.get::<_,i64>(0))?)}else{None};
        let result=add(&tx,channel,&title,start.saturating_sub(options.before*1000),stop.saturating_add(options.after*1000),rule)?;
        if matches!(result,ScheduleResult::Created(_)){tx.commit()?;}
        Ok(result)
    }).await?;
    match result {
        ScheduleResult::Created(row) => {
            if row["start"].as_i64().is_some_and(|start| start <= now) {
                state.recorder.wake.notify_one();
            }
            Ok(Json(row).into_response())
        }
        ScheduleResult::NoChannel => Err(ApiError::not_found("unknown channel")),
        ScheduleResult::NoTuner => Ok((
            StatusCode::CONFLICT,
            Json(json!({"error":"not enough tuners free at that time"})),
        )
            .into_response()),
        ScheduleResult::Duplicate => Ok((
            StatusCode::CONFLICT,
            Json(json!({"error":"already scheduled"})),
        )
            .into_response()),
    }
}

async fn remove(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult {
    library_only(p)?;
    with_db(state,move|db,state|{
        if db.execute("UPDATE recordings SET status='cancelled' WHERE id=? AND status IN ('scheduled','recording')",[id])?>0{
            if let Some(cancel)=state.recorder.control.lock().unwrap().remove(&id){let _=cancel.send(());}
        }else if db.execute("DELETE FROM recordings WHERE id=?",[id])?==0{return Err(ApiError::missing());}
        Ok(ok())
    }).await
}

async fn remove_rule(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult {
    library_only(p)?;
    with_db(state, move |db, _| {
        if db.execute("DELETE FROM recording_rules WHERE id=?", [id])? == 0 {
            return Err(ApiError::missing());
        }
        Ok(ok())
    })
    .await
}

pub fn start(state: &Shared) -> JoinHandle<()> {
    let wake = state.recorder.wake.clone();
    let mut stopping = state.recorder.stopping.subscribe();
    let state = Arc::downgrade(state);
    tokio::spawn(async move {
        if let Some(state) = state.upgrade()
            && recover_staging(state).await.is_err()
        {
            eprintln!("Nerdflix interrupted recording recovery failed");
        }
        let mut workers = JoinSet::new();
        let mut interval = tokio::time::interval(Duration::from_secs(15));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                biased;
                _ = wait_for_stop(&mut stopping) => break,
                result = workers.join_next(), if !workers.is_empty() => {
                    if let Some(Err(error)) = result {
                        eprintln!("Nerdflix recording worker failed: {error}");
                    }
                    continue;
                }
                _ = interval.tick() => {}
                _ = wake.notified() => {}
            }
            let Some(state) = state.upgrade() else {
                break;
            };
            if tick(state, &mut workers).await.is_err() {
                eprintln!("Nerdflix recording scheduler failed");
            }
        }
        while let Some(result) = workers.join_next().await {
            if let Err(error) = result {
                eprintln!("Nerdflix recording worker failed: {error}");
            }
        }
    })
}

impl Recorder {
    pub fn stop(&self) {
        self.stopping.send_replace(true);
    }
}

async fn wait_for_stop(stopping: &mut watch::Receiver<bool>) {
    let _ = stopping.wait_for(|stopping| *stopping).await;
}

async fn recover_staging(state: Shared) -> ApiResult<()> {
    let dir = Path::new(&state.media_root).join("Recordings");
    let directory = dir.to_string_lossy().into_owned();
    let names = with_db(state.clone(), |db, _| {
        db.execute(
            "UPDATE recordings SET status='failed',error=? WHERE status='recording'",
            [STOPPED],
        )?;
        let mut select = db.prepare("SELECT name FROM recording_staging WHERE directory=?")?;
        let names = select
            .query_map([directory], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(names)
    })
    .await?;
    if names.is_empty()
        || !tokio::fs::metadata(&dir)
            .await
            .is_ok_and(|info| info.is_dir())
    {
        return Ok(());
    }
    for name in names {
        if !name
            .strip_prefix(".recording-")
            .and_then(|name| name.strip_suffix(".part"))
            .is_some_and(|id| id.len() == 32 && id.bytes().all(|c| c.is_ascii_hexdigit()))
        {
            continue;
        }
        let path = dir.join(&name);
        let removed = match tokio::fs::symlink_metadata(&path).await {
            Ok(info) if info.is_file() => tokio::fs::remove_file(path).await.is_ok(),
            Err(error) if error.kind() == ErrorKind::NotFound => true,
            _ => false,
        };
        if removed {
            forget_staging(state.clone(), name).await?;
        }
    }
    Ok(())
}

async fn forget_staging(state: Shared, name: String) -> ApiResult<()> {
    with_db(state, move |db, _| {
        db.execute("DELETE FROM recording_staging WHERE name=?", [name])?;
        Ok(())
    })
    .await
}

fn expand(db: &Connection, now: i64) -> ApiResult<()> {
    for rule in rows(db, "SELECT * FROM recording_rules", [])? {
        let channel = rule["channel_id"].as_i64().unwrap();
        let title = rule["title"].as_str().unwrap_or("");
        for entry in rows(db,"SELECT e.start,e.stop FROM live_channels c JOIN live_epg e ON e.source_id=c.source_id AND e.epg_id=c.epg_id
            WHERE c.id=? AND lower(e.title)=lower(?) AND e.start>? AND e.start<? ORDER BY e.start",params![channel,title,now,now+7*86_400_000])?{
            add(db,channel,title,
                entry["start"].as_i64().unwrap().saturating_sub(rule["pad_before"].as_i64().unwrap_or(0).saturating_mul(1000)),
                entry["stop"].as_i64().unwrap().saturating_add(rule["pad_after"].as_i64().unwrap_or(0).saturating_mul(1000)),rule["id"].as_i64())?;
        }
    }
    Ok(())
}

async fn tick(state: Shared, workers: &mut JoinSet<()>) -> ApiResult<()> {
    let due=with_db(state.clone(),|db,state|{
        let now=now_ms();
        let tx=db.transaction()?;
        expand(&tx,now)?;
        tx.execute("UPDATE recordings SET status='failed',error='missed: the recording never started' WHERE status='scheduled' AND stop<=?",[now])?;
        let due=rows(&tx,&format!("SELECT {ROW} FROM recordings WHERE status='scheduled' AND start<=?1 AND stop>?1 ORDER BY start"),[now])?;
        tx.commit()?;
        prune(db,&Path::new(&state.media_root).join("Recordings"))?;
        Ok(due)
    }).await?;
    for row in due {
        if *state.recorder.stopping.borrow() {
            break;
        }
        begin(state.clone(), row, workers).await?;
    }
    Ok(())
}

fn filename(title: &str, start: i64) -> String {
    let clean: String = title
        .chars()
        .map(|c| {
            if c.is_control() || "\\/:*?\"<>|".contains(c) {
                ' '
            } else {
                c
            }
        })
        .collect();
    let mut clean: String = clean
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(80)
        .collect();
    if clean.is_empty() {
        clean = "Recording".into();
    }
    let time = chrono::DateTime::from_timestamp_millis(start).unwrap_or_default();
    format!("{clean} {}.mkv", time.format("%Y-%m-%d %H%M"))
}

fn safe_file(dir: &Path, name: &str) -> Option<PathBuf> {
    if name.starts_with('.') || name.contains(['/', '\\']) || !name.ends_with(".mkv") {
        return None;
    }
    Some(dir.join(name))
}

fn prune(db: &mut Connection, dir: &Path) -> ApiResult<()> {
    for rule in rows(db, "SELECT id,keep,delete_watched FROM recording_rules", [])? {
        let recordings = rows(
            db,
            "SELECT id,file FROM recordings WHERE rule_id=? AND status='done' ORDER BY start DESC",
            [rule["id"].as_i64()],
        )?;
        for (index, row) in recordings.into_iter().enumerate() {
            let Some(path) = row["file"].as_str().and_then(|file| safe_file(dir, file)) else {
                continue;
            };
            let Some(path_str) = path.to_str() else {
                continue;
            };
            let over = rule["keep"]
                .as_u64()
                .is_some_and(|keep| index as u64 >= keep);
            let watched = rule["delete_watched"] == 1
                && db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM media m JOIN progress p ON p.media_id=m.id
                WHERE m.path=? AND p.watched=1)",
                    [path_str],
                    |r| r.get::<_, bool>(0),
                )?;
            if !over && !watched {
                continue;
            }
            if let Err(error) = std::fs::remove_file(&path)
                && error.kind() != std::io::ErrorKind::NotFound
            {
                continue;
            }
            let tx = db.transaction()?;
            tx.execute("DELETE FROM media WHERE path=?", [path_str])?;
            tx.execute("DELETE FROM recordings WHERE id=?", [row["id"].as_i64()])?;
            tx.commit()?;
        }
    }
    Ok(())
}

async fn fail(state: Shared, id: i64, status: &'static str) -> ApiResult<()> {
    with_db(state,move|db,_|{
        db.execute("UPDATE recordings SET status='failed',error=? WHERE id=? AND status IN ('scheduled','recording')",params![status,id])?;
        Ok(())
    }).await
}

async fn begin(state: Shared, row: Value, workers: &mut JoinSet<()>) -> ApiResult<()> {
    let id = row["id"].as_i64().unwrap();
    let channel = row["channelId"].as_i64().unwrap();
    let stop = row["stop"].as_i64().unwrap();
    let mut stopping = state.recorder.stopping.subscribe();
    let stream = tokio::select! {
        biased;
        _ = wait_for_stop(&mut stopping) => return Ok(()),
        stream = live::resolve(state.clone(), channel) => stream,
    };
    let Ok(stream) = stream else {
        return fail(state, id, "the channel is unavailable").await;
    };
    let Some(tuner) = state.playback.reserve_tuner(stream.source, stream.max) else {
        return Ok(());
    };
    let dir = Path::new(&state.media_root).join("Recordings");
    if tokio::fs::create_dir_all(&dir).await.is_err() {
        return fail(
            state,
            id,
            "the media folder is read-only: set MEDIA_MODE=rw to record",
        )
        .await;
    }
    let Some(seconds) = stop
        .checked_sub(now_ms())
        .filter(|delta| *delta > 0)
        .map(|delta| (delta + 999) / 1000)
    else {
        return Ok(());
    };
    let proposed = filename(
        row["title"].as_str().unwrap_or(""),
        row["start"].as_i64().unwrap_or(0),
    );
    let file = if tokio::fs::try_exists(dir.join(&proposed))
        .await
        .unwrap_or(false)
    {
        format!("{} ({id}).mkv", proposed.trim_end_matches(".mkv"))
    } else {
        proposed
    };
    let relay = Relay::start(stream.url, stream.trusted)
        .await
        .map_err(ApiError::internal)?;
    let dst = dir.join(&file);
    let (send, stop_signal) = oneshot::channel();
    let staged = with_db(state.clone(), move |db, state| {
        if *state.recorder.stopping.borrow() {
            return Ok(false);
        }
        let changed = db.execute(
            "UPDATE recordings SET status='recording',file=? WHERE id=? AND status='scheduled'",
            params![file, id],
        )? > 0;
        if changed {
            state.recorder.control.lock().unwrap().insert(id, send);
        }
        Ok(changed)
    })
    .await?;
    if !staged {
        return Ok(());
    }
    workers.spawn(async move {
        let _tuner = tuner;
        if record(state.clone(), id, relay, seconds, stop_signal, dst)
            .await
            .is_err()
        {
            let _ = fail(state.clone(), id, "no signal from the channel").await;
        }
        state.recorder.control.lock().unwrap().remove(&id);
    });
    Ok(())
}

async fn record(
    state: Shared,
    id: i64,
    relay: Relay,
    seconds: i64,
    stop: oneshot::Receiver<()>,
    dst: PathBuf,
) -> ApiResult<()> {
    if *state.recorder.stopping.borrow() {
        return fail(state, id, STOPPED).await;
    }
    let dir = dst.parent().ok_or_else(ApiError::missing)?;
    let name = format!(
        ".recording-{}.part",
        hex::encode(rand::random::<[u8; 16]>())
    );
    let path = dir.join(&name);
    let directory = dir.to_string_lossy().into_owned();
    let registered = name.clone();
    with_db(state.clone(), move |db, _| {
        db.execute(
            "INSERT INTO recording_staging(name,directory) VALUES (?,?)",
            params![registered, directory],
        )?;
        Ok(())
    })
    .await?;
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    if let Err(error) = options.open(&path).await {
        let _ = forget_staging(state, name).await;
        return Err(ApiError::internal(error));
    }
    let staging = tempfile::TempPath::try_from_path(path.clone()).map_err(ApiError::internal)?;
    let result = capture(state.clone(), id, relay, seconds, stop, dst, staging).await;
    if tokio::fs::symlink_metadata(&path)
        .await
        .is_err_and(|error| error.kind() == ErrorKind::NotFound)
    {
        let _ = forget_staging(state, name).await;
    }
    result
}

async fn capture(
    state: Shared,
    id: i64,
    relay: Relay,
    seconds: i64,
    mut stop: oneshot::Receiver<()>,
    dst: PathBuf,
    staging: tempfile::TempPath,
) -> ApiResult<()> {
    let mut stopping = state.recorder.stopping.subscribe();
    if *stopping.borrow() {
        return fail(state, id, STOPPED).await;
    }
    let dir = dst.parent().ok_or_else(ApiError::missing)?.to_owned();
    let mut child = state
        .playback
        .record(&relay, seconds, &staging)
        .map_err(ApiError::internal)?;
    let mut input = child.stdin.take();
    let interrupted = tokio::select! {
        biased;
        _ = wait_for_stop(&mut stopping) => {
            if !stop_capture(&mut child, input.take()).await {
                return fail(state, id, STOPPED).await;
            }
            true
        }
        result = tokio::time::timeout(Duration::from_secs((seconds+30) as u64), child.wait()) => {
            if !result.is_ok_and(|result| result.is_ok()) {
                let _ = child.kill().await;
            }
            false
        }
        _ = &mut stop => {
            stop_capture(&mut child, input.take()).await;
            false
        }
    };
    let size = tokio::fs::metadata(&staging)
        .await
        .map_err(ApiError::internal)?
        .len();
    if size == 0 {
        return fail(
            state,
            id,
            if interrupted {
                STOPPED
            } else {
                "no signal from the channel"
            },
        )
        .await;
    }
    let output = dst.clone();
    tokio::task::spawn_blocking(move || staging.persist_noclobber(output))
        .await
        .map_err(ApiError::internal)?
        .map_err(ApiError::internal)?;
    with_db(state, move |db, _| {
        finish_recording(db, id, &dst, size, &dir)
    })
    .await
}

async fn stop_capture(child: &mut Child, input: Option<ChildStdin>) -> bool {
    if let Some(mut input) = input {
        let _ = input.write_all(b"q\n").await;
    }
    match tokio::time::timeout(Duration::from_secs(3), child.wait()).await {
        Ok(Ok(status)) => status.success(),
        _ => {
            let _ = child.kill().await;
            false
        }
    }
}

fn finish_recording(
    db: &mut Connection,
    id: i64,
    dst: &Path,
    size: u64,
    dir: &Path,
) -> ApiResult<()> {
    let tx = db.transaction()?;
    if tx.execute(
        "UPDATE recordings SET status='done' WHERE id=? AND status='recording'",
        [id],
    )? == 0
    {
        // Keep the captured bytes after cancellation, but skip completion effects.
        return Ok(());
    }
    index_recording(&tx, dst, size)?;
    tx.commit()?;
    prune(db, dir)
}

#[test]
fn cancelled_recording_skips_catalog_and_retention() {
    let mut db = crate::db::open(Path::new(":memory:")).unwrap();
    db.execute_batch(
        "INSERT INTO recordings(id, channel_id, channel, title, start, stop, status)
        VALUES (1, 1, 'A', 'Show', 10, 20, 'cancelled');
        INSERT INTO recording_rules(id,channel_id,title,keep) VALUES(1,1,'A',1);
        INSERT INTO recordings(channel_id,channel,title,start,stop,status,rule_id,file)
        VALUES(1,'A','Show',1,2,'done',1,'older.mkv'),(1,'A','Show',3,4,'done',1,'newer.mkv')",
    )
    .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let older = dir.path().join("older.mkv");
    std::fs::write(&older, b"test").unwrap();
    finish_recording(&mut db, 1, &dir.path().join("partial.mkv"), 20, dir.path()).unwrap();
    assert!(older.exists());
    assert_eq!(
        db.query_row("SELECT count(*) FROM media", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT status FROM recordings WHERE id=1", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "cancelled"
    );
}

#[test]
fn retention_removes_old_and_watched_recordings_from_disk_and_catalog() {
    let mut db = crate::db::open(Path::new(":memory:")).unwrap();
    let directory = tempfile::tempdir().unwrap();
    db.execute(
        "INSERT INTO recording_rules (id, channel_id, title, keep, delete_watched)
        VALUES (1, 1, 'Fixture show', 2, 1)",
        [],
    )
    .unwrap();
    for id in 1_i64..=4 {
        let name = format!("recording {id}.mkv");
        let file = directory.path().join(&name);
        std::fs::write(&file, b"fixture").unwrap();
        db.execute(
            "INSERT INTO recordings (id, channel_id, channel, title, start, stop, status, rule_id, file)
            VALUES (?1, 1, 'A', 'Fixture show', ?1, ?2, 'done', 1, ?3)",
            params![id, id + 1, name],
        )
        .unwrap();
        db.execute(
            "INSERT INTO media (id, path, title, kind, size) VALUES (?, ?, 'Fixture show', 'video', 7)",
            params![id, file.to_str().unwrap()],
        )
        .unwrap();
    }
    db.execute(
        "INSERT INTO progress (profile_id, media_id, pos, duration, watched, updated)
        VALUES (1, 3, 60, 60, 1, 1000)",
        [],
    )
    .unwrap();

    prune(&mut db, directory.path()).unwrap();
    prune(&mut db, directory.path()).unwrap();

    for id in 1..=4 {
        let remaining = id == 4;
        assert_eq!(
            directory
                .path()
                .join(format!("recording {id}.mkv"))
                .exists(),
            remaining
        );
        for table in ["recordings", "media"] {
            let sql = format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?)");
            assert_eq!(
                db.query_row(&sql, [id], |row| row.get::<_, bool>(0))
                    .unwrap(),
                remaining
            );
        }
    }
    assert_eq!(
        db.query_row("SELECT count(*) FROM progress", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0,
    );
}
