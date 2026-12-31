#!/usr/bin/env bash
#
# egress-runner.sh — process orchestrator for the per-agent network-namespace
# egress firewall (issue #551).
#
# herdr.start() spawns this as the TOP process in a PTY; herdr.stop() kills it.
# The runner sets up a per-agent rootless netns whose only egress is to IPs
# dnsmasq pins for allowlisted hosts, then execs the agent's already-composed
# inner argv (normally `bwrap <membrane+egress-override flags> -- claude …`)
# INSIDE that netns.
#
# Invocation contract (the runner also creates <tmpDir>/reload.fifo for live reloads):
#   egress-runner.sh --tmp <tmpDir> -- <inner argv...>
#
# <tmpDir> (created+owned by the caller, NOT this script) contains:
#   egress.nft     — nftables ruleset (loaded with `nft -f`).
#   dnsmasq.argv   — dnsmasq arguments, one per line (read into a bash array).
#   proxy.argv     — the 443 proxy's command line, one arg per line. It reads the
#                    allowed names from egress-hosts.json and creates proxy.ready.
#
# <inner argv...> is execed verbatim inside the netns. Its stdio (fds 0/1/2 =
# the inherited PTY) MUST pass through unchanged — do NOT redirect it.
#
# SIGKILL-robustness (the crux): the netns owner is PID 1 of a fresh pid+net+user
# ns under pdeathsig SIGKILL. If this runner dies — even by SIGKILL, where no trap
# fires — the kernel SIGKILLs that PID 1 (pdeathsig), and PID-1 death auto-reaps
# the WHOLE pidns (dnsmasq, bwrap, claude). The slirp4netns uplink is ALSO
# pdeathsig-bound because it runs host-side, outside bwrap's --die-with-parent,
# so that leash is its only reliable link to the runner. The EXIT trap is
# belt-and-suspenders for the graceful path only.

set -uo pipefail

die() {
  echo "egress-runner: $*" >&2
  exit 1
}

# ── parse args: --tmp <dir> -- <inner argv...> ────────────────────────────────
TMP=""
INNER=()
while [ $# -gt 0 ]; do
  case "$1" in
    --tmp)
      [ $# -ge 2 ] || die "--tmp requires an argument"
      TMP="$2"
      shift 2
      ;;
    --)
      shift
      INNER=("$@")
      break
      ;;
    *)
      die "unexpected argument '$1' (expected --tmp <dir> -- <inner argv...>)"
      ;;
  esac
done

