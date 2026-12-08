//! `project create` / `project start` (#4416): create a project on the server and start the same
//! bootstrap session as the web dialog's "Create & start". Everything runs through the server's
//! own routes; the CLI never runs git or gh itself.
//!
//! A start is sent with a fresh `Idempotency-Key` per attempt and never retried automatically: the
//! key is always printed, and `project start --key` reads that start's outcome first
//! (`GET /api/dispatches/<key>`) and only sends when the key never arrived (src/dispatch.ts).

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::project_docs::{self, Doc};
use super::{VersionCheck, list_sessions};
use crate::Ctx;
use crate::api::types::{CreateSessionSuccess, HeldQueueEntry, Session};
use crate::api::{Client, ClientInfo};
use crate::cli::{BootstrapStartArgs, ProjectCmd, ProjectCreateArgs, ProjectStartArgs};
use crate::error::{CliError, Exit, Op, Result, Scope, api_error, body_message, from_status};
use crate::output::{self, Mode};

const CREATE: Op = Op::new("project create", Scope::Full);
const START: Op = Op::new("project start", Scope::Submit);

/// EN `newproject_bootstrap_seed` (ui/messages/en.json), the prompt "Create & start" sends with the
/// bootstrap kickoff; `{idea}` is the trimmed idea or `NO_IDEA`. Parity-tested in
/// cli/tests/project.rs.
const SEED: &str = "Bootstrap this new project from the PRD in docs/prd and the design export in \
                    docs/design. The idea:\n\n{idea}";
/// EN `newproject_prd_seed_noidea`.
const NO_IDEA: &str = "(no description was provided; infer a reasonable starting scope and ask \
                       clarifying questions in the PRD)";

/// `DISPATCH_ID_RE` in src/dispatch.ts.
fn valid_key(key: &str) -> bool {
    let mut chars = key.chars();
    let ok = |c: char| c.is_ascii_alphanumeric() || "_.:-".contains(c);
    key.len() <= 128 && chars.next().is_some_and(|c| c.is_ascii_alphanumeric()) && chars.all(ok)
}

fn new_key() -> String {
    format!("pb:{}", uuid::Uuid::new_v4())
}

fn seed(idea: &str) -> String {
    let idea = idea.trim();
    SEED.replace("{idea}", if idea.is_empty() { NO_IDEA } else { idea })
}

#[derive(Serialize)]
struct ProjectRef {
    name: String,
    path: String,
    /// The resolved checkout path, also matched by the guard.
    #[serde(skip)]
    real_path: Option<String>,
}

#[derive(Serialize)]
struct SessionRef {
    id: String,
    designation: String,
}

/// The bootstrap that keeps a start from being sent.
#[derive(Serialize)]
struct Existing {
    kind: &'static str,
    id: String,
    designation: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StartReport {
    /// started | held | pending | not_requested | failed | unknown
    status: &'static str,
    session: Option<SessionRef>,
    held_id: Option<String>,
    idempotency_key: Option<String>,
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    existing: Option<Existing>,
}

impl StartReport {
    fn new(status: &'static str, key: Option<&str>) -> Self {
        StartReport {
            status,
            session: None,
            held_id: None,
            idempotency_key: key.map(str::to_string),
            error: None,
            existing: None,
        }
    }

    fn started(s: &Session, key: &str) -> Self {
        StartReport {
            session: Some(SessionRef {
                id: s.id.clone(),
                designation: s.desig.clone(),
            }),
            ..Self::new("started", Some(key))
        }
    }

    fn held(id: Option<String>, key: &str) -> Self {
        StartReport {
            held_id: id,
            ..Self::new("held", Some(key))
        }
    }

