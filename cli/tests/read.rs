mod common;

use common::{EVIL, Harness};
use serde_json::json;
use shepherd_cli::test_support::session_json;
use wiremock::matchers::{body_json, header, method, path, query_param};
use wiremock::{Mock, MockServer, ResponseTemplate};

async fn server() -> MockServer {
    let s = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/api/health"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true, "version": shepherd_cli::CLI_VERSION
        })))
        .mount(&s)
        .await;
    s
}

async fn with_sessions(s: &MockServer) {
    Mock::given(method("GET"))
        .and(path("/api/sessions"))
        .and(header("authorization", "Bearer shp_test"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([
            session_json("id-1", "TASK-01"),
            session_json("id-2", "TASK-02"),
        ])))
        .mount(s)
        .await;
}

const ATTENTION_FIRST: &str = "abcd0000-0000-4000-8000-000000000001";
const ATTENTION_SECOND: &str = "abcd0000-0000-4000-8000-000000000002";
const ATTENTION_PATH: &str = "/api/attention";

fn attention_profile(url: &str) -> Harness {
    let mut h = Harness::new();
    h.env.remove("SHEPHERD_TOKEN");
    let path = h.config_home.path().join("shepherd").join("config.toml");
    shepherd_cli::config::save(
        &path,
        &shepherd_cli::config::ConfigFile {
            default_profile: Some("herd".into()),
            profiles: [(
                "herd".into(),
                shepherd_cli::config::Profile {
                    url: Some(url.into()),
                    token: Some("shp_read_fixture".into()),
                },
            )]
            .into(),
        },
    )
    .unwrap();
    h
}

