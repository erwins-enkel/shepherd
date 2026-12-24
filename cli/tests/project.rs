mod common;

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use common::Harness;
use serde_json::{Value, json};
use shepherd_cli::test_support::session_json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, Request, ResponseTemplate};

const REPO: &str = "/work/repo";

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn fixture() -> PathBuf {
    root().join("test/fixtures/cli-project-create")
}

fn en(key: &str) -> String {
    let text = std::fs::read_to_string(root().join("ui/messages/en.json")).unwrap();
    let v: Value = serde_json::from_str(&text).unwrap();
    v[key].as_str().unwrap().to_string()
}

/// The prompt the web dialog's bootstrap kickoff builds (`buildKickoffSeed`).
fn expected_seed(idea: &str) -> String {
    let idea = if idea.is_empty() {
        en("newproject_prd_seed_noidea")
    } else {
        idea.to_string()
    };
    en("newproject_bootstrap_seed").replace("{idea}", &idea)
}

fn created(name: &str, warning: Option<&str>) -> Value {
    let mut v = json!({
        "name": name, "path": REPO, "display": "~/work/repo", "realPath": REPO
    });
    if let Some(w) = warning {
        v["warning"] = json!(w);
    }
    v
}

fn bootstrap_session(id: &str, desig: &str) -> Value {
    let mut s = session_json(id, desig);
    s["bootstrap"] = json!(true);
    s
}

fn held_entry(id: &str, bootstrap: Option<bool>) -> Value {
    let mut input = json!({ "repoPath": REPO, "baseBranch": "main", "prompt": "p" });
    if let Some(b) = bootstrap {
        input["bootstrap"] = json!(b);
    }
    json!({ "id": id, "repoPath": REPO, "input": input, "createdAt": 0 })
}

fn dispatch(key: &str, state: &str, extra: Value) -> Value {
    let mut v = json!({ "id": key, "state": state, "createdAt": 1, "updatedAt": 2 });
    for (k, x) in extra.as_object().unwrap() {
        v[k] = x.clone();
    }
    v
}

async fn mount(s: &MockServer, verb: &str, route: &str, status: u16, body: Value) {
    Mock::given(method(verb))
        .and(path(route))
        .respond_with(ResponseTemplate::new(status).set_body_json(body))
        .mount(s)
        .await;
}

async fn requests(s: &MockServer, verb: &str, route: &str) -> Vec<Request> {
    s.received_requests()
        .await
        .unwrap()
        .into_iter()
        .filter(|r| r.method.as_str() == verb && r.url.path() == route)
        .collect()
}

fn key_of(r: &Request) -> String {
    r.headers
        .get("idempotency-key")
        .expect("Idempotency-Key header")
        .to_str()
        .unwrap()
        .to_string()
}

fn body(r: &Request) -> Value {
    serde_json::from_slice(&r.body).unwrap()
}

/// `pb:` + a UUID v4.
fn assert_fresh_key(key: &str) {
    let uuid = key.strip_prefix("pb:").expect("pb: prefix");
    let parsed = uuid::Uuid::parse_str(uuid).expect("uuid");
    assert_eq!(parsed.get_version_num(), 4, "{key}");
}

/// (field name, filename, bytes) of each part of a multipart body.
fn parts(r: &Request) -> Vec<(String, Option<String>, Vec<u8>)> {
    let ct = r.headers.get("content-type").unwrap().to_str().unwrap();
    let boundary = format!("--{}", ct.split("boundary=").nth(1).unwrap());
    let body = &r.body;
    let find = |hay: &[u8], needle: &[u8], from: usize| {
        hay[from..]
            .windows(needle.len())
            .position(|w| w == needle)
            .map(|i| i + from)
    };
    let mut out = Vec::new();
    let mut at = find(body, boundary.as_bytes(), 0).unwrap() + boundary.len();
    while &body[at..at + 2] != b"--" {
        let head_end = find(body, b"\r\n\r\n", at).unwrap();
        let head = String::from_utf8(body[at..head_end].to_vec()).unwrap();
        let next = find(body, boundary.as_bytes(), head_end).unwrap();
        let data = body[head_end + 4..next - 2].to_vec();
        let param = |p: &str| {
            head.split(&format!("{p}=\"")[..])
                .nth(1)
                .map(|t| t.split('"').next().unwrap().to_string())
        };
        out.push((param(" name").unwrap(), param("filename"), data));
        at = next + boundary.len();
    }
    out
}

