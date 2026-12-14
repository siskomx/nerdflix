pub mod mdns;

use std::{collections::HashSet, future::Future, time::Duration};

use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Deserialize, Serialize)]
pub struct AgentJob {
    pub id: String,
    pub path: String,
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct Endpoints {
    pub lan: String,
    pub direct: Option<String>,
}

pub fn http_origin(raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.origin().ascii_serialization())
}

/// Try the supplied addresses in priority order, including the last successful address.
pub async fn pick_endpoint<F>(
    addresses: &[String],
    timeout: Duration,
    mut healthy: impl FnMut(String) -> F,
) -> Option<String>
where
    F: Future<Output = bool>,
{
    let mut seen = HashSet::new();
    for address in addresses {
        if address.is_empty() || !seen.insert(address) {
            continue;
        }
        if tokio::time::timeout(timeout, healthy(address.clone())).await == Ok(true) {
            return Some(address.clone());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn tries_unique_addresses_in_order_and_abandons_slow_probes() {
        let mut tried = Vec::new();
        let addresses = ["", "slow", "slow", "offline", "good", "unused"].map(String::from);
        let found = pick_endpoint(&addresses, Duration::from_millis(20), |address| {
            tried.push(address.clone());
            async move {
                if address == "slow" {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                }
                address == "good"
            }
        })
        .await;
        assert_eq!(found.as_deref(), Some("good"));
        assert_eq!(tried, ["slow", "offline", "good"]);
    }

    #[test]
    fn preserves_wire_names_and_omits_absent_range() {
        let value = serde_json::json!({"id":"1","path":"/fs/index.json","method":"GET"});
        let job: AgentJob = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(job).unwrap(), value);
        assert_eq!(
            http_origin("https://example.test/path").unwrap(),
            "https://example.test"
        );
        assert!(http_origin("file:///tmp/a").is_none());
    }
}