#[tokio::test]
async fn attention_queries_two_uuids_once_on_the_named_profile_and_prints_json_on_tty() {
    let backend = MockServer::start().await;
    let other = MockServer::start().await;
    let snapshot = json!({
        "backend": {"instanceId": "00000000-0000-4000-8000-000000000042", "name": "Hofrechner"},
        "sessions": [{
            "id": ATTENTION_FIRST,
            "availability": "current",
            "attention": "halted",
            "haltReason": "operator",
            "planApprovals": [{
                "source": "native",
                "decisionRef": "c".repeat(64)
            }, {
                "source": "shepherd",
                "decisionRef": "d".repeat(64)
            }],
            "nativeQuestions": [{
                "decisionRef": "a".repeat(64),
                "provider": "claude",
                "question": "Welche Farbe?",
                "kind": "single",
                "options": ["Rot", "Blau"]
            }, {
                "decisionRef": "b".repeat(64),
                "provider": "codex",
                "question": "Welche Größe?",
                "kind": "freeform",
                "options": []
            }],
            "title": "Überprüfung der Entscheidung zum nächsten aufgeschobenen Arbeitsschritt",
            "repoPath": "/repo/example",
            "machine": "Builder",
            "machineInstanceId": "00000000-0000-4000-8000-000000000043",
            "observedAt": 1796313600000_i64
        }, {
            "id": ATTENTION_SECOND,
            "availability": "current",
            "attention": "none",
            "result": {
                "resultRef": "e".repeat(64),
                "url": "https://github.com/example/repo/issues/42"
            },
            "title": "Vollständiger Titel der zweiten Sitzung mit langen Unicode-Wörtern",
            "repoPath": "/repo/example",
            "machine": "Researcher",
            "machineInstanceId": "00000000-0000-4000-8000-000000000044",
            "observedAt": 1796313600000_i64
        }]
    });
    Mock::given(method("POST"))
        .and(path(ATTENTION_PATH))
        .and(header("authorization", "Bearer shp_read_fixture"))
        .and(body_json(
            json!({"sessionIds": [ATTENTION_FIRST, ATTENTION_SECOND]}),
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(&snapshot))
        .expect(1)
        .mount(&backend)
        .await;

    let mut h = attention_profile(&backend.uri());
    h.env.insert("SHEPHERD_URL".into(), other.uri());
    h.tty = true;
    assert_eq!(
        h.run(&[
            "--profile",
            "herd",
            "attention",
            "--session",
            &ATTENTION_FIRST.to_uppercase(),
            "--session",
            ATTENTION_SECOND,
        ])
        .await,
        0,
        "{}",
        h.err.text()
    );
    assert_eq!(h.json(), snapshot);
    assert_eq!(backend.received_requests().await.unwrap().len(), 1);
    assert!(other.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn attention_prints_a_fresh_row_and_a_host_error_with_exit_zero() {
    let backend = MockServer::start().await;
    let snapshot = json!({
        "backend": {"instanceId": "00000000-0000-4000-8000-000000000042", "name": "Coordinator"},
        "sessions": [{
            "id": ATTENTION_FIRST,
            "availability": "current",
            "title": "Synthetic question",
            "repoPath": "/repo/example",
            "machine": "Builder",
            "machineInstanceId": "00000000-0000-4000-8000-000000000043",
            "observedAt": 1796313600000_i64,
            "attention": "none",
            "planApprovals": [{"source": "shepherd", "decisionRef": "d".repeat(64)}]
        }, {
            "id": ATTENTION_SECOND,
            "availability": "host_error",
            "machine": "Researcher",
            "machineInstanceId": "00000000-0000-4000-8000-000000000044",
            "reason": "disconnected"
        }]
    });
    Mock::given(method("POST"))
        .and(path(ATTENTION_PATH))
        .and(body_json(
            json!({"sessionIds": [ATTENTION_FIRST, ATTENTION_SECOND]}),
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(&snapshot))
        .expect(1)
        .mount(&backend)
        .await;
    let h = attention_profile(&backend.uri());
    assert_eq!(
        h.run(&[
            "--profile",
            "herd",
            "attention",
            "--session",
            ATTENTION_FIRST,
            "--session",
            ATTENTION_SECOND,
        ])
        .await,
        0
    );
    assert_eq!(h.json(), snapshot);
}

#[tokio::test]
async fn attention_keeps_archived_results_and_minimal_unavailable_rows() {
    let backend = MockServer::start().await;
    let snapshot = json!({
        "backend": {"instanceId": "00000000-0000-4000-8000-000000000042", "name": "backend"},
        "sessions": [{
            "id": ATTENTION_FIRST,
            "availability": "archived",
            "title": "Archived report",
            "repoPath": "/repo/example",
            "machine": "backend",
            "observedAt": 1796313600000_i64,
            "result": {"resultRef": "e".repeat(64), "url": "https://github.com/example/repo/pull/42"}
        }, {"id": ATTENTION_SECOND, "availability": "unavailable"}]
    });
    Mock::given(method("POST"))
        .and(path(ATTENTION_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(&snapshot))
        .mount(&backend)
        .await;
    let h = attention_profile(&backend.uri());
    assert_eq!(
        h.run(&[
            "attention",
            "--profile",
            "herd",
            "--session",
            ATTENTION_FIRST,
            "--session",
            ATTENTION_SECOND
        ])
        .await,
        0,
        "{}",
        h.err.text()
    );
    assert_eq!(h.json(), snapshot);
}

#[tokio::test]
async fn attention_rejects_invalid_input_before_http() {
    let backend = MockServer::start().await;
    let mut too_many = vec!["--profile", "herd", "attention"];
    too_many.extend((0..33).flat_map(|_| ["--session", ATTENTION_FIRST]));
    let url = backend.uri();
    for args in [
        &["attention", "--session", ATTENTION_FIRST][..],
        &[
            "--profile",
            "unknown",
            "attention",
            "--session",
            ATTENTION_FIRST,
        ],
        &["--profile", "herd", "attention"],
        &["--profile", "herd", "attention", "--session", "TASK-07"],
        &[
            "--profile",
            "herd",
            "attention",
            "--session",
            "abcd0000000040008000000000000001",
        ],
        &[
            "--profile",
            "herd",
            "--url",
            &url,
            "attention",
            "--session",
            ATTENTION_FIRST,
        ],
        &too_many,
    ] {
        let h = attention_profile(&url);
        assert_eq!(h.run(args).await, 2, "{args:?}");
        assert!(h.out.text().is_empty());
    }
    let h = attention_profile(&url);
    std::fs::write(h.config_home.path().join("shepherd/config.toml"), "[").unwrap();
    assert_eq!(h.run(&["attention", "--session", ATTENTION_FIRST]).await, 2);
    assert!(h.out.text().is_empty());
    assert!(backend.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn attention_transport_failure_has_no_snapshot() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let h = attention_profile(&url);
    assert_eq!(
        h.run(&[
            "--profile",
            "herd",
            "attention",
            "--session",
            ATTENTION_FIRST
        ])
        .await,
        7
    );
    assert!(h.out.text().is_empty());
    assert!(!h.err.text().is_empty());
}

#[tokio::test]
async fn attention_does_not_follow_backend_redirects() {
    let backend = MockServer::start().await;
    let redirect = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path(ATTENTION_PATH))
        .respond_with(
            ResponseTemplate::new(307)
                .insert_header("location", format!("{}{ATTENTION_PATH}", redirect.uri())),
        )
        .expect(1)
        .mount(&backend)
        .await;
    let h = attention_profile(&backend.uri());
    assert_ne!(
        h.run(&[
            "--profile",
            "herd",
            "attention",
            "--session",
            ATTENTION_FIRST
        ])
        .await,
        0
    );
    assert!(h.out.text().is_empty());
    assert!(!h.err.text().is_empty());
    assert!(redirect.received_requests().await.unwrap().is_empty());
}

const QUESTION_PATH: &str = "/api/attention/question";

#[tokio::test]
async fn question_reads_one_reference_on_the_named_profile_and_prints_json_on_tty() {
    let backend = MockServer::start().await;
    let reference = "a".repeat(64);
    let sibling = "b".repeat(64);
    let snapshot = json!({
        "backend": {"instanceId": "00000000-0000-4000-8000-000000000042", "name": "Hofrechner"},
        "session": {
            "id": ATTENTION_FIRST,
            "availability": "current",
            "title": "Überprüfung der Entscheidung zum nächsten Arbeitsschritt",
            "repoPath": "/repo/example",
            "machine": "Builder",
            "machineInstanceId": "00000000-0000-4000-8000-000000000043",
            "observedAt": 1796313600000_i64,
            "openRefs": [reference, sibling],
            "requested": {"decisionRef": reference, "state": "open"},
            "questions": [{
                "decisionRef": reference,
                "revision": "c".repeat(64),
                "provider": "claude",
                "requestId": "toolu_synthetic",
                "questionId": "0",
                "requestRefs": [reference, sibling],
                "header": "Farbe",
                "question": "Welche Farbe?",
                "kind": "single",
                "multiSelect": false,
                "allowOther": false,
                "options": [
                    {"label": "Rot", "description": "Warm.", "preview": "████"},
                    {"label": "Blau", "description": "", "preview": "x", "previewTruncated": true}
                ],
                "incomplete": ["descriptions_missing", "preview_truncated"]
            }]
        }
    });
    Mock::given(method("POST"))
        .and(path(QUESTION_PATH))
        .and(header("authorization", "Bearer shp_read_fixture"))
        .and(body_json(
            json!({"sessionId": ATTENTION_FIRST, "decisionRef": reference}),
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(&snapshot))
        .expect(1)
        .mount(&backend)
        .await;

    let mut h = attention_profile(&backend.uri());
    h.tty = true;
    assert_eq!(
        h.run(&[
            "--profile",
            "herd",
            "question",
            "--session",
            &ATTENTION_FIRST.to_uppercase(),
            "--ref",
            &reference.to_uppercase(),
        ])
        .await,
        0,
        "{}",
        h.err.text()
    );
    assert_eq!(h.json(), snapshot);
}

#[tokio::test]
async fn question_without_reference_prints_closed_and_unavailable_rows() {
    let backend = MockServer::start().await;
    let snapshot = json!({
        "backend": {"instanceId": "00000000-0000-4000-8000-000000000042", "name": "Hofrechner"},
        "session": {"id": ATTENTION_FIRST, "availability": "unavailable"}
    });
    Mock::given(method("POST"))
        .and(path(QUESTION_PATH))
        .and(body_json(json!({"sessionId": ATTENTION_FIRST})))
        .respond_with(ResponseTemplate::new(200).set_body_json(&snapshot))
        .expect(1)
        .mount(&backend)
        .await;
    let h = attention_profile(&backend.uri());
    assert_eq!(
        h.run(&[
            "--profile",
            "herd",
            "question",
            "--session",
            ATTENTION_FIRST
        ])
        .await,
        0,
        "{}",
        h.err.text()
    );
    assert_eq!(h.json(), snapshot);
}

#[tokio::test]
async fn question_rejects_invalid_input_before_http() {
    let backend = MockServer::start().await;
    let url = backend.uri();
    let short = "a".repeat(63);
    for args in [
        &["question", "--session", ATTENTION_FIRST][..],
        &["--profile", "herd", "question"],
        &["--profile", "herd", "question", "--session", "TASK-07"],
        &[
            "--profile",
            "herd",
            "question",
            "--session",
            ATTENTION_FIRST,
            "--ref",
            &short,
        ],
        &[
            "--profile",
            "herd",
            "--url",
            &url,
            "question",
            "--session",
            ATTENTION_FIRST,
        ],
    ] {
        let h = attention_profile(&url);
        assert_eq!(h.run(args).await, 2, "{args:?}");
        assert!(h.out.text().is_empty());
    }
    assert!(backend.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn question_reports_insufficient_scope() {
    let backend = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path(QUESTION_PATH))
        .respond_with(
            ResponseTemplate::new(403).set_body_json(json!({"error": "insufficient_scope"})),
        )
        .mount(&backend)
        .await;
    let h = attention_profile(&backend.uri());
    assert_eq!(
        h.run(&[
            "--profile",
            "herd",
            "question",
            "--session",
            ATTENTION_FIRST
        ])
        .await,
        4
    );
    assert!(h.out.text().is_empty());
}

#[tokio::test]
async fn sessions_list_json_when_piped() {
    let s = server().await;
    with_sessions(&s).await;
    let h = Harness::new();
    assert_eq!(h.run(&["--url", &s.uri(), "sessions", "list"]).await, 0);
    let v = h.json();
    assert_eq!(v[0]["desig"], "TASK-01");
    assert_eq!(v[1]["id"], "id-2");
    assert_eq!(h.err.text(), "");
}

#[tokio::test]
async fn sessions_list_table_on_tty() {
    let s = server().await;
    with_sessions(&s).await;
    let mut h = Harness::new();
    h.tty = true;
    assert_eq!(h.run(&["--url", &s.uri(), "sessions", "list"]).await, 0);
    let out = h.out.text();
    assert!(out.contains("DESIG"), "{out}");
    assert!(out.contains("TASK-02"), "{out}");
    // --json forces JSON on a TTY too.
    let h2 = Harness {
        tty: true,
        ..Harness::new()
    };
    assert_eq!(
        h2.run(&["--url", &s.uri(), "--json", "sessions", "list"])
            .await,
        0
    );
    assert!(h2.json().is_array());
}

fn archived_json(id: &str, desig: &str) -> serde_json::Value {
    let mut v = session_json(id, desig);
    v["status"] = json!("archived");
    v["archivedAt"] = json!(1_000);
    v
}

#[tokio::test]
async fn sessions_list_all_appends_archived_as_one_json_array() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/archived"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!([archived_json("id-9", "TASK-09")])),
        )
        .mount(&s)
        .await;
    let h = Harness::new();
    assert_eq!(
        h.run(&["--url", &s.uri(), "sessions", "list", "--all"])
            .await,
        0
    );
    // One document (#2590): the whole of stdout parses as a single array.
    let v: serde_json::Value = serde_json::from_str(&h.out.text()).unwrap();
    let desigs: Vec<_> = v
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["desig"].as_str().unwrap())
        .collect();
    assert_eq!(desigs, ["TASK-01", "TASK-02", "TASK-09"]);
    assert_eq!(v[2]["archivedAt"], 1_000);
}

#[tokio::test]
async fn sessions_list_all_names_full_scope() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/archived"))
        .respond_with(
            ResponseTemplate::new(403).set_body_json(json!({"error":"insufficient_scope"})),
        )
        .mount(&s)
        .await;
    let h = Harness::new();
    let code = h
        .run(&["--url", &s.uri(), "sessions", "list", "--all"])
        .await;
    assert_eq!(code, 4);
    assert!(
        h.err
            .text()
            .contains("`shepherd sessions list --all` needs a 'full' token"),
        "{}",
        h.err.text()
    );
    assert_eq!(h.out.text(), "");
}

#[tokio::test]
async fn show_finds_archived_session_by_designation() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/TASK-1490"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(archived_json("id-1490", "TASK-1490")),
        )
        .mount(&s)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/id-1490/messages"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "messages": [], "awaitingInput": false,
            "pendingQuestion": null, "unavailable": null
        })))
        .mount(&s)
        .await;
    let h = Harness::new();
    assert_eq!(
        h.run(&["--url", &s.uri(), "sessions", "show", "TASK-1490"])
            .await,
        0
    );
    let v = h.json();
    assert_eq!(v["id"], "id-1490");
    assert_eq!(v["archivedAt"], 1_000);
    assert_eq!(v["awaitingInput"], false);
}

