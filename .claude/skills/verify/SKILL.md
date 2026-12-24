---
name: verify
description: Check a Shepherd change by really running it, the way an operator would: an isolated server on throwaway state, the changed route, screen or CLI command, one case that should fail, and the evidence. Works from a fresh clone, headless. Load before committing or opening a pull request for any change to behavior.
---

# Verify a change by running it

`scripts/check.sh` and the targeted tests (see CLAUDE.md, "Verify") come first. They don't
replace this. Start a Shepherd server of your own, use the part you changed, and show what
happened.

## Ground rules

- **Fresh clone.** Use only this checkout and the commands below, not state from earlier runs.
- **No screen.** Everything runs headless, including the browser.
- **Test data only.** The server gets a throwaway `HOME`, so it has its own empty database, no
  `gh` login, no Claude config and its own herdr state. **Never** touch the live server
  (port 7330/7331), `~/.shepherd` or the operator's herdr session. Never pass real tokens into the
  throwaway server.

Shell state does not carry between commands. Run this setup first: it puts all scratch state in
one directory per checkout and picks a free port. Every later step re-reads both in its first line.

```bash
V="${TMPDIR:-/tmp}/shepherd-verify-$(basename "$PWD")"; mkdir -p "$V/home" "$V/tmp"
PORT=$(cat "$V/port" 2>/dev/null || bun -e 'const s=Bun.listen({hostname:"127.0.0.1",port:0,socket:{data(){}}});console.log(s.port);s.stop()' | tee "$V/port")
```

## 1. Install

From the repository root, once per clone:

```bash
bun install && (cd ui && bun install)            # add `(cd extension && bun install)` for extension changes
```

## 2. Start the server with test data

Run this in the background (it keeps running):

```bash
V="${TMPDIR:-/tmp}/shepherd-verify-$(basename "$PWD")"; PORT=$(cat "$V/port")
echo $$ > "$V/server.pid"
exec env -i PATH="$PATH" HOME="$V/home" TMPDIR="$V/tmp" \
  SHEPHERD_PORT="$PORT" SHEPHERD_AGENT_INGRESS_PORT=0 SHEPHERD_PASSWORD=verify-only \
  SHEPHERD_PREVIEW_AUTO_SERVE=0 SHEPHERD_PREVIEW_PORT_BASE=$((PORT + 1)) SHEPHERD_PREVIEW_PORT_COUNT=4 \
  HERDR_SESSION=verify bun run src/index.ts > "$V/server.log" 2>&1
```

`exec` keeps the PID that `server.pid` records, so teardown stops exactly this server. The server
needs a `TMPDIR` of its own because its boot sweep deletes stale agent scratch found there. A throwaway
`HOME` doesn't isolate tailscale: it talks to the host's tailscaled. So the server needs
`SHEPHERD_PREVIEW_AUTO_SERVE=0` and a preview range of its own. Without them, its startup
reconcile runs `tailscale serve … off` across the live server's preview ports (8001–8016) and
removes the operator's tailnet previews.

It is up when `$V/server.log` shows `shepherd core on http://localhost:<port>`. That takes about
5 seconds. A `[herdr] socket unavailable; using CLI driver` line is expected and harmless. Then
log in and keep the cookie:

```bash
V="${TMPDIR:-/tmp}/shepherd-verify-$(basename "$PWD")"; PORT=$(cat "$V/port")
curl -s -c "$V/jar" -H 'content-type: application/json' -H "origin: http://localhost:$PORT" \
  -d '{"password":"verify-only"}' "http://localhost:$PORT/api/login"     # → {"ok":true}
```

The database starts empty. Create the test data your change needs through the API. A repo is a
`git init` directory under `$V`, never a real checkout.

## 3. Exercise the part that changed

**Server (`src/`)**: call the changed route with the cookie. Mutations need the `origin` and
JSON content-type headers:

```bash
V="${TMPDIR:-/tmp}/shepherd-verify-$(basename "$PWD")"; PORT=$(cat "$V/port")
curl -s -b "$V/jar" "http://localhost:$PORT/api/sessions"                 # → []
```

**UI (`ui/`)**: build the SPA (about 25 s). Your server serves `ui/build` on its own port, so
the page and the API share one origin. Don't use `bun run dev` here: its proxy rewrites `Host`,
and the server's exact-origin check then rejects every write with 403.

```bash
V="${TMPDIR:-/tmp}/shepherd-verify-$(basename "$PWD")"; PORT=$(cat "$V/port")
(cd ui && bun run build > "$V/ui-build.log" 2>&1) && echo "$PORT" > .shepherd-preview
```

Rebuild after each UI edit; the server picks the new build up without a restart.
`.shepherd-preview` lets the operator open it too (see the `shepherd-preview` skill). Drive it
with a headless browser of your own: everything here is test data, so the operator's logins
aren't needed. Use the `shared-browser` skill only for a page that needs them.

```bash
V="${TMPDIR:-/tmp}/shepherd-verify-$(basename "$PWD")"; PORT=$(cat "$V/port"); B=shepherd-verify
agent-browser --session $B open "http://localhost:$PORT/"
agent-browser --session $B snapshot -i                  # find the ref of the "Password" textbox
agent-browser --session $B fill @<ref> verify-only && agent-browser --session $B press Enter
agent-browser --session $B screenshot "$V/after-login.png"
```

On an empty database the first screen after login is the "Choose your workspace folder" dialog,
with a herdr "Problem" (no herdr server in the throwaway HOME). Both are expected.

Then go to the screen you changed, use it, and take a screenshot of the result.

**CLI (`cli/`)**: mint a token on your server and run the branch's CLI against it. The first
`cargo run` in a clone compiles the CLI (about a minute):

```bash
V="${TMPDIR:-/tmp}/shepherd-verify-$(basename "$PWD")"; PORT=$(cat "$V/port")
TOKEN=$(curl -s -b "$V/jar" -H 'content-type: application/json' -H "origin: http://localhost:$PORT" \
  -d '{"name":"verify"}' "http://localhost:$PORT/api/access-tokens" | bun -e 'console.log((await Bun.stdin.json()).token)')
SHEPHERD_URL="http://localhost:$PORT" SHEPHERD_TOKEN="$TOKEN" \
  cargo run -q --locked --manifest-path cli/Cargo.toml -- sessions list
```

**`extension/`, `native/`**: they can't run headless here. Run their targeted tests (CLAUDE.md
table) and say in the report that the app itself wasn't run.

## 4. Try one case that should fail

Pick one that matches the change and check that it fails the right way. For example:

- a wrong password gets `401 {"error":"invalid password"}`;
- an invalid body for the changed route gets a 4xx with a clear error;
- an invalid form value makes the UI show a validation message and save nothing.

## 5. Show the evidence

Put the commands and their output, and the screenshot paths, in the pull request's
`## Testing` section. Say which surfaces you ran and which you couldn't, and why.

## 6. Tear down

```bash
V="${TMPDIR:-/tmp}/shepherd-verify-$(basename "$PWD")"
agent-browser --session shepherd-verify close 2>/dev/null
PID=$(cat "$V/server.pid"); kill "$PID" 2>/dev/null
while kill -0 "$PID" 2>/dev/null; do sleep 1; done   # wait until the server has exited
pkill -f "$V/" 2>/dev/null                            # its children (e.g. the egress probe)
rm -f .shepherd-preview; rm -rf "$V"
```

If a step was slow or flaky, say so in your report.