/// `project create` with a session answer `session` (None: no sessions route).
async fn create_server(project: Value, session: Option<(u16, Value)>) -> MockServer {
    let s = MockServer::start().await;
    mount(&s, "POST", "/api/projects", 201, project).await;
    if let Some((status, body)) = session {
        mount(&s, "POST", "/api/sessions", status, body).await;
    }
    s
}

#[tokio::test]
async fn create_sends_json_then_the_bootstrap_start_with_a_fresh_key() {
    let s = create_server(
        created("demo", None),
        Some((201, bootstrap_session("id-1", "TASK-01"))),
    )
    .await;
    let h = Harness::new();
    let code = h
        .run(&[
            "--url",
            &s.uri(),
            "project",
            "create",
            "demo",
            "--effort",
            "high",
        ])
        .await;
    assert_eq!(code, 0, "{}", h.err.text());
    let create = requests(&s, "POST", "/api/projects").await;
    assert_eq!(create.len(), 1);
    assert_eq!(
        body(&create[0]),
        json!({"name": "demo", "idea": "", "createRemote": false})
    );
    let start = requests(&s, "POST", "/api/sessions").await;
    assert_eq!(start.len(), 1);
    let sent = body(&start[0]);
    assert_eq!(sent["repoPath"], REPO);
    assert_eq!(sent["baseBranch"], "main");
    assert_eq!(sent["bootstrap"], true);
    assert_eq!(sent["effort"], "high");
    assert_eq!(sent["prompt"], expected_seed(""));
    let key = key_of(&start[0]);
    assert_fresh_key(&key);
    assert_eq!(
        h.json(),
        json!({
            "project": {"name": "demo", "path": REPO},
            "warnings": [],
            "start": {
                "status": "started", "session": {"id": "id-1", "designation": "TASK-01"},
                "heldId": null, "idempotencyKey": key, "error": null
            },
            "bootstrap": {"state": "active", "phase": 1, "complete": false}
        })
    );
}

#[tokio::test]
async fn seed_matches_the_en_catalog_with_an_idea_from_stdin() {
    let s = create_server(
        created("demo", None),
        Some((201, bootstrap_session("id-1", "TASK-01"))),
    )
    .await;
    let mut h = Harness::new();
    h.stdin = "  A recipe planner \n".into();
    let code = h
        .run(&[
            "--url",
            &s.uri(),
            "project",
            "create",
            "demo",
            "--idea",
            "-",
        ])
        .await;
    assert_eq!(code, 0, "{}", h.err.text());
    let start = requests(&s, "POST", "/api/sessions").await;
    assert_eq!(body(&start[0])["prompt"], expected_seed("A recipe planner"));
    let create = requests(&s, "POST", "/api/projects").await;
    assert_eq!(body(&create[0])["idea"], "  A recipe planner \n");
}

