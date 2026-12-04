//! `wait` against an in-test server whose state a test changes mid-run, announcing it on
//! `/events` the way the real server does.

mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{EVIL, Harness};
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use shepherd_cli::test_support::session_json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, oneshot};
use tokio_tungstenite::tungstenite::Message;

/// A frame the socket task turns into a close instead of forwarding.
const CLOSE: &str = "close";
const ID: &str = "00000000-0000-4000-8000-000000000001";
const OTHER_ID: &str = "00000000-0000-4000-8000-000000000002";
const PEER: &str = "00000000-0000-4000-8000-000000000003";
type ReadPause = (oneshot::Sender<()>, oneshot::Receiver<()>);

struct Server {
    url: String,
    sessions: Mutex<Vec<Value>>,
    holds: Mutex<Value>,
    git: Mutex<Value>,
    attention: Mutex<Value>,
    attention_redirect: Mutex<Option<String>>,
    attention_requests: Mutex<Vec<Value>>,
    pause_attention: Mutex<Option<ReadPause>>,
    reads: AtomicUsize,
    sockets: AtomicUsize,
    frames: broadcast::Sender<String>,
}

impl Server {
    async fn start(sessions: Vec<Value>) -> Arc<Server> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let server = Arc::new(Server {
            url: format!("http://{}", listener.local_addr().unwrap()),
            sessions: Mutex::new(sessions),
            holds: Mutex::new(json!({})),
            git: Mutex::new(json!({})),
            attention: Mutex::new(json!({})),
            attention_redirect: Mutex::new(None),
            attention_requests: Mutex::new(Vec::new()),
            pause_attention: Mutex::new(None),
            reads: AtomicUsize::new(0),
            sockets: AtomicUsize::new(0),
            frames: broadcast::channel(64).0,
        });
        let s = server.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let mut peek = [0u8; 64];
                let n = stream.peek(&mut peek).await.unwrap_or(0);
                if peek[..n].starts_with(b"GET /events ") {
                    tokio::spawn(events(stream, s.frames.subscribe(), s.clone()));
                } else {
                    tokio::spawn(http(stream, s.clone()));
                }
            }
        });
        server
    }

    fn set(&self, field: &Mutex<Value>, id: &str, value: Value) {
        field.lock().unwrap()[id] = value;
    }

    fn patch_session(&self, id: &str, patch: Value) {
        let mut sessions = self.sessions.lock().unwrap();
        let s = sessions.iter_mut().find(|s| s["id"] == id).unwrap();
        for (k, v) in patch.as_object().unwrap() {
            s[k] = v.clone();
        }
    }

    fn frame(&self, event: &str, data: Value) {
        let _ = self
            .frames
            .send(json!({"event": event, "data": data}).to_string());
    }

    /// Wait for the snapshot request to reach the server with `/events` already subscribed.
    async fn reads(&self, n: usize) {
        for _ in 0..200 {
            if self.attention_requests.lock().unwrap().len() >= n {
                assert!(self.frames.receiver_count() > 0);
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the CLI never finished read {n}");
    }
}

async fn http(mut stream: TcpStream, s: Arc<Server>) {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if stream.read(&mut byte).await.unwrap_or(0) == 0 {
            return;
        }
        head.push(byte[0]);
    }
    let head = String::from_utf8_lossy(&head).to_string();
    let path = head.split_whitespace().nth(1).unwrap_or("").to_string();
    let (status, body) = match path.as_str() {
        "/api/sessions" => {
            let body = json!(*s.sessions.lock().unwrap());
            s.reads.fetch_add(1, Ordering::SeqCst);
            (200, body)
        }
        "/api/holds" => (200, s.holds.lock().unwrap().clone()),
        "/api/git" => (200, s.git.lock().unwrap().clone()),
        "/api/attention" => {
            assert!(head.starts_with("POST "));
            assert!(
                head.to_ascii_lowercase()
                    .contains("authorization: bearer shp_")
            );
            assert!(
                s.sockets.load(Ordering::SeqCst) > 0,
                "snapshot before socket"
            );
            let len = head
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().unwrap())
                })
                .expect("request body length");
            let mut payload = vec![0; len];
            stream.read_exact(&mut payload).await.unwrap();
            let request: Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(request, json!({"sessionIds": [ID]}));
            let redirect = s.attention_redirect.lock().unwrap().clone();
            if let Some(location) = redirect {
                let reply = format!(
                    "HTTP/1.1 307 X\r\nlocation: {location}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                );
                stream.write_all(reply.as_bytes()).await.unwrap();
                return;
            }
            let row = s.attention.lock().unwrap()[ID].clone();
            let row = if row.is_null() {
                current_attention()
            } else {
                row
            };
            s.attention_requests.lock().unwrap().push(request);
            let pause = s.pause_attention.lock().unwrap().take();
            if let Some((started, resume)) = pause {
                started.send(()).unwrap();
                resume.await.unwrap();
            }
            (
                200,
                json!({"backend": {"instanceId": "local", "name": "local"}, "sessions": [row]}),
            )
        }
        "/api/health" => (
            200,
            json!({"ok": true, "version": shepherd_cli::CLI_VERSION}),
        ),
        // What a `read` token gets when it asks for a session outside the active list.
        "/api/sessions/TASK-77" => (403, json!({"error": "insufficient_scope"})),
        _ => (404, json!({"error": "not found"})),
    };
    let body = body.to_string();
    let reply = format!(
        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(reply.as_bytes()).await;
}