[ -n "$TMP" ] || die "missing --tmp <dir>"
[ ${#INNER[@]} -gt 0 ] || die "missing inner argv after '--'"
[ -d "$TMP" ] || die "tmp dir does not exist: $TMP"
[ -r "$TMP/egress.nft" ] || die "missing or unreadable: $TMP/egress.nft"
[ -r "$TMP/dnsmasq.argv" ] || die "missing or unreadable: $TMP/dnsmasq.argv"
[ -r "$TMP/proxy.argv" ] || die "missing or unreadable: $TMP/proxy.argv"

# ── required host tools ───────────────────────────────────────────────────────
for tool in setpriv unshare slirp4netns nft dnsmasq; do
  command -v "$tool" >/dev/null 2>&1 || die "required tool not found on PATH: $tool"
done

# ── graceful-path cleanup (belt-and-suspenders; pdeathsig is the real leash) ──
cleanup() { [ -n "${SLIRP:-}" ] && kill "$SLIRP" 2>/dev/null; }
trap cleanup EXIT INT TERM

# Live-reload channel (see reload_loop below): Shepherd writes a seq here to apply a changed
# allowlist without restarting the agent. Created before the ns so it exists once the agent runs.
rm -f "$TMP/reload.fifo" "$TMP/reload.status" "$TMP/proxy.ready"
mkfifo -m 600 "$TMP/reload.fifo" || die "mkfifo failed: $TMP/reload.fifo"

# ── (A) netns owner = PID 1 of a fresh pid+net+user ns under pdeathsig ─────────
# Inside the ns: bring lo up, wait for slirp's tap0 to appear, load nft, start
# dnsmasq and the 443 proxy, then exec the inner argv (inheriting the PTY fds).
setpriv --pdeathsig SIGKILL \
  unshare --user --map-root-user --net --pid --fork --mount-proc --kill-child --forward-signals \
  bash -c '
    set -uo pipefail
    ip link set lo up 2>/dev/null || true
    for i in $(seq 1 200); do ip link show tap0 >/dev/null 2>&1 && break; sleep 0.05; done
    # Fail-closed: the agent must NEVER reach exec unless the firewall loaded.
    ip link show tap0 >/dev/null 2>&1 || {
      echo "egress-runner: tap0 never appeared; refusing to exec agent" >&2
      exit 1
    }
    # Best-effort: lets the devfwd DNAT (egress.nft) hand slirp hostfwd traffic to a dev server
    # bound to the netns loopback. Failure only means such a server stays unreachable.
    sysctl -qw net.ipv4.conf.tap0.route_localnet=1 2>/dev/null || true
    # The nft rules trust source ports below 1024 because the agent cannot bind them.
    sysctl -qw net.ipv4.ip_unprivileged_port_start=1024 2>/dev/null ||
      [ "$(cat /proc/sys/net/ipv4/ip_unprivileged_port_start 2>/dev/null)" = 1024 ] || {
      echo "egress-runner: cannot reserve ports below 1024; refusing to exec agent" >&2
      exit 1
    }
    # Best-effort: no TIME_WAIT in this netns, so the proxy can reuse its few source ports at once.
    sysctl -qw net.ipv4.tcp_max_tw_buckets=0 2>/dev/null || true
    nft -f "$1" || {
      echo "egress-runner: nft load failed; refusing to exec agent" >&2
      exit 1
    }
    mapfile -t DARGS < "$2"
    dnsmasq "${DARGS[@]}" >/dev/null 2>&1 &
    DNSMASQ_PID=$!
    sleep 0.2
    kill -0 "$DNSMASQ_PID" 2>/dev/null || {
      echo "egress-runner: dnsmasq failed to start; refusing to exec agent" >&2
      exit 1
    }
    # 443 proxy: a crash restarts it, and 443 stays closed meanwhile (nft lets only its source ports
    # out). env -i and cd /: it must not pick up config from the worktree or the agent env.
    mapfile -t PROXY < "$3/proxy.argv"
    proxy_loop() {
      cd / || return
      while :; do
        env -i BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 "${PROXY[@]}"
        sleep 0.5
      done
    }
    proxy_loop </dev/null >/dev/null 2>&1 &
    for i in $(seq 1 100); do [ -e "$3/proxy.ready" ] && break; sleep 0.05; done
    [ -e "$3/proxy.ready" ] || {
      echo "egress-runner: 443 proxy failed to start; refusing to exec agent" >&2
      tail -n 1 "$3/egress-proxy.log" >&2 2>/dev/null
      exit 1
    }
    # Live reload: Shepherd rewrites egress.reload.nft + dnsmasq.argv and writes a seq to
    # reload.fifo; this loop applies the nft script (atomic — on failure the old rules stand),
    # restarts dnsmasq on the new argv (rolling back to the old argv if it will not start), and
    # reports "<seq> ok|fail" in reload.status. It lives in this pidns, so PID-1 death reaps it.
    # stdio on /dev/null: it must never hold the agent PTY.
    reload_loop() {
      local dir="$1" req ok st
      while :; do
        read -r req < "$dir/reload.fifo" || continue
        [ -n "$req" ] || continue
        ok=fail
        if nft -f "$dir/egress.reload.nft"; then
          local old=("${DARGS[@]}")
          mapfile -t DARGS < "$dir/dnsmasq.argv"
          kill "$DNSMASQ_PID" 2>/dev/null
          # Wait for it to exit (port 53 free). The first dnsmasq is not our child, so it stays a
          # zombie until PID 1 reaps it — count that as exited.
          for _ in $(seq 1 50); do
            st=$(sed -n "s/^State:[[:space:]]*\(.\).*/\1/p" "/proc/$DNSMASQ_PID/status" 2>/dev/null)
            [ -n "$st" ] && [ "$st" != Z ] || break
            sleep 0.02
          done
          dnsmasq "${DARGS[@]}" &
          DNSMASQ_PID=$!
          sleep 0.2
          if kill -0 "$DNSMASQ_PID" 2>/dev/null; then
            ok=ok
          else
            DARGS=("${old[@]}")
            dnsmasq "${DARGS[@]}" &
            DNSMASQ_PID=$!
          fi
        fi
        echo "$req $ok" > "$dir/reload.status"
      done
    }
    reload_loop "$3" </dev/null >/dev/null 2>&1 &
    shift 3
    exec "$@"
  ' bash "$TMP/egress.nft" "$TMP/dnsmasq.argv" "$TMP" "${INNER[@]}" <&0 &
# `<&0` is load-bearing: a non-interactive bash points a background job's stdin at /dev/null,
# and bwrap --new-session denies the /dev/tty fallback — claude would exit at launch.
CHILD=$!
# Shepherd reads the netns listeners via /proc/<pid>/net/tcp (in-netns dev server, #2889).
echo "$CHILD" > "$TMP/netns.pid"

# Race gate: slirp4netns setns()es into the child's user+net namespace, which fails
# with EPERM until `unshare --map-root-user` has committed the uid_map. An unmapped
# userns reads /proc/<pid>/uid_map as EMPTY; a mapped one has a row — so poll for a
# non-empty uid_map before launching slirp (deterministic, no fixed sleep).
for _ in $(seq 1 200); do
  [ -s "/proc/$CHILD/uid_map" ] && grep -q '[0-9]' "/proc/$CHILD/uid_map" 2>/dev/null && break
  # If the child already died, bail rather than spin the full timeout.
  kill -0 "$CHILD" 2>/dev/null || break
  sleep 0.01
done

# ── (B) slirp4netns uplink, ALSO pdeathsig-bound (host-side leash) ────────────
# Host-loopback IS permitted at the slirp level (we do NOT pass the slirp flag that
# would block it) so the netns can reach the host's 127.0.0.1 control plane via the
# slirp gateway 10.0.2.2.
# The nft ruleset (policy drop + a single explicit allow for that IP:port) remains
# the real gate — dropping the slirp-level block widens nothing on its own.
# The API socket lets Shepherd add_hostfwd the session's in-netns dev port (#2889). Omitted when
# its path exceeds the AF_UNIX limit — slirp would fail to start and cut the agent's uplink.
SLIRP_API=()
API_SOCK="$TMP/slirp.sock"
rm -f "$API_SOCK"
[ ${#API_SOCK} -le 107 ] && SLIRP_API=(--api-socket "$API_SOCK")
setpriv --pdeathsig SIGKILL \
  slirp4netns --configure --mtu=65520 "${SLIRP_API[@]}" "$CHILD" tap0 &
SLIRP=$!

wait "$CHILD"   # agent runs; stdio = inherited PTY fds (never redirected)
exit $?         # propagate the agent's exit code to herdr