#[tokio::test]
async fn documents_go_as_multipart_parts_matching_the_golden_fixture() {
    let s = create_server(created("todo-api", Some("newproject_failed_gh_auth")), None).await;
    let manifest: Value =
        serde_json::from_str(&std::fs::read_to_string(fixture().join("parts.json")).unwrap())
            .unwrap();
    let dir = fixture();
    let mut args: Vec<String> = vec!["--url".into(), s.uri(), "project".into(), "create".into()];
    let mut prev = String::new();
    for a in manifest["args"].as_array().unwrap() {
        let a = a.as_str().unwrap();
        // --prd / --design values are relative to the fixture directory.
        if prev == "--prd" || prev == "--design" {
            args.push(dir.join(a).display().to_string());
        } else {
            args.push(a.to_string());
        }
        prev = a.to_string();
    }
    args.push("--no-start".into());
    let h = Harness::new();
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let code = h.run(&argv).await;
    assert_eq!(code, 0, "{}", h.err.text());

    let create = requests(&s, "POST", "/api/projects").await;
    assert_eq!(create.len(), 1);
    let got = parts(&create[0]);
    let (name, filename, data) = &got[0];
    assert_eq!((name.as_str(), filename), ("project", &None));
    let project: Value = serde_json::from_slice(data).unwrap();
    let expected: Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("project.json")).unwrap()).unwrap();
    assert_eq!(project, expected);
    let want: Vec<(String, Option<String>, Vec<u8>)> = manifest["parts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| {
            (
                p["field"].as_str().unwrap().to_string(),
                Some(p["filename"].as_str().unwrap().to_string()),
                std::fs::read(dir.join(p["file"].as_str().unwrap())).unwrap(),
            )
        })
        .collect();
    assert_eq!(&got[1..], &want[..]);

    assert!(requests(&s, "POST", "/api/sessions").await.is_empty());
    let out = h.json();
    assert_eq!(out["warnings"], json!(["newproject_failed_gh_auth"]));
    assert_eq!(out["start"]["status"], "not_requested");
    assert_eq!(out["start"]["idempotencyKey"], Value::Null);
    assert!(h.err.text().contains("not logged in"));
}

#[tokio::test]
async fn remote_without_owner_is_a_private_personal_repo() {
    let s = create_server(created("demo", None), None).await;
    let h = Harness::new();
    let code = h
        .run(&[
            "--url",
            &s.uri(),
            "project",
            "create",
            "demo",
            "--remote",
            "--no-start",
        ])
        .await;
    assert_eq!(code, 0, "{}", h.err.text());
    let create = requests(&s, "POST", "/api/projects").await;
    assert_eq!(
        body(&create[0]),
        json!({"name": "demo", "idea": "", "createRemote": true, "visibility": "private"})
    );
}

#[tokio::test]
async fn flag_rules_refuse_before_sending() {
    // Not `MockServer::start()`: that reuses servers across tests, and another test's leftover
    // version check could still arrive on it.
    let s = MockServer::builder().start().await;
    for args in [
        &["demo", "--owner", "acme"][..],
        &["demo", "--public"],
        &["demo", "--no-start", "--model", "opus"],
        &["demo", "--prd", "/nonexistent/prd.md"],
    ] {
        let h = Harness::new();
        let uri = s.uri();
        let mut argv = vec!["--url", uri.as_str(), "project", "create"];
        argv.extend_from_slice(args);
        assert_eq!(h.run(&argv).await, 2, "{args:?}: {}", h.err.text());
    }
    let h = Harness::new();
    let code = h
        .run(&["--url", &s.uri(), "project", "start", REPO, "--key", "a b"])
        .await;
    assert_eq!(code, 2);
    assert!(s.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn existing_project_is_refused_without_a_start() {
    let s = MockServer::start().await;
    mount(
        &s,
        "POST",
        "/api/projects",
        409,
        json!({"error": "newproject_failed_exists"}),
    )
    .await;
    let h = Harness::new();
    let code = h
        .run(&["--url", &s.uri(), "project", "create", "demo"])
        .await;
    assert_eq!(code, 6);
    assert!(h.err.text().contains("newproject_failed_exists"));
    assert!(h.out.text().is_empty());
    assert!(requests(&s, "POST", "/api/sessions").await.is_empty());
}

#[tokio::test]
async fn scope_refusal_names_the_unrestricted_full_token() {
    let s = MockServer::start().await;
    mount(
        &s,
        "POST",
        "/api/projects",
        403,
        json!({"error": "insufficient_scope"}),
    )
    .await;
    let h = Harness::new();
    let code = h
        .run(&["--url", &s.uri(), "project", "create", "demo"])
        .await;
    assert_eq!(code, 4);
    assert!(h.err.text().contains("not restricted to repositories"));
}

#[tokio::test]
async fn a_refused_start_after_the_create_still_prints_the_report_and_key() {
    let s = create_server(
        created("demo", None),
        Some((400, json!({"error": "bootstrap_stack_unresolved"}))),
    )
    .await;
    let h = Harness::new();
    let code = h
        .run(&["--url", &s.uri(), "project", "create", "demo"])
        .await;
    assert_eq!(code, 6);
    let start = requests(&s, "POST", "/api/sessions").await;
    assert_eq!(start.len(), 1);
    let out = h.json();
    assert_eq!(out["project"]["path"], REPO);
    assert_eq!(out["start"]["status"], "failed");
    assert_eq!(out["start"]["idempotencyKey"], json!(key_of(&start[0])));
    assert!(
        out["start"]["error"]
            .as_str()
            .unwrap()
            .contains("bootstrap_stack_unresolved")
    );
}

#[tokio::test]
async fn an_undecodable_start_answer_is_unknown_and_never_retried() {
    let s = create_server(created("demo", None), Some((201, json!({"nope": 1})))).await;
    let h = Harness::new();
    let code = h
        .run(&["--url", &s.uri(), "project", "create", "demo"])
        .await;
    assert_eq!(code, 8);
    let start = requests(&s, "POST", "/api/sessions").await;
    assert_eq!(start.len(), 1);
    let out = h.json();
    assert_eq!(out["start"]["status"], "unknown");
    assert_eq!(out["start"]["idempotencyKey"], json!(key_of(&start[0])));
    assert!(h.err.text().contains("--key pb:"));
}

/// A server that answers `POST /api/projects` and drops every `POST /api/sessions` connection
/// without an answer; counts the session attempts.
async fn dropping_server() -> (String, Arc<AtomicUsize>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let attempts = Arc::new(AtomicUsize::new(0));
    let seen = attempts.clone();
    tokio::spawn(async move {
        loop {
            let (mut sock, _) = listener.accept().await.unwrap();
            let seen = seen.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = sock.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                        continue;
                    };
                    let head = String::from_utf8_lossy(&buf[..end]).to_lowercase();
                    let len: usize = head
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length: "))
                        .map_or(0, |v| v.trim().parse().unwrap());
                    if buf.len() < end + 4 + len {
                        continue;
                    }
                    if head.starts_with("post /api/sessions") {
                        seen.fetch_add(1, Ordering::SeqCst);
                        return; // drop: no answer
                    }
                    let (status, body) = if head.starts_with("post /api/projects") {
                        ("201 Created", created("demo", None).to_string())
                    } else {
                        ("404 Not Found", "{}".to_string())
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    return;
                }
            });
        }
    });
    (url, attempts)
}