async fn events(stream: TcpStream, mut frames: broadcast::Receiver<String>, server: Arc<Server>) {
    server.sockets.fetch_add(1, Ordering::SeqCst);
    let Ok(ws) = tokio_tungstenite::accept_async(stream).await else {
        return;
    };
    let (mut tx, mut rx) = ws.split();
    loop {
        tokio::select! {
            frame = frames.recv() => match frame {
                Ok(f) if f == CLOSE => {
                    let _ = tx.close().await;
                    return;
                }
                Ok(f) => {
                    if tx.send(Message::text(f)).await.is_err() {
                        return;
                    }
                }
                Err(_) => return,
            },
            msg = rx.next() => if !matches!(msg, Some(Ok(_))) {
                return;
            },
        }
    }
}

fn running() -> Vec<Value> {
    vec![
        session_json(ID, "TASK-01"),
        session_json(OTHER_ID, "TASK-02"),
    ]
}

fn current_attention() -> Value {
    json!({"id": ID, "title": "Task", "repoPath": "/repo", "machine": "local", "observedAt": 0,
        "availability": "current", "attention": "none"})
}

fn native_question() -> Value {
    let mut row = current_attention();
    row["nativeQuestions"] = json!([{
        "decisionRef": "ask", "provider": "codex", "question": "Which target?",
        "kind": "single", "options": ["A", "B"]
    }]);
    row
}

fn plan_approval(source: &str) -> Value {
    let mut row = current_attention();
    row["planApprovals"] = json!([{"source": source, "decisionRef": "plan"}]);
    row
}

fn pr(state: &str) -> Value {
    json!({
        "state": state, "checks": "success", "deployConfigured": false,
        "number": 12, "url": "https://forge/pr/12"
    })
}

/// Starts `shepherd wait <args>` in the background; `.await` it for the exit code.
fn spawn(h: &Harness, s: &Server, args: &[&str]) -> tokio::task::JoinHandle<i32> {
    let mut argv = vec![
        "shepherd".to_string(),
        "--url".to_string(),
        s.url.clone(),
        "wait".to_string(),
    ];
    argv.extend(args.iter().map(|a| a.to_string()));
    let mut io = h.io();
    tokio::spawn(async move { shepherd_cli::run(argv, &mut io).await })
}

async fn exit(task: tokio::task::JoinHandle<i32>) -> i32 {
    tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("wait never returned")
        .unwrap()
}

#[tokio::test]
async fn a_state_that_already_holds_returns_at_once_with_its_code() {
    let cases = [
        (json!({"haltReason": "usage_limit"}), None, 14, "halted"),
        (json!({"autopilotComplete": true}), None, 13, "done"),
        (json!({}), Some(pr("merged")), 13, "done"),
        (json!({}), Some(pr("open")), 12, "pr"),
        (json!({"autopilotPaused": true}), None, 10, "needs-input"),
    ];
    for (patch, git, code, state) in cases {
        let s = Server::start(running()).await;
        s.patch_session(ID, patch);
        if let Some(g) = git {
            s.set(&s.git, ID, g);
        }
        let h = Harness::new();
        assert_eq!(exit(spawn(&h, &s, &["TASK-01"])).await, code, "{state}");
        let v = h.json();
        assert_eq!(v["state"], state);
        assert_eq!(v["session"], ID);
        assert_eq!(v["desig"], "TASK-01");
    }
}

