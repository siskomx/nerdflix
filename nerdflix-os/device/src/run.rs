//! Starting other programs: never through a shell, always with a time limit.

use std::{
    io::{Read, Write},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

pub type Result<T> = std::result::Result<T, String>;

pub fn run(program: &str, args: &[&str]) -> Result<String> {
    run_with(program, args, "", Duration::from_secs(20))
}

/// The output of a program that ended well, or the last line it complained with.
pub fn run_with(program: &str, args: &[&str], input: &str, limit: Duration) -> Result<String> {
    run_until(program, args, input, limit, |_| None)
}

/// The same, but gives up as soon as `hopeless` finds a reason in what the program printed so far.
pub fn run_until(
    program: &str,
    args: &[&str],
    input: &str,
    limit: Duration,
    hopeless: impl Fn(&str) -> Option<String>,
) -> Result<String> {
    let mut child = Command::new(program)
        .args(args)
        .env("LC_ALL", "C.UTF-8")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("{program}: {error}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input.as_bytes());
    }
    // Read both pipes while waiting, or a chatty program would fill one and stop.
    let (out, out_reader) = drain(child.stdout.take());
    let (err, err_reader) = drain(child.stderr.take());
    let text =
        |bytes: &Mutex<Vec<u8>>| String::from_utf8_lossy(&bytes.lock().unwrap()).into_owned();
    let start = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            break status;
        }
        let reason = if start.elapsed() > limit {
            Some(format!("{program} took too long"))
        } else {
            hopeless(&text(&out))
        };
        if let Some(reason) = reason {
            let _ = child.kill();
            let _ = child.wait();
            return Err(reason);
        }
        thread::sleep(Duration::from_millis(10));
    };
    let _ = (out_reader.join(), err_reader.join());
    let (out, err) = (text(&out), text(&err));
    if status.success() {
        return Ok(out);
    }
    let reason = err
        .lines()
        .chain(out.lines())
        .rfind(|line| !line.trim().is_empty());
    Err(reason.map_or_else(
        || format!("{program} failed"),
        |line| line.trim().to_owned(),
    ))
}

fn drain<R: Read + Send + 'static>(
    pipe: Option<R>,
) -> (Arc<Mutex<Vec<u8>>>, thread::JoinHandle<()>) {
    let bytes = Arc::new(Mutex::new(Vec::new()));
    let store = Arc::clone(&bytes);
    let reader = thread::spawn(move || {
        let (Some(mut pipe), mut part) = (pipe, [0; 8192]) else {
            return;
        };
        while let Ok(size @ 1..) = pipe.read(&mut part) {
            store.lock().unwrap().extend_from_slice(&part[..size]);
        }
    });
    (bytes, reader)
}

/// A small file's text without the line end, or nothing.
pub fn read(path: impl AsRef<std::path::Path>) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    Some(text.trim().to_owned()).filter(|text| !text.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn results_reasons_and_limits() {
        let second = Duration::from_secs(1);
        assert_eq!(run_with("cat", &[], "hello", second), Ok("hello".into()));
        assert_eq!(run("seq", &["100000"]).unwrap().len(), 588_895); // more than a pipe holds
        assert!(
            run("ls", &["/no/such/folder"])
                .unwrap_err()
                .contains("No such file")
        );
        assert_eq!(
            run_with("sleep", &["9"], "", Duration::from_millis(50)),
            Err("sleep took too long".into())
        );
        let early = run_until("sh", &["-c", "echo ask; sleep 9"], "", 5 * second, |text| {
            text.contains("ask").then(|| "no".into())
        });
        assert_eq!(early, Err("no".into()));
    }
}
