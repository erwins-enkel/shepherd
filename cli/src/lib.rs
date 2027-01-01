//! The `shepherd` CLI as a library: `run` drives one invocation with all I/O injected, so tests
//! exercise the real command path in-process and a future TUI/daemon can reuse the pieces.

pub mod api;
pub mod cli;
pub mod commands;
pub mod config;
pub mod error;
pub mod loopback;
pub mod output;
pub mod resolve;
#[doc(hidden)]
pub mod test_support;

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{IsTerminal, Read, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use clap::Parser;
use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue};

use crate::cli::{Cli, Command, EventsCmd, ProfilesCmd, SessionsCmd, SlotCmd};
use crate::config::Target;
use crate::error::{CliError, Exit, Result};
use crate::output::Mode;

pub const CLI_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Everything a command touches outside the process.
pub struct Io {
    pub stdout: Box<dyn Write + Send>,
    pub stderr: Box<dyn Write + Send>,
    pub stdin: Box<dyn Read + Send>,
    pub stdout_is_tty: bool,
    pub env: HashMap<String, String>,
    pub cwd: PathBuf,
    /// Does another user own the loopback listener behind this URL? [`loopback::check`] in
    /// production; asked right before each connection that would carry a stored token.
    pub foreign_listener: Arc<dyn Fn(&str) -> bool + Send + Sync>,
}

impl Io {
    pub fn system() -> Self {
        Io {
            stdout: Box::new(std::io::stdout()),
            stderr: Box::new(std::io::stderr()),
            stdin: Box::new(std::io::stdin()),
            stdout_is_tty: std::io::stdout().is_terminal(),
            env: std::env::vars().collect(),
            cwd: std::env::current_dir().unwrap_or_default(),
            foreign_listener: Arc::new(loopback::check),
        }
    }

    /// Best-effort stderr line, sanitized like stdout (it carries server text); a closed stderr
    /// must not change the exit code.
    pub fn warn(&mut self, text: &str) {
        let _ = writeln!(self.stderr, "{}", output::plain(text, true));
    }

    /// Reads `value`, or all of stdin when it is `-`.
    pub fn text_arg(&mut self, value: &str) -> Result<String> {
        if value != "-" {
            return Ok(value.to_string());
        }
        let mut text = String::new();
        self.stdin
            .read_to_string(&mut text)
            .map_err(|e| CliError::new(Exit::Failure, format!("cannot read stdin: {e}")))?;
        Ok(text)
    }
}

/// One invocation's resolved context.
pub struct Ctx<'a> {
    pub io: &'a mut Io,
    pub mode: Mode,
    pub target: Target,
    pub client: api::Client,
}

impl Ctx<'_> {
    /// Re-checks the loopback listener before a new connection carries a stored profile token,
    /// so a port another user bound since dispatch (e.g. across a server restart) never gets it.
    /// `SHEPHERD_TOKEN` is exempt, as at dispatch.
    pub fn guard(&self) -> Result<()> {
        if profile_token(&self.io.env)
            && self.target.token.is_some()
            && (self.io.foreign_listener)(&self.target.url)
        {
            return Err(CliError::new(
                Exit::Failure,
                format!(
                    "not sending profile '{}' token to {}: the local listener on that port \
                     belongs to another user",
                    self.target.profile, self.target.url
                ),
            ));
        }
        Ok(())
    }
}

/// True when the token (if any) comes from a profile rather than `SHEPHERD_TOKEN`.
fn profile_token(env: &HashMap<String, String>) -> bool {
    env.get("SHEPHERD_TOKEN").is_none_or(|t| t.is_empty())
}

pub fn http_client(target: &Target) -> Result<api::Client> {
    build_http_client(target, reqwest::Client::builder())
}

fn build_http_client(target: &Target, builder: reqwest::ClientBuilder) -> Result<api::Client> {
    let mut headers = HeaderMap::new();
    if let Some(token) = &target.token {
        let mut value = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| {
            CliError::new(Exit::Usage, "the access token contains invalid characters")
        })?;
        value.set_sensitive(true);
        headers.insert(AUTHORIZATION, value);
    }
    let http = builder
        .default_headers(headers)
        .user_agent(concat!("shepherd-cli/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| CliError::new(Exit::Failure, format!("cannot build HTTP client: {e}")))?;
    Ok(api::Client::new_with_client(&target.url, http))
}

/// Runs one invocation and returns its exit code.
pub async fn run<I, T>(args: I, io: &mut Io) -> i32
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    let cli = match Cli::try_parse_from(args) {
        Ok(cli) => cli,
        Err(e) => {
            let text = e.render().to_string();
            let sink: &mut dyn Write = if e.use_stderr() {
                &mut io.stderr
            } else {
                &mut io.stdout
            };
            let _ = write!(sink, "{text}");
            return e.exit_code();
        }
    };
    match dispatch(cli, io).await {
        Ok(code) => code,
        Err(e) => {
            io.warn(&format!("error: {e}"));
            e.exit.code()
        }
    }
}

