use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::json;

use crate::config::{ConfigFile, profile_name};
use crate::error::{CliError, ErrorBody, Exit, Op, Result, Scope, api_error};
use crate::output::{self, Mode};
use crate::{Ctx, Io};

const DIAGNOSE: Op = Op::new("profiles diagnose", Scope::Read);

pub fn list(io: &mut Io, mode: Mode, cfg: &ConfigFile) -> Result<()> {
    let default = profile_name(cfg, None);
    let profiles: Vec<_> = cfg.profiles.keys().collect();
    if mode == Mode::Json {
        return output::json(
            &mut io.stdout,
            &json!({"defaultProfile": default, "profiles": profiles}),
        );
    }
    let mut table = output::table(&["PROFILE", "DEFAULT"]);
    for name in profiles {
        output::add_row(
            &mut table,
            [name.as_str(), if *name == default { "yes" } else { "" }],
        );
    }
    if !cfg.profiles.contains_key(&default) {
        output::line(
            &mut io.stdout,
            &format!("Default profile: {}", output::plain(&default, false)),
        )?;
    }
    output::print_table(&mut io.stdout, &table)
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct Machine<'a> {
    instance_id: Option<&'a str>,
    name: Option<&'a str>,
}

pub async fn diagnose(ctx: &mut Ctx<'_>, origin: &str) -> Result<()> {
    guard(ctx, origin)?;
    let identity = response(
        ctx.client.get_authenticated_identity().send().await,
        origin,
        "/api/me",
    )
    .await?;
    if !identity.authenticated {
        return Err(CliError::new(
            Exit::Unauthenticated,
            format!("{origin}/api/me did not confirm authentication"),
        ));
    }
    guard(ctx, origin)?;
    let repos = response(ctx.client.list_repos().send().await, origin, "/api/repos").await?;
    guard(ctx, origin)?;
    let sessions = response(
        ctx.client.list_sessions().send().await,
        origin,
        "/api/sessions",
    )
    .await?;

    let backend = Machine {
        instance_id: identity
            .backend
            .as_ref()
            .and_then(|b| b.instance_id.as_deref()),
        name: identity.backend.as_ref().map(|b| b.name.as_str()),
    };
    let mut machines = BTreeMap::new();
    for session in &sessions.0 {
        match session.host.as_ref() {
            Some(host) => {
                let id = Some(host.instance_id.as_str());
                machines.entry(id).or_insert(Machine {
                    instance_id: id,
                    name: Some(host.name.as_str()),
                });
            }
            None => {
                machines.insert(backend.instance_id, backend);
            }
        }
    }
    let access = identity.access.as_ref();
    let hostname = local_hostname(ctx.io);
    let out = &mut ctx.io.stdout;
    if ctx.mode == Mode::Json {
        return output::json(
            out,
            &json!({
                "profile": ctx.target.profile,
                "cliHost": hostname,
                "backend": {"origin": origin, "instanceId": backend.instance_id, "name": backend.name},
                "authenticated": true,
                "access": access.map(|a| json!({"scope": a.scope, "repoPaths": a.repo_paths})),
                "repositories": repos.repos.iter().map(|r| json!({"name": r.name, "path": r.path})).collect::<Vec<_>>(),
                "executionHosts": machines.values().collect::<Vec<_>>(),
            }),
        );
    }

    let mut table = output::table(&["FIELD", "VALUE"]);
    let scope = access.map(|a| a.scope.to_string());
    for row in [
        ["Profile", &ctx.target.profile],
        ["CLI host", hostname.as_deref().unwrap_or("unknown")],
        ["Backend origin", origin],
        ["Backend name", backend.name.unwrap_or("unknown")],
        [
            "Backend instance ID",
            backend.instance_id.unwrap_or("unknown"),
        ],
        ["Authenticated", "yes"],
        ["Token scope", scope.as_deref().unwrap_or("unknown")],
    ] {
        output::add_row(&mut table, row);
    }
    match access.map(|a| a.repo_paths.as_deref()) {
        Some(Some([])) => output::add_row(&mut table, ["Repository grants", "none"]),
        Some(Some(paths)) => {
            for path in paths {
                output::add_row(&mut table, ["Granted repository", path]);
            }
        }
        Some(None) => output::add_row(&mut table, ["Repository grants", "unrestricted"]),
        None => output::add_row(&mut table, ["Repository grants", "unknown"]),
    }
    output::print_table(out, &table)?;

    let mut table = output::table(&["VISIBLE REPOSITORY", "CHECKOUT PATH"]);
    for repo in &repos.repos {
        output::add_row(&mut table, [&repo.name, &repo.path]);
    }
    if repos.repos.is_empty() {
        output::add_row(&mut table, ["(none)", ""]);
    }
    output::print_table(out, &table)?;

    let mut table = output::table(&["EXECUTION HOST (VISIBLE SESSIONS)", "INSTANCE ID"]);
    for machine in machines.values() {
        output::add_row(
            &mut table,
            [
                machine.name.unwrap_or("unknown"),
                machine.instance_id.unwrap_or("unknown"),
            ],
        );
    }
    if machines.is_empty() {
        output::add_row(&mut table, ["(none observed)", ""]);
    }
    output::print_table(out, &table)
}

fn guard(ctx: &Ctx<'_>, origin: &str) -> Result<()> {
    ctx.guard().map_err(|e| {
        CliError::new(
            e.exit,
            format!("the local listener at {origin} belongs to another user"),
        )
    })
}

async fn response<T, E: ErrorBody>(
    result: std::result::Result<progenitor_client::ResponseValue<T>, progenitor_client::Error<E>>,
    origin: &str,
    route: &str,
) -> Result<T> {
    match result {
        Ok(response) => Ok(response.into_inner()),
        Err(error) => {
            // Reuse the exit mapping without printing URLs or arbitrary response bodies.
            let exit = api_error(error, DIAGNOSE).await.exit;
            let reason = match exit {
                Exit::Unauthenticated => "the server rejected authentication",
                Exit::InsufficientScope => "the server refused access (insufficient scope)",
                Exit::NotFound => "the endpoint was not found",
                Exit::Refused => "the server refused access",
                Exit::Unreachable => "cannot reach the server",
                Exit::Server => "the server returned an error or invalid response",
                _ => "unexpected response from the server",
            };
            Err(CliError::new(
                exit,
                format!("GET {origin}{route}: {reason}"),
            ))
        }
    }
}

#[cfg(unix)]
fn local_hostname(_io: &Io) -> Option<String> {
    let mut bytes = [0u8; 256];
    // SAFETY: the buffer is writable for exactly the length passed to gethostname.
    if unsafe { libc::gethostname(bytes.as_mut_ptr().cast(), bytes.len()) } != 0 {
        return None;
    }
    let end = bytes.iter().position(|&b| b == 0)?;
    (end > 0).then(|| String::from_utf8_lossy(&bytes[..end]).into_owned())
}

#[cfg(not(unix))]
fn local_hostname(io: &Io) -> Option<String> {
    io.env
        .get("COMPUTERNAME")
        .filter(|name| !name.is_empty())
        .cloned()
}