fn messages_body() -> serde_json::Value {
    json!({
        "messages": [
            {"role": "user", "text": "Build it", "ts": 1},
            {"role": "assistant", "text": "Done.\n\nPush?", "ts": 0}
        ],
        "awaitingInput": true,
        "pendingQuestion": "Done.\n\nPush?",
        "unavailable": null
    })
}

#[tokio::test]
async fn show_resolves_designation_without_full_scope() {
    let s = server().await;
    with_sessions(&s).await;
    // A read token can't reach the transcript route: the flags go null, the command still works.
    Mock::given(method("GET"))
        .and(path("/api/sessions/id-2/messages"))
        .respond_with(
            ResponseTemplate::new(403).set_body_json(json!({"error":"insufficient_scope"})),
        )
        .mount(&s)
        .await;
    let h = Harness::new();
    assert_eq!(
        h.run(&["--url", &s.uri(), "sessions", "show", "task-2"])
            .await,
        0
    );
    let v = h.json();
    assert_eq!(v["id"], "id-2");
    assert!(v["awaitingInput"].is_null(), "{v}");
    assert!(v["pendingQuestion"].is_null(), "{v}");
    assert!(
        h.err.text().contains("need a 'full' token"),
        "{}",
        h.err.text()
    );
}

#[tokio::test]
async fn show_reports_awaiting_input() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/id-1/messages"))
        .and(query_param("limit", "0"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "messages": [], "awaitingInput": true,
            "pendingQuestion": "Push?", "unavailable": null
        })))
        .mount(&s)
        .await;
    let h = Harness::new();
    assert_eq!(
        h.run(&["--url", &s.uri(), "sessions", "show", "TASK-01"])
            .await,
        0
    );
    let v = h.json();
    assert_eq!(v["awaitingInput"], true);
    assert_eq!(v["pendingQuestion"], "Push?");
    assert_eq!(h.err.text(), "");

    let mut tty = Harness::new();
    tty.tty = true;
    assert_eq!(
        tty.run(&["--url", &s.uri(), "sessions", "show", "TASK-01"])
            .await,
        0
    );
    let out = tty.out.text();
    assert!(out.contains("awaiting") && out.contains("yes"), "{out}");
    assert!(out.contains("Push?"), "{out}");
}

