use crate::{
    account::library_only,
    auth::Principal,
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, with_db},
    playback::{input, run_output},
};
use axum::{Extension, Json, extract::State, http::Method, routing::post};
use rusqlite::params;
use serde_json::json;
use std::{collections::HashMap, path::Path, sync::Arc};

const HOP: usize = 800;
const RATE: usize = 8000;
const BANDS: [u32; 9] = [250, 400, 640, 1000, 1500, 2200, 2800, 3300, 3700];

pub fn routes(api: &mut Api) {
    api.route(
        "/library/detect-markers",
        Method::POST,
        Access::Adults,
        post(detect),
    );
}

fn fingerprint(pcm: &[u8]) -> Vec<u8> {
    let data: Vec<i16> = pcm
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    let coefficients =
        BANDS.map(|f| 2.0 * (2.0 * std::f64::consts::PI * f64::from(f) / RATE as f64).cos());
    let power = |frame: &[i16]| {
        coefficients.map(|w| {
            let (mut a, mut b) = (0.0, 0.0);
            for sample in frame {
                let next = f64::from(*sample) + w * a - b;
                b = a;
                a = next;
            }
            (a * a + b * b - w * a * b).max(1.0).ln()
        })
    };
    let mut prev = None::<[f64; 9]>;
    let mut series = Vec::with_capacity(data.len() / HOP);
    for samples in data.as_chunks::<HOP>().0 {
        let bands = power(samples);
        if let Some(prev) = prev {
            let mut byte = 0;
            for i in 0..7 {
                if bands[i] - bands[i + 1] > prev[i] - prev[i + 1] {
                    byte |= 1 << i;
                }
            }
            if bands.iter().sum::<f64>() > prev.iter().sum::<f64>() {
                byte |= 128;
            }
            series.push(byte);
        }
        prev = Some(bands);
    }
    series
}

fn common(a: &[u8], b: &[u8]) -> Option<(usize, usize)> {
    if a.len() < 150 || b.len() < 150 {
        return None;
    }
    let mut best = None::<(usize, usize)>;
    let mut close = |from: usize, last: usize| {
        let len = last - from + 1;
        if len >= 150 && best.is_none_or(|(_, best)| len > best) {
            best = Some((from, len));
        }
    };
    for offset in -(a.len() as isize - 1)..b.len() as isize {
        let from = 0.max(-offset) as usize;
        let count = (a.len() - from).min(b.len() - (from as isize + offset) as usize);
        if count < 150 {
            continue;
        }
        let mut run = None;
        let mut last = 0;
        let mut misses = 0;
        for (i, &frame) in a.iter().enumerate().skip(from).take(count) {
            if (frame ^ b[(i as isize + offset) as usize]).count_ones() <= 2 {
                run.get_or_insert(i);
                last = i;
                misses = 0;
            } else if let Some(start) = run {
                misses += 1;
                if misses > 3 {
                    close(start, last);
                    run = None;
                }
            }
        }
        if let Some(start) = run {
            close(start, last);
        }
    }
    best
}

async fn extraction(
    state: &Shared,
    path: &Path,
    seconds: u32,
    end: bool,
) -> ApiResult<Arc<Vec<u8>>> {
    let mut command = state.playback.ffmpeg();
    command.args(["-v", "error", "-nostdin"]);
    if end {
        command.args(["-sseof", &format!("-{seconds}")]);
    }
    input(&mut command, path);
    if !end {
        command.args(["-t", &seconds.to_string()]);
    }
    command.args(["-vn", "-sn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"]);
    let pcm = run_output(command, 120, 64 << 20).await.unwrap_or_default();
    tokio::task::spawn_blocking(move || Arc::new(fingerprint(&pcm)))
        .await
        .map_err(ApiError::internal)
}

async fn detect(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    let episodes=with_db(state.clone(),|db,_|Ok(rows(db,"SELECT m.id,m.path,m.duration,m.show_key,m.season,
        EXISTS(SELECT 1 FROM markers WHERE media_id=m.id AND kind='intro') intro,
        EXISTS(SELECT 1 FROM markers WHERE media_id=m.id AND kind='credits') credits
        FROM media m JOIN (SELECT show_key,season FROM media WHERE kind='video' AND missing=0 AND season IS NOT NULL AND duration>600
            GROUP BY show_key,season HAVING count(*)>=2) groups USING(show_key,season)
        WHERE m.kind='video' AND m.missing=0 AND m.duration>600 ORDER BY m.show_key,m.season,m.episode,m.id",[])?)).await?;
    let seasons: Vec<_> = episodes
        .chunk_by(|a, b| a["show_key"] == b["show_key"] && a["season"] == b["season"])
        .collect();
    let mut counts = [0, 0];
    for season in &seasons {
        for (idx, (kind, seconds)) in [("intro", 480), ("credits", 300)].into_iter().enumerate() {
            let mut cache = HashMap::<usize, Arc<Vec<u8>>>::new();
            for (index, episode) in season.iter().enumerate() {
                if episode[kind] == 1 {
                    continue;
                }
                for neighbor in [
                    Some(index + 1).filter(|index| *index < season.len()),
                    index.checked_sub(1),
                ]
                .into_iter()
                .flatten()
                {
                    for index in [index, neighbor] {
                        if let std::collections::hash_map::Entry::Vacant(entry) = cache.entry(index)
                        {
                            let path = Path::new(season[index]["path"].as_str().unwrap_or(""));
                            entry.insert(extraction(&state, path, seconds, idx == 1).await?);
                        }
                    }
                    let (a, b) = (cache[&index].clone(), cache[&neighbor].clone());
                    let found = tokio::task::spawn_blocking(move || common(&a, &b))
                        .await
                        .map_err(ApiError::internal)?;
                    if let Some((from, len)) = found.filter(|(_, len)| *len <= 1800) {
                        let duration = episode["duration"].as_f64().unwrap_or(0.0);
                        let base = if idx == 1 {
                            (duration - f64::from(seconds)).max(0.0)
                        } else {
                            0.0
                        };
                        let start = base + from as f64 / 10.0;
                        let end = (start + len as f64 / 10.0).min(duration);
                        if end <= start {
                            continue;
                        }
                        let id = episode["id"].as_i64();
                        let inserted=with_db(state.clone(),move|db,_|Ok(db.execute(
                            "INSERT OR IGNORE INTO markers (media_id,kind,start,end) SELECT id,?2,?3,?4 FROM media WHERE id=?1",
                            params![id,kind,(start*10.0).round()/10.0,(end*10.0).round()/10.0])?)).await?;
                        counts[idx] += inserted;
                        break;
                    }
                }
            }
        }
    }
    Ok(Json(
        json!({"seasons":seasons.len(),"intros":counts[0],"credits":counts[1]}),
    ))
}
