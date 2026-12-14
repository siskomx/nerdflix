use std::{collections::HashSet, net::Ipv4Addr, time::Duration};

use anyhow::{Result, ensure};
use reqwest::Client;
use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Tuner {
    pub id: String,
    pub base: String,
}

pub async fn discover(client: &Client) -> Result<Vec<Tuner>> {
    discover_at(client, "https://api.hdhomerun.com/discover").await
}

async fn discover_at(client: &Client, endpoint: &str) -> Result<Vec<Tuner>> {
    const MAX_RESPONSE: usize = 64 * 1024;
    let mut response = client
        .get(endpoint)
        .timeout(Duration::from_secs(6))
        .send()
        .await?
        .error_for_status()?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            body.len() + chunk.len() <= MAX_RESPONSE,
            "tuner discovery response is too large"
        );
        body.extend_from_slice(&chunk);
    }

    let devices: Value = serde_json::from_slice(&body)?;
    let mut seen = HashSet::new();
    Ok(devices
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|device| {
            let ip = device["LocalIP"].as_str()?.parse::<Ipv4Addr>().ok()?;
            if !(ip.is_private() || ip.is_link_local()) || !seen.insert(ip) {
                return None;
            }
            let id = match &device["DeviceID"] {
                Value::String(id) => id.clone(),
                Value::Number(id) => id.to_string(),
                _ => String::new(),
            };
            Some(Tuner {
                id,
                base: format!("http://{ip}"),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
    };

    #[tokio::test]
    async fn reads_only_local_ipv4_tuner_addresses_and_sends_no_credentials() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let fixture = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut input = BufReader::new(&stream);
            let mut line = String::new();
            input.read_line(&mut line).unwrap();
            assert_eq!(line, "GET /discover HTTP/1.1\r\n");
            loop {
                line.clear();
                if input.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
                assert!(!line.to_ascii_lowercase().starts_with("authorization:"));
            }
            let body = br#"[
              {"DeviceID":"TEST","LocalIP":"192.168.1.15"},
              {"DeviceID":42,"LocalIP":"10.1.2.3"},
              {"DeviceID":"REPEAT","LocalIP":"192.168.1.15"},
              {"LocalIP":"999.0.0.2"}, {"LocalIP":"8.8.8.8"}, {"LocalIP":"::1"}, null
            ]"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).unwrap();
            stream.write_all(body).unwrap();
        });
        let client = Client::builder().no_proxy().build().unwrap();
        let tuners = discover_at(&client, &format!("http://{addr}/discover"))
            .await
            .unwrap();
        fixture.join().unwrap();
        assert_eq!(
            tuners,
            [
                Tuner {
                    id: "TEST".into(),
                    base: "http://192.168.1.15".into()
                },
                Tuner {
                    id: "42".into(),
                    base: "http://10.1.2.3".into()
                },
            ]
        );
    }
}