#[tokio::test]
async fn list_and_show_print_phase() {
    let s = server().await;
    let mut planned = session_json("id-1", "TASK-01");
    planned["phase"] = json!("plan_ready");
    // id-2 comes from an older server: no `phase` at all.
    Mock::given(method("GET"))
        .and(path("/api/sessions"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!([planned, session_json("id-2", "TASK-02")])),
        )
        .mount(&s)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/id-1/messages"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "messages": [], "awaitingInput": false,
            "pendingQuestion": null, "unavailable": null
        })))
        .mount(&s)
        .await;

    let h = Harness::new();
    assert_eq!(h.run(&["--url", &s.uri(), "sessions", "list"]).await, 0);
    let v = h.json();
    assert_eq!(v[0]["phase"], "plan_ready");
    assert!(v[1].get("phase").is_none_or(|p| p.is_null()), "{v}");

    let mut tty = Harness::new();
    tty.tty = true;
    assert_eq!(tty.run(&["--url", &s.uri(), "sessions", "list"]).await, 0);
    let out = tty.out.text();
    assert!(out.contains("PHASE") && out.contains("plan_ready"), "{out}");

    let mut show = Harness::new();
    show.tty = true;
    assert_eq!(
        show.run(&["--url", &s.uri(), "sessions", "show", "TASK-01"])
            .await,
        0
    );
    let out = show.out.text();
    assert!(
        out.lines()
            .any(|l| l.contains("phase") && l.contains("plan_ready")),
        "{out}"
    );
}

