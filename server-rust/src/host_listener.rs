use std::{net::SocketAddr, sync::Arc};

use axum::{
    Router,
    body::{Body, HttpBody},
    extract::{ConnectInfo, Request},
    http::{Method, StatusCode, header::HOST},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use std::future::poll_fn;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy)]
pub(crate) struct LanClient;

pub(crate) fn protect(
    router: Router,
    address: SocketAddr,
    stop: CancellationToken,
    lan: bool,
) -> Router {
    let capacity = Arc::new(Semaphore::new(1));
    router.layer(middleware::from_fn(move |mut request: Request, next: Next| {
        let stop = stop.clone();
        let capacity = capacity.clone();
        async move {
            let expected = address.to_string();
            if request.headers().get(HOST).and_then(|value| value.to_str().ok()) != Some(expected.as_str()) {
                return StatusCode::MISDIRECTED_REQUEST.into_response();
            }
            if lan {
                let trusted = request.extensions().get::<ConnectInfo<SocketAddr>>().is_some_and(|peer| {
                    matches!(peer.0.ip(), std::net::IpAddr::V4(ip) if ip.is_private() || (cfg!(test) && ip.is_loopback()))
                });
                if !trusted {
                    return StatusCode::FORBIDDEN.into_response();
                }
                request.extensions_mut().insert(LanClient);
            }
            let streaming = lan && request.method() == Method::GET &&
                ["/api/stream/", "/api/v1/stream/"].iter().any(|prefix| request.uri().path().starts_with(prefix));
            let response = tokio::select! {
                _ = stop.cancelled() => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
                response = next.run(request) => response,
            };
            let permit = if streaming && response.status().is_success() {
                match capacity.try_acquire_owned() {
                    Ok(permit) => Some(permit),
                    Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
                }
            } else {
                None
            };
            let (parts, body) = response.into_parts();
            if body.size_hint().exact() == Some(0) {
                return Response::from_parts(parts, body);
            }
            let mut source = body;
            Response::from_parts(parts, Body::from_stream(async_stream::stream! {
                let _permit = permit;
                loop {
                    tokio::select! {
                        _ = stop.cancelled() => break,
                        result = poll_fn(|cx| std::pin::Pin::new(&mut source).poll_frame(cx)) => match result {
                            Some(Ok(frame)) => if let Ok(bytes) = frame.into_data() { yield Ok(bytes); },
                            Some(Err(error)) => { yield Err(error); break; },
                            None => break,
                        }
                    }
                }
            }))
        }
    }))
}

pub(crate) fn allowed(method: &Method, route: Option<&str>) -> bool {
    let Some(route) = route else {
        return false;
    };
    let family = route.split('/').nth(1).unwrap_or("");
    if *method == Method::GET {
        return !matches!(
            family,
            "devices" | "invites" | "storage" | "library" | "libraries" | "openapi" | "settings"
        );
    }
    matches!(
        (*method == Method::POST, route),
        (
            true,
            "/pair/start"
                | "/pair/poll"
                | "/media/{id}/playback"
                | "/profile/pin/verify"
                | "/pin/verify"
        )
    ) || (*method == Method::PUT
        && matches!(
            route,
            "/media/{id}/progress" | "/books/{id}/progress" | "/comics/{id}/progress"
        ))
}
