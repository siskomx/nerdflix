//! Runs a Nerdflix OS device. One small program with a few jobs, each started by systemd, labwc or the browser.
//! See ../README.md for how they fit together.

mod admin;
mod bridge;
mod config;
mod control;
mod files;
mod install;
mod lock;
mod parse;
mod pin;
mod run;
mod session;

fn main() -> std::process::ExitCode {
    let mut args = std::env::args().skip(1);
    let result = match args.next().as_deref() {
        Some("setup") => admin::setup(),
        Some("admin") => admin::act(&args.next().unwrap_or_default()),
        Some("screen") => session::screen(),
        Some("tidy") => session::tidy(),
        Some("session") => session::session(),
        Some("idle-sleep") => session::idle_sleep(),
        Some("dark") => session::dark(),
        Some("lock") => lock::lock(),
        Some("lock-screen") => lock::screen(),
        Some("key") => session::key(&args.next().unwrap_or_default()),
        Some("bridge") => bridge::serve(),
        // For trying a control by hand: nerdflix-device ask '{"do":"status"}'
        Some("ask") => bridge::ask(&args.next().unwrap_or_default()),
        _ => Err(
            "usage: nerdflix-device setup|admin|screen|tidy|session|idle-sleep|dark|lock|lock-screen|key|bridge|ask"
                .into(),
        ),
    };
    match result {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("nerdflix-device: {error}");
            std::process::ExitCode::FAILURE
        }
    }
}