#[tokio::test]
async fn messages_json_passes_limit_and_include_user() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/id-2/messages"))
        .and(query_param("limit", "2"))
        .and(query_param("includeUser", "true"))
        .respond_with(ResponseTemplate::new(200).set_body_json(messages_body()))
        .mount(&s)
        .await;
    let h = Harness::new();
    assert_eq!(
        h.run(&[
            "--url",
            &s.uri(),
            "messages",
            "2",
            "-n",
            "2",
            "--include-user"
        ])
        .await,
        0
    );
    let v = h.json();
    assert_eq!(v["session"], "TASK-02");
    assert_eq!(v["awaitingInput"], true);
    assert_eq!(v["pendingQuestion"], "Done.\n\nPush?");
    assert_eq!(v["messages"][0]["role"], "user");
    assert_eq!(v["messages"][1]["text"], "Done.\n\nPush?");
}

#[tokio::test]
async fn messages_on_tty_prints_question_and_texts() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/id-1/messages"))
        .and(query_param("limit", "5"))
        .respond_with(ResponseTemplate::new(200).set_body_json(messages_body()))
        .mount(&s)
        .await;
    let mut h = Harness::new();
    h.tty = true;
    assert_eq!(h.run(&["--url", &s.uri(), "messages", "TASK-01"]).await, 0);
    let out = h.out.text();
    assert!(out.starts_with("awaiting input: Done."), "{out}");
    assert!(out.contains("── assistant · - ──"), "{out}");
    assert!(out.contains("── user ·"), "{out}");
    assert!(out.contains("Build it"), "{out}");
}

