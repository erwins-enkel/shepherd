mod common;

use common::Harness;
use serde_json::json;
use wiremock::matchers::{body_json, header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const SESSION: &str = "abcd0000-0000-4000-8000-000000000001";

fn profile(url: &str) -> Harness {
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
                    token: Some("shp_answer_fixture".into()),
                },
            )]
            .into(),
        },
    )
    .unwrap();
    h
}

fn receipt(state: &str) -> serde_json::Value {
    json!({
        "key": "demo-answer-1",
        "sessionId": SESSION,
        "decisionRef": "a".repeat(64),
        "revision": "b".repeat(64),
        "state": state,
        "createdAt": 1796313600000_i64,
        "updatedAt": 1796313601000_i64,
    })
}

fn answer_args<'a>(decision: &'a str, revision: &'a str) -> Vec<&'a str> {
    vec![
        "--profile",
        "herd",
        "answer",
        "--session",
        SESSION,
        "--decision",
        decision,
        "--revision",
        revision,
        "--option",
        "1",
        "--key",
        "demo-answer-1",
    ]
}

#[tokio::test]
async fn answer_posts_the_bound_choice_once_and_prints_the_receipt() {
    let backend = MockServer::start().await;
    let (decision, revision) = ("a".repeat(64), "b".repeat(64));
    let body = receipt("verified");
    Mock::given(method("POST"))
        .and(path(format!("/api/sessions/{SESSION}/question-answers")))
        .and(header("authorization", "Bearer shp_answer_fixture"))
        .and(body_json(json!({
            "key": "demo-answer-1",
            "decisionRef": decision,
            "revision": revision,
            "optionIndex": 1,
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(&body))
        .expect(1)
        .mount(&backend)
        .await;
    let h = profile(&backend.uri());
    assert_eq!(
        h.run(&answer_args(&decision, &revision)).await,
        0,
        "{}",
        h.err.text()
    );
    assert_eq!(h.json(), body);
}

#[tokio::test]
async fn a_stale_receipt_still_exits_zero_and_a_key_conflict_is_refused() {
    let backend = MockServer::start().await;
    let (decision, revision) = ("a".repeat(64), "b".repeat(64));
    let mut stale = receipt("stale");
    stale["code"] = json!("not_open");
    Mock::given(method("POST"))
        .and(path(format!("/api/sessions/{SESSION}/question-answers")))
        .respond_with(ResponseTemplate::new(200).set_body_json(&stale))
        .up_to_n_times(1)
        .mount(&backend)
        .await;
    Mock::given(method("POST"))
        .and(path(format!("/api/sessions/{SESSION}/question-answers")))
        .respond_with(ResponseTemplate::new(409).set_body_json(json!({
            "error": "this key was already used with a different answer",
            "code": "answer_key_conflict",
        })))
        .mount(&backend)
        .await;
    let h = profile(&backend.uri());
    assert_eq!(h.run(&answer_args(&decision, &revision)).await, 0);
    assert_eq!(h.json(), stale);
    let h = profile(&backend.uri());
    assert_eq!(h.run(&answer_args(&decision, &revision)).await, 6);
    assert!(
        h.err.text().contains("answer_key_conflict"),
        "{}",
        h.err.text()
    );
}

#[tokio::test]
async fn answer_receipt_reads_the_receipt_and_never_posts() {
    let backend = MockServer::start().await;
    let body = receipt("in_progress");
    Mock::given(method("GET"))
        .and(path(format!(
            "/api/sessions/{SESSION}/question-answers/demo-answer-1"
        )))
        .respond_with(ResponseTemplate::new(200).set_body_json(&body))
        .expect(1)
        .mount(&backend)
        .await;
    let h = profile(&backend.uri());
    assert_eq!(
        h.run(&[
            "--profile",
            "herd",
            "answer-receipt",
            "--session",
            SESSION,
            "--key",
            "demo-answer-1",
        ])
        .await,
        0,
        "{}",
        h.err.text()
    );
    assert_eq!(h.json(), body);
    let requests = backend.received_requests().await.unwrap();
    assert!(requests.iter().all(|r| r.method.as_str() == "GET"));
}

#[tokio::test]
async fn an_unknown_key_is_not_found_and_an_answer_scope_miss_names_the_scope() {
    let backend = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path(format!(
            "/api/sessions/{SESSION}/question-answers/never"
        )))
        .respond_with(
            ResponseTemplate::new(404)
                .set_body_json(json!({"error": "not found", "code": "unknown_key"})),
        )
        .mount(&backend)
        .await;
    Mock::given(method("POST"))
        .and(path(format!("/api/sessions/{SESSION}/question-answers")))
        .respond_with(
            ResponseTemplate::new(403).set_body_json(json!({"error": "insufficient_scope"})),
        )
        .mount(&backend)
        .await;
    let h = profile(&backend.uri());
    let args = [
        "--profile",
        "herd",
        "answer-receipt",
        "--session",
        SESSION,
        "--key",
        "never",
    ];
    assert_eq!(h.run(&args).await, 5);
    let h = profile(&backend.uri());
    let (decision, revision) = ("a".repeat(64), "b".repeat(64));
    assert_eq!(h.run(&answer_args(&decision, &revision)).await, 4);
    assert!(h.err.text().contains("'answer' token"), "{}", h.err.text());
}

#[tokio::test]
async fn invalid_input_is_refused_before_any_request() {
    let backend = MockServer::start().await;
    let url = backend.uri();
    let (a, b) = ("a".repeat(64), "b".repeat(64));
    let base =
        |session: &'static str, decision: String, option: &'static str, key: &'static str| {
            vec![
                "--profile".to_string(),
                "herd".into(),
                "answer".into(),
                "--session".into(),
                session.into(),
                "--decision".into(),
                decision,
                "--revision".into(),
                "b".repeat(64),
                "--option".into(),
                option.into(),
                "--key".into(),
                key.into(),
            ]
        };
    let cases: Vec<Vec<String>> = vec![
        base("TASK-07", a.clone(), "0", "k1"),
        base(SESSION, "A".repeat(64), "0", "k1"),
        base(SESSION, "short".into(), "0", "k1"),
        base(SESSION, a.clone(), "8", "k1"),
        base(SESSION, a.clone(), "0", "has space"),
        base(SESSION, a.clone(), "0", "-leading"),
        // No profile, or an ambient URL instead of one.
        vec![
            "answer".into(),
            "--session".into(),
            SESSION.into(),
            "--decision".into(),
            a.clone(),
            "--revision".into(),
            b.clone(),
            "--option".into(),
            "0".into(),
            "--key".into(),
            "k1".into(),
        ],
        vec![
            "--profile".into(),
            "herd".into(),
            "--url".into(),
            url.clone(),
            "answer-receipt".into(),
            "--session".into(),
            SESSION.into(),
            "--key".into(),
            "k1".into(),
        ],
    ];
    for args in cases {
        let h = profile(&url);
        let argv: Vec<&str> = args.iter().map(String::as_str).collect();
        assert_eq!(h.run(&argv).await, 2, "{args:?}: {}", h.err.text());
    }
    assert!(backend.received_requests().await.unwrap().is_empty());
}