    fn failed(status: &'static str, key: Option<&str>, err: &CliError) -> Self {
        StartReport {
            error: Some(err.message.clone()),
            ..Self::new(status, key)
        }
    }
}

/// What a create learned about the project's bootstrap (#3105: a new project starts at phase 1).
#[derive(Serialize)]
struct BootstrapState {
    state: &'static str,
    phase: u8,
    complete: bool,
}

#[derive(Serialize)]
struct Report {
    project: ProjectRef,
    #[serde(skip_serializing_if = "Option::is_none")]
    warnings: Option<Vec<String>>,
    start: StartReport,
    #[serde(skip_serializing_if = "Option::is_none")]
    bootstrap: Option<BootstrapState>,
}

/// The `POST /api/projects` answer the CLI reads.
#[derive(Deserialize)]
struct Created {
    name: String,
    path: String,
    warning: Option<String>,
}

pub async fn run(ctx: &mut Ctx<'_>, cmd: ProjectCmd) -> Result<()> {
    match cmd {
        ProjectCmd::Create(args) => create(ctx, args).await,
        ProjectCmd::Start(args) => start(ctx, args).await,
    }
}

fn idea_arg(ctx: &mut Ctx<'_>, args: &BootstrapStartArgs) -> Result<String> {
    args.idea
        .as_deref()
        .map_or(Ok(String::new()), |v| ctx.io.text_arg(v))
}

async fn create(ctx: &mut Ctx<'_>, args: ProjectCreateArgs) -> Result<()> {
    let idea = idea_arg(ctx, &args.start)?;
    let docs = project_docs::collect(ctx.io, &args.prd, &args.design)?;
    let mut body = json!({ "name": args.name, "idea": idea, "createRemote": args.remote });
    if args.remote {
        body["visibility"] = json!(if args.public { "public" } else { "private" });
        if let Some(owner) = &args.owner {
            body["owner"] = json!(owner);
        }
    }
    let check = VersionCheck::start(&ctx.client);
    let created = post_project(&ctx.client, &body, &docs).await?;
    let project = ProjectRef {
        name: created.name,
        path: created.path,
        real_path: None,
    };
    let warnings: Vec<String> = created.warning.into_iter().collect();
    for code in &warnings {
        ctx.io
            .warn(&format!("warning: {} ({code})", warning_text(code)));
    }
    let (start, err) = if args.no_start {
        (StartReport::new("not_requested", None), None)
    } else {
        send_start(
            &ctx.client,
            &project.path,
            &seed(&idea),
            &args.start,
            &new_key(),
        )
        .await
    };
    let report = Report {
        project,
        warnings: Some(warnings),
        start,
        bootstrap: Some(BootstrapState {
            state: "active",
            phase: 1,
            complete: false,
        }),
    };
    print(ctx, &report)?;
    check.finish(ctx.io).await;
    err.map_or(Ok(()), Err)
}

fn warning_text(code: &str) -> &'static str {
    match code {
        "newproject_failed_gh_missing" => {
            "no GitHub repository: `gh` is not installed on the server; the local repository was kept"
        }
        "newproject_failed_gh_auth" => {
            "no GitHub repository: `gh` is not logged in on the server; the local repository was kept"
        }
        "newproject_failed_gh_exists" => {
            "no GitHub repository: one with that name already exists; the local repository was kept"
        }
        "newproject_failed_timeout" => "the GitHub step timed out; the local repository was kept",
        _ => "the GitHub step failed; the local repository was kept",
    }
}