#[tokio::test]
async fn messages_on_tty_strip_control_characters() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/id-1/messages"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "messages": [{"role": "assistant", "text": "a\u{1b}[2Jb\nc?", "ts": 0}],
            "awaitingInput": true, "pendingQuestion": "a\u{1b}[2Jb\nc?", "unavailable": null
        })))
        .mount(&s)
        .await;
    let mut h = Harness::new();
    h.tty = true;
    assert_eq!(h.run(&["--url", &s.uri(), "messages", "TASK-01"]).await, 0);
    let out = h.out.text();
    assert!(!out.contains('\u{1b}'), "{out:?}");
    assert!(out.contains("a[2Jb\nc?"), "{out:?}");
    // JSON keeps the text verbatim.
    let j = Harness::new();
    assert_eq!(j.run(&["--url", &s.uri(), "messages", "TASK-01"]).await, 0);
    assert_eq!(j.json()["messages"][0]["text"], "a\u{1b}[2Jb\nc?");
}

#[tokio::test]
async fn messages_needs_full_scope() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/id-1/messages"))
        .respond_with(
            ResponseTemplate::new(403).set_body_json(json!({"error":"insufficient_scope"})),
        )
        .mount(&s)
        .await;
    let h = Harness::new();
    assert_eq!(h.run(&["--url", &s.uri(), "messages", "TASK-01"]).await, 4);
    assert!(
        h.err
            .text()
            .contains("`shepherd messages` needs a 'full' token"),
        "{}",
        h.err.text()
    );
}

