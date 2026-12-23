use nerdflix_library_core::batch_json;
use serde_json::{json, Value};

fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../test-fixtures/hybrid/library-batch.json"
    ))
    .unwrap()
}

fn batch(request: &Value) -> Value {
    serde_json::from_str(&batch_json(&request.to_string())).unwrap()
}

#[test]
fn ownership_order_deduplication_and_partial_recovery() {
    let fixture = fixture();
    let mut request = fixture["request"].clone();
    let ready = batch(&request);
    let groups = ready["rows"][1]["groups"].as_array().unwrap();
    let owners: Vec<Vec<&Value>> = groups
        .iter()
        .map(|group| {
            group["variants"]
                .as_array()
                .unwrap()
                .iter()
                .map(|variant| &variant["reference"]["owner"]["serverId"])
                .collect()
        })
        .collect();
    assert_eq!(json!(owners), fixture["expected"]["recentOwners"]);
    assert_eq!(groups[1]["selected"], fixture["expected"]["selected"]);
    assert_eq!(
        ready["action"]["reference"],
        fixture["expected"]["selected"]
    );
    assert_eq!(ready["action"]["saved"], false);
    assert_eq!(groups[1]["variants"][0]["watchlist"], false);
    assert_eq!(groups[1]["variants"][1]["watchlist"], true);

    let beta = request["sources"][1]["rows"].take();
    request["sources"][1]["rows"] = json!({});
    assert_eq!(batch(&request)["error"], "stale_action");
    request["action"] = Value::Null;
    assert!(batch(&request)["rows"][1]["groups"][1]["selected"].is_null());
    request["sources"][1]["rows"] = beta;
    assert_eq!(
        batch(&request)["rows"][1]["groups"][1]["selected"],
        fixture["expected"]["selected"]
    );
}

#[test]
fn stale_profile_and_invalid_contract_fail_closed() {
    let mut request = fixture()["request"].clone();
    request["sources"][1]["owner"]["profileId"] = json!("5");
    assert_eq!(batch(&request)["error"], "stale_action");
    request["action"] = Value::Null;
    assert!(batch(&request)["rows"][1]["groups"][1]["selected"].is_null());
    request["sources"][0]["rows"]["recent"][0]["id"] = json!("7/../8");
    assert_eq!(batch(&request)["error"], "invalid_item");
    request["version"] = json!(2);
    assert_eq!(batch(&request)["error"], "unsupported_version");
    assert_eq!(batch(&json!({"version": 1}))["error"], "malformed_request");
}

#[test]
fn newest_valid_resume_snapshot_can_rewind_or_complete() {
    let fixture = fixture();
    let mut request = fixture["request"].clone();
    request["mode"] = json!("resume");
    request["action"] = Value::Null;
    let old = batch(&request);
    assert_eq!(
        old["rows"][0]["groups"][0]["variants"][1]["progress"]["pos"],
        420.0
    );
    request["generation"] = json!(9);
    request["sources"][1]["rows"]["resume"][0]["progress"] = fixture["progress"]["rewind"].clone();
    let rewound = batch(&request);
    assert_ne!(rewound["generation"], old["generation"]);
    assert_eq!(
        rewound["rows"][0]["groups"][0]["variants"][1]["progress"]["pos"],
        90.0
    );
    request["sources"][1]["rows"]["resume"][0]["progress"] =
        fixture["progress"]["complete"].clone();
    let completed = batch(&request);
    let group = &completed["rows"][0]["groups"][0];
    assert_eq!(group["variants"].as_array().unwrap().len(), 1);
    assert_eq!(group["variants"][0]["progress"]["pos"], 180.0);
    assert!(group["selected"].is_null());
    assert!(completed["action"].is_null());
    request["sources"][1]["rows"]["resume"][0]["progress"]["watched"] = json!(false);
    request["sources"][1]["rows"]["resume"][0]["progress"]["pos"] = json!(0.0);
    let next_up = batch(&request);
    assert_eq!(
        next_up["rows"][0]["groups"][0]["variants"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn normalizes_search_without_reranking_server_results() {
    let mut request = fixture()["request"].clone();
    request["action"] = Value::Null;
    request["mode"] = json!("search");
    request["query"] = json!("  ");
    assert_eq!(batch(&request)["mode"], "home");
    request["query"] = json!(format!("  {}  ", "é".repeat(202)));
    assert_eq!(
        batch(&request)["query"].as_str().unwrap().chars().count(),
        200
    );
}

#[test]
fn a_series_on_two_servers_is_one_group_only_with_the_same_tmdb_id() {
    let source = |server: &str, tmdb: serde_json::Value| {
        serde_json::json!({
            "owner": { "serverId": server, "profileId": "1", "session": "s" },
            "rows": { "shows": [{ "kind": "show", "id": "star show", "tmdbId": tmdb,
                "season": null, "episode": null, "progress": null }] }
        })
    };
    for (other, groups) in [(serde_json::json!("888"), 1), (serde_json::json!(null), 2)] {
        let request = serde_json::json!({ "version": 1, "generation": 1, "mode": "home",
            "sources": [source("a", serde_json::json!("888")), source("b", other)] });
        let result = nerdflix_library_core::batch_json(&request.to_string());
        let result: serde_json::Value = serde_json::from_str(&result).unwrap();
        assert_eq!(
            result["rows"][3]["groups"].as_array().unwrap().len(),
            groups,
            "{result}"
        );
    }
}
