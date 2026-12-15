use crate::{
    auth::Principal,
    http::{Access, Api, ApiError, ApiResult, Shared},
};
use axum::{
    Extension, Json,
    extract::{Query, State},
    http::{Method, header::CACHE_CONTROL},
    response::IntoResponse,
    routing::{get, post},
};
use nerdflix_library_core::connect::Room;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Mutex, time::Instant};

#[derive(Default)]
pub struct Receivers(
    Mutex<HashMap<i64, Room>>,
    pub(crate) crate::casting::Directory,
);

impl Receivers {
    pub fn clear(&self, profile: i64) {
        if let Ok(mut map) = self.0.lock() {
            map.remove(&profile);
            self.1.clear(profile);
        }
    }

    fn run(
        &self,
        p: Principal,
        f: impl FnOnce(&mut Room, Instant) -> Result<Value, &'static str>,
    ) -> ApiResult<axum::response::Response> {
        let mut rooms = self.0.lock().map_err(ApiError::internal)?;
        let now = Instant::now();
        rooms.retain(|_, room| room.retain_active(now));
        let result = f(rooms.entry(p.profile).or_default(), now).map_err(ApiError::bad)?;
        Ok(([(CACHE_CONTROL, "private, no-store")], Json(result)).into_response())
    }
}

pub fn routes(api: &mut Api) {
    crate::casting::routes(api);
    api.route(
        "/connect/devices",
        Method::GET,
        Access::Adults,
        get(devices),
    );
    api.route("/connect/poll", Method::POST, Access::Adults, post(poll));
    api.route("/connect/status", Method::GET, Access::Adults, get(status));
    api.route("/connect/send", Method::POST, Access::Adults, post(send));
}

fn id() -> String {
    hex::encode(rand::random::<[u8; 16]>())
}

async fn devices(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
) -> ApiResult<impl IntoResponse> {
    state.receivers.run(p, |room, _| Ok(room.devices()))
}
async fn poll(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Json(body): Json<Value>,
) -> ApiResult<impl IntoResponse> {
    state.receivers.run(p, |room, now| {
        room.poll(now, id(), &body)
            .ok_or("Invalid receiver or too many active devices")
    })
}
async fn send(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Json(body): Json<Value>,
) -> ApiResult<impl IntoResponse> {
    state
        .receivers
        .run(p, |room, now| room.send(now, id(), &body))
}
async fn status(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<impl IntoResponse> {
    state.receivers.run(p, |room, _| {
        Ok(json!({"status":room.status(query.get("id").ok_or("Missing command ID")?)}))
    })
}