#[tokio::test]
async fn messages_limit_out_of_range_is_usage() {
    let h = Harness::new();
    assert_eq!(
        h.run(&["--url", "http://127.0.0.1:9", "messages", "x", "-n", "101"])
            .await,
        2
    );
}

#[tokio::test]
async fn show_falls_back_to_get_session_and_names_full_scope() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/archived-id"))
        .respond_with(
            ResponseTemplate::new(403).set_body_json(json!({"error":"insufficient_scope"})),
        )
        .mount(&s)
        .await;
    let h = Harness::new();
    let code = h
        .run(&["--url", &s.uri(), "sessions", "show", "archived-id"])
        .await;
    assert_eq!(code, 4);
    assert!(
        h.err.text().contains("needs a 'full' token"),
        "{}",
        h.err.text()
    );
    assert_eq!(h.out.text(), "");
}

#[tokio::test]
async fn show_unknown_is_not_found() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/nope"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({"error":"not found"})))
        .mount(&s)
        .await;
    let h = Harness::new();
    assert_eq!(
        h.run(&["--url", &s.uri(), "sessions", "show", "nope"])
            .await,
        5
    );
}

#[tokio::test]
async fn status_summarizes() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/holds"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id-1": {"code": "usage"}})))
        .mount(&s)
        .await;
    let h = Harness::new();
    assert_eq!(h.run(&["--url", &s.uri(), "status"]).await, 0);
    let v = h.json();
    assert_eq!(v["sessions"]["total"], 2);
    assert_eq!(v["sessions"]["byStatus"]["running"], 2);
    assert_eq!(v["held"], 1);
    assert_eq!(v["versionMatch"], true);
}

#[tokio::test]
async fn version_mismatch_warns_on_stderr() {
    let s = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/api/health"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"ok": true, "version": "0.0.1"})),
        )
        .mount(&s)
        .await;
    with_sessions(&s).await;
    let h = Harness::new();
    assert_eq!(h.run(&["--url", &s.uri(), "sessions", "list"]).await, 0);
    assert!(
        h.err.text().contains("server is v0.0.1"),
        "{}",
        h.err.text()
    );
}

#[tokio::test]
async fn holds_git_reviews_label_by_designation() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/holds"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"id-1": {"code": "usage", "params": {"pct": 90}}})),
        )
        .mount(&s)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/git"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id-2": {"state": "open", "checks": "passing", "deployConfigured": false, "number": 12, "title": "feat: x"}
        })))
        .mount(&s)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/reviews/inflight"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([
            {"id": "id-1", "provider": "claude", "model": "opus", "effort": "high"}
        ])))
        .mount(&s)
        .await;
    for (verb, needle) in [("holds", "TASK-01"), ("git", "#12"), ("reviews", "opus")] {
        let mut h = Harness::new();
        h.tty = true;
        assert_eq!(h.run(&["--url", &s.uri(), verb]).await, 0, "{verb}");
        assert!(h.out.text().contains(needle), "{verb}: {}", h.out.text());
    }
    let h = Harness::new();
    assert_eq!(h.run(&["--url", &s.uri(), "git"]).await, 0);
    assert_eq!(h.json()["id-2"]["number"], 12);
}

#[tokio::test]
async fn unauthorized_without_token_says_login() {
    let s = server().await;
    Mock::given(method("GET"))
        .and(path("/api/sessions"))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({"error":"unauthorized"})))
        .mount(&s)
        .await;
    let mut h = Harness::new();
    h.env.remove("SHEPHERD_TOKEN");
    assert_eq!(h.run(&["--url", &s.uri(), "sessions", "list"]).await, 3);
    assert!(
        h.err.text().contains("no access token configured"),
        "{}",
        h.err.text()
    );
}

#[tokio::test]
async fn server_error_and_unreachable() {
    let s = server().await;
    Mock::given(method("GET"))
        .and(path("/api/sessions"))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({"error":"boom"})))
        .mount(&s)
        .await;
    let h = Harness::new();
    assert_eq!(h.run(&["--url", &s.uri(), "sessions", "list"]).await, 8);

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let dead = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let h = Harness::new();
    assert_eq!(h.run(&["--url", &dead, "sessions", "list"]).await, 7);
}