#[tokio::test]
async fn wakes_on_a_frame_and_names_the_question() {
    let s = Server::start(running()).await;
    let h = Harness::new();
    let task = spawn(&h, &s, &["TASK-01", "--until", "needs-input,pr"]);
    s.reads(1).await;
    s.set(
        &s.holds,
        ID,
        json!({"code": "autopilot-paused", "params": {"question": "Open the PR?"}}),
    );
    s.frame("session:hold", json!({"id": ID}));
    assert_eq!(exit(task).await, 10, "{}", h.err.text());
    let v = h.json();
    assert_eq!(v["state"], "needs-input");
    assert_eq!(v["hold"], "autopilot-paused");
    assert_eq!(v["question"], "Open the PR?");
    assert!(s.reads.load(Ordering::SeqCst) >= 2);
}

#[tokio::test]
async fn ignores_unrequested_states_and_other_sessions() {
    let s = Server::start(running()).await;
    let h = Harness::new();
    let task = spawn(&h, &s, &["TASK-01", "--until", "pr"]);
    s.reads(1).await;
    // Needs input, but only `pr` was asked for.
    s.set(&s.holds, ID, json!({"code": "blocked-menu"}));
    s.frame("session:hold", json!({"id": ID}));
    // Another session's PR.
    s.set(&s.git, OTHER_ID, pr("open"));
    s.frame("session:git", json!({"id": OTHER_ID}));
    s.reads(2).await;
    assert!(!task.is_finished(), "{}", h.out.text());
    s.set(&s.git, ID, pr("open"));
    s.frame("session:git", json!({"id": ID}));
    assert_eq!(exit(task).await, 12);
    let v = h.json();
    assert_eq!(v["state"], "pr");
    assert_eq!(
        v["pr"],
        json!({"number": 12, "url": "https://forge/pr/12", "state": "open"})
    );
}

#[tokio::test]
async fn an_archived_session_is_done_and_keeps_its_last_pr() {
    let s = Server::start(running()).await;
    s.set(&s.git, ID, pr("open"));
    let h = Harness::new();
    let task = spawn(&h, &s, &["1", "--until", "done"]);
    s.reads(1).await;
    // Archiving drops the session from the active list and from /api/git in one burst.
    s.sessions.lock().unwrap().retain(|x| x["id"] != ID);
    s.git.lock().unwrap().as_object_mut().unwrap().remove(ID);
    s.frame("session:git", json!({"id": ID}));
    s.frame("session:archived", json!({"id": ID}));
    assert_eq!(exit(task).await, 13);
    let v = h.json();
    assert_eq!(v["reason"], "archived");
    assert_eq!(v["status"], "archived");
    assert_eq!(v["pr"]["url"], "https://forge/pr/12");
}

#[tokio::test]
async fn a_change_missed_while_disconnected_is_read_on_reconnect() {
    let s = Server::start(running()).await;
    let h = Harness::new();
    let task = spawn(&h, &s, &["TASK-01"]);
    s.reads(1).await;
    // No frame announces this halt; the reconnect's re-read must find it.
    s.patch_session(ID, json!({"haltReason": "error"}));
    let _ = s.frames.send(CLOSE.to_string());
    assert_eq!(exit(task).await, 14);
    assert_eq!(h.json()["haltReason"], "error");
    assert!(h.err.text().contains("reconnecting"), "{}", h.err.text());
}

#[tokio::test]
async fn already_open_decisions_with_a_read_token() {
    let s = Server::start(running()).await;
    s.set(&s.attention, ID, native_question());
    let h = Harness::new();
    assert_eq!(exit(spawn(&h, &s, &[ID])).await, 10, "{}", h.err.text());
    assert_eq!(
        h.json(),
        json!({
            "state": "needs-input", "session": ID, "desig": "TASK-01", "status": "running",
            "hold": null, "question": "Which target?"
        })
    );

    for source in ["native", "shepherd"] {
        let s = Server::start(running()).await;
        s.set(&s.attention, ID, plan_approval(source));
        if source == "native" {
            s.set(&s.holds, ID, json!({"code": "blocked-menu"}));
        }
        let h = Harness::new();
        assert_eq!(
            exit(spawn(&h, &s, &["task-1"])).await,
            11,
            "{}",
            h.err.text()
        );
        assert_eq!(
            h.json(),
            json!({
                "state": "plan-ready", "session": ID, "desig": "TASK-01", "status": "running"
            })
        );
        assert_eq!(h.err.text(), "");
    }
}