/// `POST /api/projects`: JSON, or multipart with the documents. Multipart is outside the generated
/// client (RUST_EXCLUDED_OPERATIONS), so it goes through its HTTP client (same URL, token, timeouts).
async fn post_project(client: &Client, body: &Value, docs: &[Doc]) -> Result<Created> {
    let url = format!("{}/api/projects", client.baseurl());
    let req = client.client().post(url);
    let req = if docs.is_empty() {
        req.json(body)
    } else {
        let mut form = reqwest::multipart::Form::new().text("project", body.to_string());
        for doc in docs {
            let bytes = std::fs::read(&doc.source).map_err(|e| {
                CliError::new(
                    Exit::Failure,
                    format!("cannot read {}: {e}", doc.source.display()),
                )
            })?;
            let part = reqwest::multipart::Part::bytes(bytes)
                .file_name(doc.rel.clone())
                .mime_str("application/octet-stream")
                .map_err(|e| CliError::new(Exit::Failure, e.to_string()))?;
            form = form.part(doc.area, part);
        }
        req.multipart(form)
    };
    let resp = req.send().await.map_err(|e| {
        let mut err = crate::error::transport(&e);
        err.message.push_str(
            "; the project may have been created — run the same command again (`newproject_failed_exists` means it was)",
        );
        err
    })?;
    let status = resp.status().as_u16();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| CliError::new(Exit::Server, format!("could not read the response: {e}")))?;
    if !(200..300).contains(&status) {
        let message = body_message(&bytes);
        if status == 403 && message.as_deref() == Some("insufficient_scope") {
            return Err(CliError::new(
                Exit::InsufficientScope,
                "`shepherd project create` needs a 'full' token that is not restricted to \
                 repositories. Mint one in Settings → Access.",
            ));
        }
        return Err(from_status(status, message, CREATE));
    }
    serde_json::from_slice(&bytes).map_err(|e| {
        CliError::new(
            Exit::Server,
            format!("the server answered a payload this CLI cannot decode: {e}"),
        )
    })
}

/// `POST /api/sessions` with `bootstrap: true` under `key`, exactly once. The report, and the error
/// that sets the exit code when it did not start.
async fn send_start(
    client: &Client,
    repo: &str,
    prompt: &str,
    args: &BootstrapStartArgs,
    key: &str,
) -> (StartReport, Option<CliError>) {
    let result = client
        .create_session()
        .idempotency_key(key)
        .body_map(|b| {
            b.repo_path(repo.to_string())
                .base_branch("main".to_string())
                .prompt(prompt.to_string())
                .bootstrap(Some(true))
                .model(args.model.clone())
                .effort(args.effort)
                .agent_provider(args.provider)
        })
        .send()
        .await;
    match result {
        Ok(r) => match r.into_inner() {
            CreateSessionSuccess::Session(s) => (StartReport::started(&s, key), None),
            CreateSessionSuccess::HeldTask(h) => (StartReport::held(Some(h.id), key), None),
        },
        Err(e) => {
            use progenitor_client::Error as E;
            // No answer, or one that cannot be read: the start may have happened.
            let unknown = matches!(
                e,
                E::CommunicationError(_)
                    | E::InvalidUpgrade(_)
                    | E::ResponseBodyError(_)
                    | E::InvalidResponsePayload(..)
            );
            let mut err = api_error(e, START).await;
            if unknown {
                err.message.push_str(&format!(
                    "; the start's outcome is unknown — `shepherd project start {repo} --key {key}` \
                     (with the same --idea and flags) reads it and only sends when the key never arrived"
                ));
            }
            let status = if unknown { "unknown" } else { "failed" };
            (StartReport::failed(status, Some(key), &err), Some(err))
        }
    }
}

async fn start(ctx: &mut Ctx<'_>, args: ProjectStartArgs) -> Result<()> {
    if let Some(key) = &args.key
        && !valid_key(key)
    {
        return Err(CliError::new(
            Exit::Usage,
            "--key: not an Idempotency-Key (letters, digits and _.:- only, at most 128)",
        ));
    }
    let idea = idea_arg(ctx, &args.start)?;
    let check = VersionCheck::start(&ctx.client);
    let project = resolve_project(&ctx.client, &args.project).await?;
    let (start, err) =
        start_flow(&ctx.client, &project, &seed(&idea), &args.start, args.key).await?;
    let report = Report {
        project,
        warnings: None,
        start,
        bootstrap: None,
    };
    print(ctx, &report)?;
    check.finish(ctx.io).await;
    err.map_or(Ok(()), Err)
}

