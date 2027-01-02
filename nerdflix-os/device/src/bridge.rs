//! The link with the browser. Chromium starts this program for the Nerdflix OS extension and talks over standard input
//! and output: four bytes of length, then JSON. There is no port, so no website and no other device can reach it.

use std::{
    io::{Read, Write, stdin, stdout},
    thread,
};

use serde_json::{Value, json};

use crate::{control, run::Result};

const MAX: usize = 64 * 1024;

pub fn serve() -> Result<()> {
    let mut input = stdin().lock();
    loop {
        let mut size = [0; 4];
        if input.read_exact(&mut size).is_err() {
            return Ok(()); // the browser closed
        }
        let size = u32::from_ne_bytes(size) as usize;
        if size > MAX {
            return Err("message too long".into());
        }
        let mut bytes = vec![0; size];
        input
            .read_exact(&mut bytes)
            .map_err(|error| error.to_string())?;
        let ask: Value = serde_json::from_slice(&bytes).unwrap_or_default();
        // Joining a Wi-Fi network takes seconds. The volume slider must not wait for it.
        thread::spawn(move || send(&reply(&ask)));
    }
}

fn reply(ask: &Value) -> Value {
    match control::answer(ask) {
        Ok(value) => json!({ "id": ask["id"], "value": value }),
        Err(error) => json!({ "id": ask["id"], "error": error }),
    }
}

fn send(message: &Value) {
    let bytes = message.to_string().into_bytes();
    let mut output = stdout().lock();
    let _ = output.write_all(&(bytes.len() as u32).to_ne_bytes());
    let _ = output.write_all(&bytes);
    let _ = output.flush();
}

pub fn ask(text: &str) -> Result<()> {
    let ask = serde_json::from_str(text).map_err(|error| error.to_string())?;
    let value = control::answer(&ask)?;
    println!(
        "{}",
        serde_json::to_string_pretty(&value).unwrap_or_default()
    );
    Ok(())
}