#[tokio::test]
async fn a_lost_start_answer_is_unknown_with_the_key_and_one_attempt() {
    let (url, attempts) = dropping_server().await;
    let h = Harness::new();
    let code = h.run(&["--url", &url, "project", "create", "demo"]).await;
    assert_eq!(code, 7, "{}", h.err.text());
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    let out = h.json();
    assert_eq!(out["start"]["status"], "unknown");
    assert_fresh_key(out["start"]["idempotencyKey"].as_str().unwrap());
    assert!(h.err.text().contains("project start /work/repo --key pb:"));
}

/// The server's entry for `REPO`: its path, a different real path, `~` display and forge slug.
fn repo_entry() -> Value {
    json!({
        "name": "demo", "path": REPO, "display": "~/work/repo", "realPath": "/real/repo",
        "isFork": false, "hidden": false, "remoteSlug": "acme/demo"
    })
}

/// The routes `project start` reads, with nothing running for the repo.
async fn start_server(sessions: Value, held: Value) -> MockServer {
    let s = MockServer::start().await;
    mount(
        &s,
        "GET",
        "/api/repos",
        200,
        json!({"repos": [repo_entry()], "recentWindowDays": 3}),
    )
    .await;
    mount(&s, "GET", "/api/sessions", 200, sessions).await;
    mount(&s, "GET", "/api/held", 200, held).await;
    s
}

async fn run_start(s: &MockServer, extra: &[&str]) -> (i32, Harness) {
    let h = Harness::new();
    let uri = s.uri();
    let mut argv = vec!["--url", uri.as_str(), "project", "start", REPO];
    argv.extend_from_slice(extra);
    (h.run(&argv).await, h)
}