/// A path without empty, `.` or trailing segments, so `~/p//x/./` and `~/p/x` compare equal.
fn normalize(path: &str) -> String {
    let lead = if path.starts_with('/') { "/" } else { "" };
    let segs: Vec<&str> = path
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    format!("{lead}{}", segs.join("/"))
}

/// The server's repo `arg` names — by name, path, real path, display path (`~/…`, as
/// `shepherd backlog` prints it) or forge slug — from `GET /api/repos`. Never used verbatim: the
/// guard and the start need the path the server itself stores.
async fn resolve_project(client: &Client, arg: &str) -> Result<ProjectRef> {
    let repos = match client.list_repos().send().await {
        Ok(r) => r.into_inner().repos,
        Err(e) => return Err(api_error(e, START).await),
    };
    let wanted = normalize(arg);
    let by = |f: &dyn Fn(&crate::api::types::Repo) -> bool| repos.iter().find(|r| f(r));
    by(&|r| r.name == arg)
        .or_else(|| {
            by(&|r| {
                [&r.path, &r.real_path, &r.display]
                    .iter()
                    .any(|p| normalize(p) == wanted)
            })
        })
        .or_else(|| {
            by(&|r| {
                [&r.remote_slug, &r.upstream_slug]
                    .iter()
                    .any(|s| s.as_deref().is_some_and(|s| s.eq_ignore_ascii_case(arg)))
            })
        })
        .map(|r| ProjectRef {
            name: r.name.clone(),
            path: r.path.clone(),
            real_path: Some(r.real_path.clone()),
        })
        .ok_or_else(|| {
            CliError::new(
                Exit::NotFound,
                format!(
                    "no project '{arg}' on the server; pass its name, its path as `shepherd \
                     backlog` shows it, or its owner/name"
                ),
            )
        })
}

/// `--key`: the outcome of that start decides; otherwise (or once it failed or its session is gone)
/// the guard, then a new key.
async fn start_flow(
    client: &Client,
    project: &ProjectRef,
    prompt: &str,
    args: &BootstrapStartArgs,
    key: Option<String>,
) -> Result<(StartReport, Option<CliError>)> {
    if let Some(key) = key {
        match client.get_dispatch().id(key.as_str()).send().await {
            Ok(d) => {
                let d = d.into_inner();
                match d.state.as_str() {
                    "failed" => {}
                    "started" => {
                        let sessions = list_sessions(client, START).await?;
                        let live = d
                            .session_id
                            .as_ref()
                            .and_then(|id| sessions.iter().find(|s| &s.id == id));
                        if let Some(s) = live {
                            return Ok((StartReport::started(s, &key), None));
                        }
                    }
                    "held" => return Ok((StartReport::held(d.held_id, &key), None)),
                    // pending, or a state this CLI does not know: never send under it.
                    _ => return Ok((StartReport::new("pending", Some(&key)), None)),
                }
            }
            Err(e) if e.status().map(|s| s.as_u16()) == Some(404) => {
                return Ok(send_start(client, &project.path, prompt, args, &key).await);
            }
            Err(e) => {
                use progenitor_client::Error as E;
                let unknown = matches!(e, E::CommunicationError(_) | E::InvalidUpgrade(_));
                let err = api_error(e, START).await;
                if unknown {
                    return Ok((StartReport::failed("unknown", Some(&key), &err), Some(err)));
                }
                return Err(err);
            }
        }
    }
    if let Some(existing) = running_bootstrap(client, project).await? {
        let what = existing.designation.as_deref().unwrap_or(&existing.id);
        let err = CliError::new(
            Exit::Refused,
            format!(
                "a bootstrap {} is already there for {}: {what}; nothing was sent",
                if existing.kind == "held" {
                    "task is held"
                } else {
                    "session"
                },
                project.name
            ),
        );
        let mut report = StartReport::failed("failed", None, &err);
        report.existing = Some(existing);
        return Ok((report, Some(err)));
    }
    Ok(send_start(client, &project.path, prompt, args, &new_key()).await)
}