#[tokio::test]
async fn usage_errors_exit_2() {
    let h = Harness::new();
    assert_eq!(h.run(&["bogus"]).await, 2);
    assert_eq!(h.run(&["--url", "ftp://x", "status"]).await, 2);
    let h = Harness::new();
    assert_eq!(h.run(&["--version"]).await, 0);
    assert!(h.out.text().contains(shepherd_cli::CLI_VERSION));
}

#[tokio::test]
async fn tty_output_strips_terminal_sequences() {
    let s = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/api/health"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"ok": true, "version": EVIL})),
        )
        .mount(&s)
        .await;
    let mut evil = session_json("id-1", "TASK-01");
    evil["name"] = json!(EVIL);
    evil["prompt"] = json!(format!("{EVIL}\n{EVIL}"));
    Mock::given(method("GET"))
        .and(path("/api/sessions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([evil])))
        .mount(&s)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/id-1/messages"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "messages": [], "awaitingInput": true, "pendingQuestion": EVIL, "unavailable": null
        })))
        .mount(&s)
        .await;
    for args in [
        ["sessions", "list"].as_slice(),
        &["sessions", "show", "TASK-01"],
    ] {
        let h = Harness {
            tty: true,
            ..Harness::new()
        };
        let uri = s.uri();
        let mut argv = vec!["--url", uri.as_str()];
        argv.extend_from_slice(args);
        h.run(&argv).await;
        assert!(h.out.text().contains("x]0;pwn[2J31my"), "{}", h.out.text());
        assert!(h.err.text().contains("server is v"), "{}", h.err.text());
        h.assert_clean();
    }
    // JSON keeps the raw value; serde escapes it.
    let h = Harness::new();
    assert_eq!(h.run(&["--url", &s.uri(), "sessions", "list"]).await, 0);
    assert_eq!(h.json()[0]["name"], EVIL);
}

#[tokio::test]
async fn error_printer_strips_terminal_sequences() {
    let s = server().await;
    Mock::given(method("GET"))
        .and(path("/api/sessions"))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({"error": EVIL})))
        .mount(&s)
        .await;
    let h = Harness {
        tty: true,
        ..Harness::new()
    };
    assert_eq!(h.run(&["--url", &s.uri(), "sessions", "list"]).await, 8);
    assert!(
        h.err.text().contains("server error (500): x]0;pwn"),
        "{}",
        h.err.text()
    );
    h.assert_clean();
}

#[tokio::test]
async fn plan_prints_the_hash_and_the_text() {
    let s = server().await;
    with_sessions(&s).await;
    let body = json!({"plan": "# Plan\n\u{1b}[1mStep\n", "planHash": "abc", "revision": null});
    Mock::given(method("GET"))
        .and(path("/api/sessions/id-2/plan"))
        .respond_with(ResponseTemplate::new(200).set_body_json(body.clone()))
        .mount(&s)
        .await;
    let uri = s.uri();
    let h = Harness::new();
    assert_eq!(h.run(&["--url", &uri, "plan", "task-2"]).await, 0);
    assert_eq!(h.json(), body);
    let mut t = Harness::new();
    t.tty = true;
    assert_eq!(t.run(&["--url", &uri, "plan", "task-2"]).await, 0);
    let text = t.out.text();
    assert!(text.starts_with("plan hash: abc\n\n# Plan\n"), "{text}");
    assert!(!text.contains('\u{1b}'), "{text}");
}

#[tokio::test]
async fn plan_not_written_yet_is_not_found() {
    let s = server().await;
    with_sessions(&s).await;
    Mock::given(method("GET"))
        .and(path("/api/sessions/id-2/plan"))
        .respond_with(
            ResponseTemplate::new(404)
                .set_body_json(json!({"error": "no plan written yet", "code": "no_plan"})),
        )
        .mount(&s)
        .await;
    let h = Harness::new();
    assert_eq!(h.run(&["--url", &s.uri(), "plan", "task-2"]).await, 5);
    assert!(h.err.text().contains("no plan written yet"));
}