#[tokio::test]
async fn start_key_never_arrived_sends_once_with_that_key() {
    let s = start_server(json!([]), json!([])).await;
    mount(
        &s,
        "GET",
        "/api/dispatches/pb:k1",
        404,
        json!({"error": "not found"}),
    )
    .await;
    mount(
        &s,
        "POST",
        "/api/sessions",
        201,
        bootstrap_session("id-2", "TASK-02"),
    )
    .await;
    let (code, h) = run_start(&s, &["--key", "pb:k1", "--idea", "x"]).await;
    assert_eq!(code, 0, "{}", h.err.text());
    let start = requests(&s, "POST", "/api/sessions").await;
    assert_eq!(start.len(), 1);
    assert_eq!(key_of(&start[0]), "pb:k1");
    assert_eq!(body(&start[0])["prompt"], expected_seed("x"));
    assert_eq!(h.json()["start"]["status"], "started");
    assert!(h.json().get("bootstrap").is_none());
}

#[tokio::test]
async fn start_key_that_arrived_is_reported_not_resent() {
    let cases = [
        (dispatch("pb:k", "pending", json!({})), "pending"),
        (
            dispatch("pb:k", "started", json!({"sessionId": "id-7"})),
            "started",
        ),
        (dispatch("pb:k", "held", json!({"heldId": "h-1"})), "held"),
    ];
    for (d, status) in cases {
        let s = start_server(json!([bootstrap_session("id-7", "TASK-07")]), json!([])).await;
        mount(&s, "GET", "/api/dispatches/pb:k", 200, d).await;
        let (code, h) = run_start(&s, &["--key", "pb:k"]).await;
        assert_eq!(code, 0, "{status}: {}", h.err.text());
        assert!(
            requests(&s, "POST", "/api/sessions").await.is_empty(),
            "{status}"
        );
        let out = h.json();
        assert_eq!(out["start"]["status"], status);
        assert_eq!(out["start"]["idempotencyKey"], "pb:k");
        if status == "held" {
            assert_eq!(out["start"]["heldId"], "h-1");
        }
        if status == "started" {
            assert_eq!(out["start"]["session"]["designation"], "TASK-07");
        }
    }
}

#[tokio::test]
async fn start_key_that_failed_or_lost_its_session_starts_under_a_new_key() {
    for d in [
        dispatch(
            "pb:old",
            "failed",
            json!({"code": "dispatch_interrupted", "reason": "restart"}),
        ),
        dispatch("pb:old", "started", json!({"sessionId": "gone"})),
    ] {
        let s = start_server(json!([]), json!([])).await;
        mount(&s, "GET", "/api/dispatches/pb:old", 200, d).await;
        mount(
            &s,
            "POST",
            "/api/sessions",
            201,
            bootstrap_session("id-3", "TASK-03"),
        )
        .await;
        let (code, h) = run_start(&s, &["--key", "pb:old"]).await;
        assert_eq!(code, 0, "{}", h.err.text());
        let start = requests(&s, "POST", "/api/sessions").await;
        assert_eq!(start.len(), 1);
        let key = key_of(&start[0]);
        assert_ne!(key, "pb:old");
        assert_fresh_key(&key);
        assert_eq!(h.json()["start"]["idempotencyKey"], json!(key));
    }
}

#[tokio::test]
async fn guard_refuses_when_a_bootstrap_runs_or_is_held() {
    let mut other_repo = bootstrap_session("id-9", "TASK-09");
    other_repo["repoPath"] = json!("/work/other");
    let plain = session_json("id-8", "TASK-08");
    let cases = [
        (json!([bootstrap_session("id-7", "TASK-07")]), json!([])),
        (json!([]), json!([held_entry("h-1", Some(true))])),
        // A held list without the bootstrap field blocks any held task of the repo.
        (json!([]), json!([held_entry("h-2", None)])),
    ];
    for (sessions, held) in cases {
        let s = start_server(sessions, held).await;
        let (code, h) = run_start(&s, &[]).await;
        assert_eq!(code, 6, "{}", h.err.text());
        assert!(requests(&s, "POST", "/api/sessions").await.is_empty());
        let out = h.json();
        assert_eq!(out["start"]["status"], "failed");
        assert!(out["start"]["existing"]["id"].is_string());
        assert_eq!(out["start"]["idempotencyKey"], Value::Null);
    }
    // A plain session, another repo's bootstrap and a held non-bootstrap task do not block.
    let s = start_server(
        json!([plain, other_repo]),
        json!([held_entry("h-3", Some(false))]),
    )
    .await;
    mount(
        &s,
        "POST",
        "/api/sessions",
        201,
        bootstrap_session("id-4", "TASK-04"),
    )
    .await;
    let (code, h) = run_start(&s, &[]).await;
    assert_eq!(code, 0, "{}", h.err.text());
    assert_eq!(requests(&s, "POST", "/api/sessions").await.len(), 1);
}