/// `stored` (a session's or held task's repoPath) is `project`'s checkout.
fn same_repo(stored: &str, project: &ProjectRef) -> bool {
    let stored = normalize(stored);
    std::iter::once(&project.path)
        .chain(project.real_path.as_ref())
        .any(|p| normalize(p) == stored)
}

/// An active bootstrap session of `repo`, else a held task for it that is (or may be: a server
/// whose held list has no `bootstrap` field) a bootstrap.
async fn running_bootstrap(client: &Client, repo: &ProjectRef) -> Result<Option<Existing>> {
    let sessions = list_sessions(client, START).await?;
    if let Some(s) = sessions
        .iter()
        .find(|s| same_repo(&s.repo_path, repo) && s.bootstrap == Some(true))
    {
        return Ok(Some(Existing {
            kind: "session",
            id: s.id.clone(),
            designation: Some(s.desig.clone()),
        }));
    }
    let held: Vec<HeldQueueEntry> = match client.list_held().send().await {
        Ok(r) => r.into_inner().0,
        Err(e) => return Err(api_error(e, START).await),
    };
    Ok(held
        .into_iter()
        .find(|h| same_repo(&h.repo_path, repo) && h.input.bootstrap != Some(false))
        .map(|h| Existing {
            kind: "held",
            id: h.id,
            designation: None,
        }))
}

fn print(ctx: &mut Ctx<'_>, report: &Report) -> Result<()> {
    if ctx.mode == Mode::Json {
        return output::json(&mut ctx.io.stdout, report);
    }
    let out = &mut ctx.io.stdout;
    let p = &report.project;
    if report.bootstrap.is_some() {
        output::line(out, &format!("created project {} at {}", p.name, p.path))?;
    }
    let s = &report.start;
    let key = s.idempotency_key.as_deref().unwrap_or("-");
    let retry = format!("shepherd project start {} --key {key}", p.path);
    let line = match s.status {
        "started" => {
            let sr = s.session.as_ref();
            format!(
                "started bootstrap session {} ({}) — key {key}",
                sr.map_or("-", |x| x.designation.as_str()),
                sr.map_or("-", |x| x.id.as_str())
            )
        }
        "held" => format!(
            "bootstrap task held as {} — key {key}; it starts when the hold releases (`shepherd held list`)",
            s.held_id.as_deref().unwrap_or("-")
        ),
        "pending" => {
            format!("the start under key {key} is still running; check again with `{retry}`")
        }
        "not_requested" => format!(
            "bootstrap not started; start it with `shepherd project start {}`",
            p.path
        ),
        "unknown" => format!("bootstrap start outcome unknown — key {key}; run `{retry}`"),
        _ => match &s.existing {
            Some(e) => format!(
                "bootstrap not started: {} {} is already there",
                if e.kind == "held" {
                    "held task"
                } else {
                    "session"
                },
                e.designation.as_deref().unwrap_or(&e.id)
            ),
            None => format!("bootstrap not started — key {key}"),
        },
    };
    output::line(out, &line)?;
    if report.bootstrap.is_some() && s.status != "not_requested" {
        let task = s
            .session
            .as_ref()
            .map_or("<task>", |x| x.designation.as_str());
        output::line(
            out,
            &format!(
                "bootstrap: phase 1 active, not complete — follow it with `shepherd wait {task}`"
            ),
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_match_dispatch_id_re() {
        assert!(valid_key(&new_key()));
        assert!(new_key().starts_with("pb:"));
        assert_ne!(new_key(), new_key());
        for bad in ["", ":x", "a b", "a/b", &"a".repeat(129)] {
            assert!(!valid_key(bad), "{bad:?}");
        }
        assert!(valid_key(&"a".repeat(128)));
    }

    #[test]
    fn seed_fills_the_idea_or_the_no_idea_text() {
        assert!(seed("  todo app ").ends_with("The idea:\n\ntodo app"));
        assert!(seed("").ends_with(NO_IDEA));
    }
}
