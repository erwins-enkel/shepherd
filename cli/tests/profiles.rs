mod common;

use common::Harness;
use serde_json::{Value, json};
use shepherd_cli::test_support::session_json;
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const STORED: &str = "shp_stored_fixture";
const DIAGNOSE: &[&str] = &["--profile", "default", "profiles", "diagnose"];

fn write_config(h: &Harness, text: &str) {
    let dir = h.config_home.path().join("shepherd");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("config.toml"), text).unwrap();
}

async fn api(server: &MockServer, route: &str, credential: &str, body: Value) {
    Mock::given(method("GET"))
        .and(path(route))
        .and(header("authorization", format!("Bearer {credential}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(body))
        .mount(server)
        .await;
}

fn access(repo_paths: Value) -> Value {
    json!({"tokenId": "fixture-id", "scope": "read", "repoPaths": repo_paths, "expiresAt": null})
}

fn empty_repos() -> Value {
    json!({"repos": [], "recentWindowDays": 7})
}

#[tokio::test]
async fn list_is_offline_and_displays_only_names_and_default() {
    let server = MockServer::start().await;
    let url = server.uri().replace("://", "://url-user:url-password@");
    let config = format!(
        "default_profile = 'remote'\n[profiles.remote]\nurl = '{url}'\ntoken = '{STORED}'\n\
         [profiles.alpha]\nurl = 'invalid'\n"
    );
    for tty in [false, true] {
        let mut h = Harness::new();
        h.tty = tty;
        h.env.insert("SHEPHERD_URL".into(), url.clone());
        h.foreign = std::sync::Arc::new(|_| panic!("offline command resolved a listener"));
        write_config(&h, &config);
        assert_eq!(h.run(&["--url", "invalid", "profiles", "list"]).await, 0);
        if tty {
            let out = h.out.text();
            assert!(
                out.lines()
                    .any(|line| line.contains("remote") && line.contains("yes"))
            );
            assert!(out.contains("alpha"));
        } else {
            assert_eq!(
                h.json(),
                json!({"defaultProfile": "remote", "profiles": ["alpha", "remote"]})
            );
        }
        for secret in [STORED, "url-user", "url-password", "shp_test"] {
            assert!(!h.out.text().contains(secret));
        }
        assert!(h.err.text().is_empty());
    }
    assert!(server.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn list_uses_default_with_no_file_and_redacts_parse_errors() {
    let h = Harness::new();
    assert_eq!(h.run(&["profiles", "list"]).await, 0);
    assert_eq!(
        h.json(),
        json!({"defaultProfile": "default", "profiles": []})
    );

    for config in [
        "[profiles.default]\ntoken = 'secret-not-closed",
        "default_profile = ['secret-wrong-type']",
    ] {
        let h = Harness::new();
        write_config(&h, config);
        assert_eq!(h.run(&["profiles", "list"]).await, 1);
        assert!(h.out.text().is_empty());
        assert!(h.err.text().contains("invalid config"));
        assert!(!h.err.text().contains("secret-"));
    }
}

#[tokio::test]
async fn diagnosis_reports_confirmed_read_access_for_the_selected_profile() {
    let server = MockServer::start().await;
    api(
        &server,
        "/api/me",
        STORED,
        json!({
            "authenticated": true,
            "backend": {"instanceId": "backend-id", "name": "Answering backend"},
            "access": access(json!(["/work/repo", "/work/removed"])),
        }),
    )
    .await;
    api(
        &server,
        "/api/repos",
        STORED,
        json!({
            "repos": [{"name": "repo", "path": "/work/repo", "display": "/work/repo",
                       "realPath": "/work/repo", "hidden": false, "isFork": false}],
            "recentWindowDays": 7,
        }),
    )
    .await;
    let mut row = session_json("id-1", "TASK-01");
    row["prompt"] = json!("private session text");
    api(
        &server,
        "/api/sessions",
        STORED,
        json!([row, session_json("id-2", "TASK-02")]),
    )
    .await;

    for tty in [false, true] {
        let mut h = Harness::new();
        h.env.remove("SHEPHERD_TOKEN");
        h.tty = tty;
        write_config(
            &h,
            &format!(
                "[profiles.remote]\nurl = '{}'\ntoken = '{STORED}'\n",
                server.uri()
            ),
        );
        assert_eq!(
            h.run(&["--profile", "remote", "profiles", "diagnose"])
                .await,
            0,
            "{}",
            h.err.text()
        );
        if tty {
            let out = h.out.text();
            for label in [
                "CLI host",
                "Answering backend",
                "Token scope",
                "read",
                "VISIBLE REPOSITORY",
                "EXECUTION HOST",
            ] {
                assert!(out.contains(label), "{out}");
            }
        } else {
            let report = h.json();
            assert_eq!(report["profile"], "remote");
            #[cfg(unix)]
            assert!(report["cliHost"].as_str().is_some_and(|s| !s.is_empty()));
            assert_eq!(
                report["backend"],
                json!({"origin": server.uri(), "instanceId": "backend-id", "name": "Answering backend"})
            );
            assert_eq!(report["authenticated"], true);
            assert_eq!(
                report["access"],
                json!({"scope": "read", "repoPaths": ["/work/repo", "/work/removed"]})
            );
            assert_eq!(
                report["repositories"],
                json!([{"name": "repo", "path": "/work/repo"}])
            );
            assert_eq!(
                report["executionHosts"],
                json!([{"instanceId": "backend-id", "name": "Answering backend"}])
            );
        }
        assert!(!h.out.text().contains("private session text"));
        assert!(!h.out.text().contains(STORED));
        assert!(h.err.text().is_empty());
    }
    let requests = server.received_requests().await.unwrap();
    assert_eq!(
        requests.iter().map(|r| r.url.path()).collect::<Vec<_>>(),
        ["/api/me", "/api/repos", "/api/sessions"].repeat(2)
    );
    assert!(requests.iter().all(|r| r.url.query().is_none()));
}

#[tokio::test]
async fn diagnosis_preserves_missing_identity_and_unknown_or_empty_grants() {
    for (backend, grant) in [
        (Value::Null, Value::Null),
        (json!({"name": "Uninitialized backend"}), access(json!([]))),
    ] {
        let server = MockServer::start().await;
        let mut me = json!({"authenticated": true});
        if !backend.is_null() {
            me["backend"] = backend.clone();
            me["access"] = grant.clone();
        }
        api(&server, "/api/me", STORED, me).await;
        api(&server, "/api/repos", STORED, empty_repos()).await;
        api(&server, "/api/sessions", STORED, json!([])).await;
        let mut h = Harness::new();
        h.profile(&server.uri(), STORED);
        assert_eq!(h.run(DIAGNOSE).await, 0);
        let report = h.json();
        assert_eq!(report["backend"]["instanceId"], Value::Null);
        assert_eq!(report["backend"]["name"], backend["name"]);
        assert_eq!(
            report["access"],
            grant
                .as_object()
                .map(|m| json!({"scope": m["scope"], "repoPaths": m["repoPaths"]}))
                .unwrap_or(Value::Null)
        );
        assert_eq!(report["repositories"], json!([]));
        assert_eq!(report["executionHosts"], json!([]));
    }
}

#[tokio::test]
async fn diagnosis_uses_url_and_token_overrides_and_deduplicates_visible_remote_hosts() {
    let server = MockServer::start().await;
    let old = MockServer::start().await;
    api(
        &server,
        "/api/me",
        "shp_override",
        json!({"authenticated": true,
            "backend": {"name": "Uninitialized backend"}, "access": access(Value::Null)
        }),
    )
    .await;
    api(&server, "/api/repos", "shp_override", empty_repos()).await;
    let mut remote = session_json("id-1", "TASK-01");
    remote["host"] =
        json!({"instanceId": "remote-id", "name": "Remote executor", "platform": "linux"});
    api(
        &server,
        "/api/sessions",
        "shp_override",
        json!([
            remote,
            remote,
            session_json("id-2", "TASK-02"),
            session_json("id-3", "TASK-03")
        ]),
    )
    .await;

    let mut h = Harness::new();
    h.profile(&old.uri(), STORED);
    h.env.insert("SHEPHERD_URL".into(), old.uri());
    h.env.insert("SHEPHERD_TOKEN".into(), "shp_override".into());
    assert_eq!(
        h.run(&[
            "--url",
            &server.uri(),
            "--profile",
            "default",
            "profiles",
            "diagnose"
        ])
        .await,
        0
    );
    let report = h.json();
    assert_eq!(report["backend"]["origin"], server.uri());
    assert_eq!(
        report["access"],
        json!({"scope": "read", "repoPaths": null})
    );
    assert_eq!(
        report["executionHosts"],
        json!([
            {"instanceId": null, "name": "Uninitialized backend"},
            {"instanceId": "remote-id", "name": "Remote executor"}
        ])
    );
    assert!(old.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn diagnosis_requires_an_explicit_saved_profile_and_withholds_cross_origin_token() {
    let server = MockServer::start().await;
    let mut h = Harness::new();
    h.profile(&server.uri(), STORED);
    assert_eq!(h.run(&["profiles", "diagnose"]).await, 2);
    assert_eq!(
        h.run(&["--profile", "unknown", "profiles", "diagnose"])
            .await,
        2
    );
    assert!(server.received_requests().await.unwrap().is_empty());

    let other = MockServer::start().await;
    Mock::given(path("/api/me"))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({"error": "unauthorized"})))
        .mount(&other)
        .await;
    let url = other.uri().replace("://", "://url-user:url-password@");
    h.env.insert("SHEPHERD_URL".into(), url);
    assert_eq!(h.run(DIAGNOSE).await, 3);
    let requests = other.received_requests().await.unwrap();
    assert_eq!(requests.len(), 1);
    assert_ne!(
        requests[0]
            .headers
            .get("authorization")
            .and_then(|v| v.to_str().ok()),
        Some(format!("Bearer {STORED}").as_str())
    );
    assert!(h.err.text().contains("different server"));
    assert!(!h.err.text().contains("url-password"));
    assert!(!h.err.text().contains("url-user"));
    assert!(h.out.text().is_empty());
}

#[tokio::test]
async fn diagnosis_stops_if_the_listener_changes_between_requests() {
    let server = MockServer::start().await;
    let mut h = Harness::new();
    h.profile(&server.uri(), STORED);
    let foreign = h.foreign_when();
    Mock::given(path("/api/me"))
        .and(header("authorization", format!("Bearer {STORED}")))
        .respond_with(move |_: &wiremock::Request| {
            foreign.store(true, std::sync::atomic::Ordering::SeqCst);
            ResponseTemplate::new(200).set_body_json(json!({"authenticated": true}))
        })
        .mount(&server)
        .await;
    assert_eq!(h.run(DIAGNOSE).await, 1);
    assert_eq!(server.received_requests().await.unwrap().len(), 1);
    assert!(h.err.text().contains("belongs to another user"));
    assert!(h.out.text().is_empty());
}

#[tokio::test]
async fn diagnosis_rejects_redirects_and_redacts_http_and_transport_errors() {
    let other = MockServer::start().await;
    for (status, error, code, message) in [
        (302, "private-error-text", 1, "unexpected response"),
        (401, "private-error-text", 3, "rejected authentication"),
        (403, "insufficient_scope", 4, "insufficient scope"),
        (403, "private-error-text", 6, "refused access"),
    ] {
        let server = MockServer::start().await;
        Mock::given(path("/api/me"))
            .respond_with(
                ResponseTemplate::new(status)
                    .insert_header("location", format!("{}/api/me", other.uri()))
                    .set_body_json(json!({"error": error})),
            )
            .mount(&server)
            .await;
        let mut h = Harness::new();
        h.profile(&server.uri(), STORED);
        assert_eq!(h.run(DIAGNOSE).await, code, "{}", h.err.text());
        assert!(h.err.text().contains(message));
        assert!(!h.err.text().contains("private-error-text"));
        assert!(h.out.text().is_empty());
    }
    assert!(other.received_requests().await.unwrap().is_empty());

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!(
        "http://url-user:url-password@{}",
        listener.local_addr().unwrap()
    );
    drop(listener);
    let mut h = Harness::new();
    h.profile(&url, STORED);
    assert_eq!(h.run(DIAGNOSE).await, 7);
    assert!(h.err.text().contains("cannot reach the server"));
    assert!(!h.err.text().contains("url-user"));
    assert!(!h.err.text().contains("url-password"));
    assert!(h.out.text().is_empty());
}