#[tokio::test]
async fn every_first_start_uses_a_fresh_key() {
    let s = start_server(json!([]), json!([])).await;
    mount(
        &s,
        "POST",
        "/api/sessions",
        400,
        json!({"error": "bootstrap_stack_unresolved"}),
    )
    .await;
    for _ in 0..2 {
        let (code, _) = run_start(&s, &[]).await;
        assert_eq!(code, 6);
    }
    let keys: Vec<String> = requests(&s, "POST", "/api/sessions")
        .await
        .iter()
        .map(key_of)
        .collect();
    assert_eq!(keys.len(), 2);
    assert_ne!(keys[0], keys[1]);
}

#[tokio::test]
async fn start_resolves_every_spelling_through_the_repo_list() {
    for arg in [
        "demo",
        REPO,
        "~/work/repo",
        "~/work//repo/./",
        "/real/repo/",
        "ACME/demo",
    ] {
        let s = start_server(json!([]), json!([])).await;
        mount(
            &s,
            "POST",
            "/api/sessions",
            201,
            bootstrap_session("id-5", "TASK-05"),
        )
        .await;
        let h = Harness::new();
        let code = h.run(&["--url", &s.uri(), "project", "start", arg]).await;
        assert_eq!(code, 0, "{arg}: {}", h.err.text());
        let start = requests(&s, "POST", "/api/sessions").await;
        assert_eq!(body(&start[0])["repoPath"], REPO, "{arg}");
        assert_eq!(h.json()["project"], json!({"name": "demo", "path": REPO}));
    }
    // Unknown: never sent verbatim.
    for arg in ["missing", "/work/other", "~/work/other"] {
        let s = start_server(json!([]), json!([])).await;
        let h = Harness::new();
        let code = h.run(&["--url", &s.uri(), "project", "start", arg]).await;
        assert_eq!(code, 5, "{arg}");
        assert!(requests(&s, "POST", "/api/sessions").await.is_empty());
    }
}

#[tokio::test]
async fn guard_matches_a_display_path_arg_and_a_session_under_the_real_path() {
    let mut real = bootstrap_session("id-7", "TASK-07");
    real["repoPath"] = json!("/real/repo");
    for (sessions, held) in [
        (json!([bootstrap_session("id-7", "TASK-07")]), json!([])),
        (json!([real]), json!([])),
        (json!([]), json!([held_entry("h-1", Some(true))])),
    ] {
        let s = start_server(sessions, held).await;
        let h = Harness::new();
        let code = h
            .run(&["--url", &s.uri(), "project", "start", "~/work/repo"])
            .await;
        assert_eq!(code, 6, "{}", h.err.text());
        assert!(requests(&s, "POST", "/api/sessions").await.is_empty());
    }
}

#[tokio::test]
async fn human_output_names_creation_start_and_the_open_bootstrap() {
    let s = create_server(
        created("demo", None),
        Some((201, bootstrap_session("id-1", "TASK-01"))),
    )
    .await;
    let mut h = Harness::new();
    h.tty = true;
    let code = h
        .run(&["--url", &s.uri(), "project", "create", "demo"])
        .await;
    assert_eq!(code, 0, "{}", h.err.text());
    let text = h.out.text();
    assert!(
        text.contains("created project demo at /work/repo"),
        "{text}"
    );
    assert!(text.contains("started bootstrap session TASK-01 (id-1) — key pb:"));
    assert!(text.contains("not complete — follow it with `shepherd wait TASK-01`"));
}