/// Runs the command and returns the process exit code: `Exit::Ok` except for `wait` (per reached
/// state) and `slot run` (the command's own code, or 75 when queued).
async fn dispatch(cli: Cli, io: &mut Io) -> Result<i32> {
    let mode = Mode::pick(cli.json, io.stdout_is_tty);
    if let Command::Login { token } = &cli.command {
        let token = io.text_arg(token)?;
        return commands::login::run(io, mode, cli.url.as_deref(), cli.profile.as_deref(), &token)
            .await
            .map(|()| Exit::Ok.code());
    }
    let attention_command = match &cli.command {
        Command::Attention { .. } => Some("attention"),
        Command::Question { .. } => Some("question"),
        Command::Answer(_) => Some("answer"),
        Command::AnswerReceipt { .. } => Some("answer-receipt"),
        _ => None,
    };
    let attention_profile = if let Some(name) = attention_command {
        let profile = cli
            .profile
            .as_deref()
            .ok_or_else(|| CliError::new(Exit::Usage, format!("{name} requires --profile")))?;
        if cli.url.is_some() {
            return Err(CliError::new(
                Exit::Usage,
                format!("choose the {name} backend with --profile"),
            ));
        }
        Some(profile)
    } else {
        None
    };
    let profile_diagnosis = matches!(cli.command, Command::Profiles(ProfilesCmd::Diagnose));
    if profile_diagnosis && cli.profile.is_none() {
        return Err(CliError::new(
            Exit::Usage,
            "profiles diagnose requires --profile",
        ));
    }
    let path = config::config_path(&io.env);
    let cfg = match &path {
        Some(p) => config::load(p)?,
        None => config::ConfigFile::default(),
    };
    if matches!(cli.command, Command::Profiles(ProfilesCmd::List)) {
        return commands::profiles::list(io, mode, &cfg).map(|()| Exit::Ok.code());
    }
    let mut target = if let Some(profile) = attention_profile {
        config::resolve_profile(&cfg, &io.env, profile)?
    } else {
        config::resolve(&cfg, &io.env, cli.url.as_deref(), cli.profile.as_deref())?
    };
    // The diagnostic identifies the resolved endpoint without displaying any URL credentials.
    let url = if profile_diagnosis {
        reqwest::Url::parse(&target.url)
            .map_err(|_| CliError::new(Exit::Usage, "invalid server URL"))?
            .origin()
            .ascii_serialization()
    } else {
        target.url.clone()
    };
    if target.withheld_token {
        io.warn(&format!(
            "warning: not sending profile '{}' token to {url} (a different server); \
             set SHEPHERD_TOKEN to authenticate there",
            target.profile
        ));
    }
    if profile_token(&io.env) && target.token.is_some() && (io.foreign_listener)(&target.url) {
        target.token = None;
        io.warn(&format!(
            "warning: not sending profile '{}' token to {url}: the local listener on that port \
             belongs to another user",
            target.profile
        ));
    }
    let client = if attention_profile.is_some() || profile_diagnosis {
        build_http_client(
            &target,
            reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()),
        )
        .map_err(|e| {
            if profile_diagnosis && e.exit == Exit::Failure {
                CliError::new(e.exit, format!("cannot build HTTP client for {url}"))
            } else {
                e
            }
        })?
    } else {
        http_client(&target)?
    };
    let has_token = target.token.is_some();
    let mut ctx = Ctx {
        io,
        mode,
        target,
        client,
    };
    let mut exit = Exit::Ok.code();
    let result = match cli.command {
        Command::Profiles(ProfilesCmd::List) => unreachable!("handled above"),
        Command::Profiles(ProfilesCmd::Diagnose) => {
            commands::profiles::diagnose(&mut ctx, &url).await
        }
        Command::Sessions(SessionsCmd::List { all }) => {
            commands::read::sessions_list(&mut ctx, all).await
        }
        Command::Sessions(SessionsCmd::Show { session }) => {
            commands::read::sessions_show(&mut ctx, &session).await
        }
        Command::Status => commands::read::status(&mut ctx).await,
        Command::Holds => commands::read::holds(&mut ctx).await,
        Command::Attention { sessions } => commands::read::attention(&mut ctx, &sessions).await,
        Command::Question {
            session,
            decision_ref,
        } => commands::read::question(&mut ctx, &session, decision_ref.as_deref()).await,
        Command::Answer(a) => {
            commands::answer::answer(
                &mut ctx,
                commands::answer::AnswerInput {
                    session: &a.session,
                    decision: &a.decision,
                    revision: &a.revision,
                    option: a.option,
                    key: &a.key,
                },
            )
            .await
        }
        Command::AnswerReceipt { session, key } => {
            commands::answer::receipt(&mut ctx, &session, &key).await
        }
        Command::Git { session: None } => commands::read::git(&mut ctx).await,
        Command::Git {
            session: Some(session),
        } => commands::worktree::git_session(&mut ctx, &session).await,
        Command::Diff {
            session,
            stat,
            paths,
        } => commands::worktree::diff(&mut ctx, &session, stat, &paths).await,
        Command::Cat { session, path } => commands::worktree::cat(&mut ctx, &session, &path).await,
        Command::Plan { session } => commands::read::plan(&mut ctx, &session).await,
        Command::Reviews => commands::read::reviews(&mut ctx).await,
        Command::Messages {
            session,
            limit,
            include_user,
        } => commands::read::messages(&mut ctx, &session, limit, include_user).await,
        Command::Events(EventsCmd::Tail(args)) => commands::events::tail(&mut ctx, args).await,
        Command::Wait(args) => commands::wait::wait(&mut ctx, args)
            .await
            .map(|reached| exit = reached.code()),
        Command::New(args) => commands::control::new(&mut ctx, args).await,
        Command::Steer { session, text } => {
            commands::control::steer(&mut ctx, &session, &text).await
        }
        Command::Interrupt { session } => commands::control::interrupt(&mut ctx, &session).await,
        Command::Archive { session } => commands::control::archive(&mut ctx, &session).await,
        Command::Resume { session, force } => {
            commands::control::resume(&mut ctx, &session, force).await
        }
        Command::Backlog => commands::intake::backlog(&mut ctx).await,
        Command::Issues(args) => commands::intake::issues(&mut ctx, args).await,
        Command::Drain(cmd) => commands::intake::drain(&mut ctx, cmd).await,
        Command::UpNext(cmd) => commands::upnext::run(&mut ctx, cmd).await,
        Command::Held(cmd) => commands::intake::held(&mut ctx, cmd).await,
        Command::ReviewPr { session } => commands::merge::review_pr(&mut ctx, &session).await,
        Command::ReviewPlan { session } => commands::merge::review_plan(&mut ctx, &session).await,
        Command::Go { session, plan_hash } => {
            commands::control::go(&mut ctx, &session, plan_hash).await
        }
        Command::Halt { yes } => commands::control::halt(&mut ctx, yes).await,
        Command::Retry { sessions, text } => {
            commands::control::retry(&mut ctx, &sessions, text).await
        }
        Command::MergePr(args) => commands::merge::merge_pr(&mut ctx, args).await,
        Command::Merge(args) => commands::merge::merge(&mut ctx, args).await,
        Command::Train(cmd) => commands::merge::train(&mut ctx, cmd).await,
        Command::Epics { repo, cmd } => commands::epics::run(&mut ctx, repo, cmd).await,
        Command::Slot(SlotCmd::Run { command }) => commands::slot::run(&mut ctx, command)
            .await
            .map(|code| exit = code),
        Command::Settings { cmd } => commands::settings::settings(&mut ctx, cmd).await,
        Command::RepoConfig { repo, cmd } => {
            commands::settings::repo_config(&mut ctx, repo, cmd).await
        }
        Command::Schedule(cmd) => commands::schedule::run(&mut ctx, cmd).await,
        Command::Diagnose { refresh, cmd } => {
            commands::settings::diagnose(&mut ctx, refresh, cmd).await
        }
        Command::Project(cmd) => commands::project::run(&mut ctx, cmd).await,
        Command::Login { .. } => unreachable!("handled above"),
    };
    result.map(|()| exit).map_err(|e| {
        if e.exit == Exit::Unauthenticated && !has_token {
            CliError::new(
                Exit::Unauthenticated,
                format!(
                    "no access token configured for {url}. Run `shepherd login --token <shp_…>` \
                     or set SHEPHERD_TOKEN."
                ),
            )
        } else {
            e
        }
    })
}