#[tokio::test]
async fn a_decision_opening_during_the_first_snapshot_triggers_a_targeted_reread() {
    let s = Server::start(running()).await;
    let (started, reading) = oneshot::channel();
    let (resume, paused) = oneshot::channel();
    *s.pause_attention.lock().unwrap() = Some((started, paused));
    let h = Harness::new();
    let task = spawn(&h, &s, &["TASK-01", "--until", "needs-input"]);
    tokio::time::timeout(Duration::from_secs(5), reading)
        .await
        .unwrap()
        .unwrap();
    s.set(&s.attention, ID, native_question());
    s.frame("session:attention-changed", json!({"id": ID}));
    resume.send(()).unwrap();
    assert_eq!(exit(task).await, 10, "{}", h.err.text());
    assert_eq!(s.attention_requests.lock().unwrap().len(), 2);
    assert_eq!(s.reads.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn only_the_snapshot_can_report_an_open_plan() {
    let s = Server::start(running()).await;
    let h = Harness::new();
    let task = spawn(&h, &s, &["TASK-01", "--until", "plan-ready"]);
    s.reads(1).await;
    s.frame(
        "session:plangate",
        json!({"id": ID, "gate": {"approved": true}}),
    );
    s.reads(2).await;
    assert!(!task.is_finished());
    s.set(&s.attention, ID, plan_approval("shepherd"));
    s.frame("session:attention-changed", json!({"id": ID}));
    assert_eq!(exit(task).await, 11, "{}", h.err.text());
    assert_eq!(s.attention_requests.lock().unwrap().len(), 3);
    assert_eq!(s.reads.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn wait_keeps_attention_requests_on_the_selected_backend() {
    let s = Server::start(running()).await;
    let redirect = wiremock::MockServer::start().await;
    *s.attention_redirect.lock().unwrap() = Some(format!("{}/api/attention", redirect.uri()));
    let h = Harness::new();
    assert_eq!(exit(spawn(&h, &s, &[ID])).await, 1);
    assert!(h.out.text().is_empty());
    assert!(h.err.text().contains("307"), "{}", h.err.text());
    assert!(redirect.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn reconnect_reads_open_decisions_without_replay() {
    for (row, state, code) in [
        (native_question(), "needs-input", 10),
        (plan_approval("native"), "plan-ready", 11),
    ] {
        let s = Server::start(running()).await;
        let h = Harness::new();
        let task = spawn(&h, &s, &["1", "--until", state]);
        s.reads(1).await;
        s.set(&s.attention, ID, row);
        s.frames.send(CLOSE.to_string()).unwrap();
        assert_eq!(exit(task).await, code, "{}", h.err.text());
        assert_eq!(s.sockets.load(Ordering::SeqCst), 2);
        assert_eq!(s.reads.load(Ordering::SeqCst), 2);
    }
}

#[tokio::test]
async fn unrelated_frames_do_not_reread_attention() {
    let s = Server::start(running()).await;
    let h = Harness::new();
    let task = spawn(
        &h,
        &s,
        &["TASK-01", "--until", "needs-input", "--timeout", "1s"],
    );
    s.reads(1).await;
    s.set(&s.attention, ID, native_question());
    s.frame("session:attention-changed", json!({"id": OTHER_ID}));
    s.frame("session:activity", json!({"id": ID}));
    assert_eq!(exit(task).await, 9);
    assert_eq!(s.attention_requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn peer_recovery_rereads_attention_and_status_on_the_existing_socket() {
    for (state, code, reason) in [
        ("needs-input", 10, None),
        ("done", 13, Some("complete")),
        ("done", 13, Some("archived")),
    ] {
        let s = Server::start(running()).await;
        s.patch_session(
            ID,
            json!({
                "host": {"instanceId": PEER, "name": "Peer", "platform": "linux"},
                "connection": {"state": "connected", "since": 1}, "autopilotComplete": false
            }),
        );
        let h = Harness::new();
        let task = spawn(&h, &s, &["TASK-01", "--until", state]);
        s.reads(1).await;
        s.patch_session(
            ID,
            json!({"connection": {"state": "disconnected", "since": 1}}),
        );
        s.frame(
            "remote:sessions",
            json!({"instanceId": PEER, "sessions": [s.sessions.lock().unwrap()[0]]}),
        );
        match reason {
            Some("complete") => s.patch_session(ID, json!({"autopilotComplete": true})),
            Some("archived") => {
                s.sessions.lock().unwrap().retain(|row| row["id"] != ID);
                s.set(
                    &s.attention,
                    ID,
                    json!({"id": ID, "availability": "unavailable"}),
                );
            }
            _ => s.set(&s.attention, ID, native_question()),
        }
        let rows = if reason == Some("archived") {
            json!([])
        } else {
            s.patch_session(
                ID,
                json!({"connection": {"state": "connected", "since": 2}}),
            );
            json!([s.sessions.lock().unwrap()[0]])
        };
        s.frame(
            "remote:sessions",
            json!({"instanceId": "other-peer", "sessions": rows}),
        );
        s.frame(
            "remote:sessions",
            json!({"instanceId": PEER, "sessions": rows}),
        );
        assert_eq!(exit(task).await, code, "{}", h.err.text());
        assert_eq!(h.json()["state"], state);
        if let Some(reason) = reason {
            assert_eq!(h.json()["reason"], reason);
        }
        assert_eq!(s.sockets.load(Ordering::SeqCst), 1);
        assert_eq!(s.reads.load(Ordering::SeqCst), 2);
        assert_eq!(s.attention_requests.lock().unwrap().len(), 2);
    }
}

#[tokio::test]
async fn timeout_prints_the_last_state_and_exits_9() {
    let s = Server::start(running()).await;
    let h = Harness::new();
    assert_eq!(
        exit(spawn(&h, &s, &["TASK-01", "--timeout", "1s"])).await,
        9
    );
    let v = h.json();
    assert_eq!(v["state"], "timeout");
    assert_eq!(v["status"], "running");
    assert_eq!(h.err.text(), "");
}

#[tokio::test]
async fn human_line_on_a_terminal() {
    let s = Server::start(running()).await;
    s.set(&s.git, ID, pr("open"));
    let h = Harness {
        tty: true,
        ..Harness::new()
    };
    assert_eq!(exit(spawn(&h, &s, &["TASK-01"])).await, 12);
    assert_eq!(h.out.text(), "TASK-01: PR #12 https://forge/pr/12\n");
}

#[tokio::test]
async fn unknown_session_and_bad_flags() {
    let s = Server::start(running()).await;
    let h = Harness::new();
    assert_eq!(exit(spawn(&h, &s, &["TASK-99"])).await, 5);
    let h = Harness::new();
    assert_eq!(exit(spawn(&h, &s, &["TASK-77"])).await, 4);
    assert!(
        h.err
            .text()
            .contains("no active session matches \"TASK-77\""),
        "{}",
        h.err.text()
    );
    for args in [
        ["TASK-01", "--until", "nope"],
        ["TASK-01", "--timeout", "soon"],
    ] {
        let h = Harness::new();
        assert_eq!(exit(spawn(&h, &s, &args)).await, 2, "{args:?}");
    }
}

#[tokio::test]
async fn reconnect_rechecks_the_listener_before_sending_a_profile_token() {
    let s = Server::start(running()).await;
    let mut h = Harness::new();
    h.profile(&s.url, "shp_profile");
    let foreign = h.foreign_when();
    let mut io = h.io();
    let task =
        tokio::spawn(
            async move { shepherd_cli::run(["shepherd", "wait", "TASK-01"], &mut io).await },
        );
    s.reads(1).await;
    foreign.store(true, Ordering::SeqCst);
    let _ = s.frames.send(CLOSE.to_string());
    assert_eq!(exit(task).await, 1, "{}", h.err.text());
    assert!(h.err.text().contains("another user"), "{}", h.err.text());
    assert_eq!(s.reads.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn human_line_strips_terminal_sequences() {
    let s = Server::start(running()).await;
    s.set(
        &s.holds,
        ID,
        json!({"code": "autopilot-paused", "params": {"question": EVIL}}),
    );
    let h = Harness {
        tty: true,
        ..Harness::new()
    };
    assert_eq!(exit(spawn(&h, &s, &["TASK-01"])).await, 10);
    assert!(
        h.out.text().contains("needs input: x]0;pwn"),
        "{}",
        h.out.text()
    );
    h.assert_clean();
}
