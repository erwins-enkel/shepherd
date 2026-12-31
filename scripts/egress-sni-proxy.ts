/**
 * Per-session TCP 443 proxy of the autonomous egress firewall. `scripts/egress-runner.sh` starts
 * one inside the session's network namespace, beside dnsmasq and outside the agent's membrane; nft
 * redirects the agent's port-443 connections here (src/egress.ts → buildEgressConfig).
 *
 * A connection goes through only when its TLS server name is on the session's allowlist, to an
 * address the session's dnsmasq returns for that name. Everything else is refused before anything
 * is dialled. TLS is not decrypted.
 *
 * Its own process, so session traffic never touches the server's event loop.
 *
 *   bun scripts/egress-sni-proxy.ts <session egress tmp dir>
 */
import { appendFileSync } from "node:fs";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { Resolver } from "node:dns/promises";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { Transform } from "node:stream";
import { patternCovers } from "../src/egress-pattern";
import { HelloGuard, parseClientHello } from "../src/tls-client-hello";

const HTTPS_PORT = 443;
const HELLO_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 15_000;
/** How long the slower side may stay idle once the other is gone. */
const LINGER_MS = 30_000;
const RESOLVE_ATTEMPTS = 3;
const RESOLVE_RETRY_MS = 300;
/** nft lets only these source ports out on 443; the agent can't bind them (src/egress.ts). */
const MAX_SOURCE_PORT = 1023;
const MAX_TUNNELS = 900;
const MAX_LOG_LINES = 200;
/** Fatal TLS alert `access_denied`, so the client reports a refusal instead of a bare reset. */
const ALERT_ACCESS_DENIED = Buffer.from([21, 3, 3, 0, 2, 2, 49]);

export interface ProxyDeps {
  /** Allowlist patterns (`host` / `*.host`) open on 443 right now; throws → deny. */
  readHosts: () => Promise<string[]>;
  resolve: (host: string) => Promise<string[]>;
  /** Open an upstream socket from `sourcePort`. */
  dial: (address: string, sourcePort: number) => Socket;
  log: (line: string) => void;
  helloTimeoutMs?: number;
  maxTunnels?: number;
}

/** Addresses no allowed name may lead to: the namespace itself (the proxy would dial itself),
 *  slirp's own network (host loopback), link-local and multicast. */
export function isForbiddenAddress(ip: string): boolean {
  const [a, b, c] = ip.split(".").map(Number) as [number, number, number];
  return (
    a === 0 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 10 && b === 0 && c === 2)
  );
}

/** Hands out privileged source ports, one per tunnel, round robin. */
class SourcePorts {
  readonly #used = new Set<number>([HTTPS_PORT]);
  #next = 1;
  take(): number | null {
    for (let i = 0; i < MAX_SOURCE_PORT; i++) {
      const port = this.#next;
      this.#next = (port % MAX_SOURCE_PORT) + 1;
      if (this.#used.has(port)) continue;
      this.#used.add(port);
      return port;
    }
    return null;
  }
  release(port: number): void {
    this.#used.delete(port);
  }
}

function connected(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (err: Error) => {
      socket.destroy();
      reject(err);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => fail(new Error("connect timeout")));
    socket.once("error", fail);
    socket.once("connect", () => {
      socket.setTimeout(0);
      socket.off("error", fail);
      resolve();
    });
  });
}

/** The first address that answers, trying further source ports while one is still busy. */
async function dialFirst(
  addresses: string[],
  ports: SourcePorts,
  deps: ProxyDeps,
): Promise<Socket> {
  let last: Error = new Error("no usable address");
  for (const address of addresses) {
    for (let attempt = 0; attempt < MAX_SOURCE_PORT; attempt++) {
      const port = ports.take();
      if (port === null) throw new Error("no free source port");
      const socket = deps.dial(address, port);
      socket.once("close", () => ports.release(port));
      try {
        await connected(socket);
        return socket;
      } catch (err) {
        last = err as Error;
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EADDRINUSE" && code !== "EADDRNOTAVAIL") break;
      }
    }
  }
  throw last;
}

/** Pipe both ways with backpressure and half-close; the client side runs through the guard. */
function tunnel(client: Socket, upstream: Socket, guard: HelloGuard, early: Buffer): void {
  const kill = () => {
    client.destroy();
    upstream.destroy();
  };
  const filter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      try {
        done(null, guard.feed(chunk));
      } catch (err) {
        done(err as Error);
      }
    },
  });
  filter.on("error", kill);
  const settle = (closed: Socket, other: Socket) => {
    closed.once("error", kill);
    closed.once("close", () => {
      if (!other.writableEnded) other.destroy();
      else other.setTimeout(LINGER_MS, () => other.destroy());
    });
  };
  settle(client, upstream);
  settle(upstream, client);
  filter.pipe(upstream);
  if (early.length > 0) filter.write(early);
  client.pipe(filter);
  upstream.on("data", (chunk: Buffer) => guard.observeServer(chunk)); // before the pipe forwards it
  upstream.pipe(client);
}

export function createSniProxy(deps: ProxyDeps): Server {
  const ports = new SourcePorts();
  const maxTunnels = deps.maxTunnels ?? MAX_TUNNELS;
  let open = 0;

  function refuse(client: Socket, reason: string): void {
    deps.log(`refused ${reason}`);
    client.once("finish", () => client.destroy());
    client.end(ALERT_ACCESS_DENIED);
  }

  async function serve(client: Socket, hello: Buffer, sni: string, rest: Buffer): Promise<void> {
    const hosts = await deps.readHosts();
    if (!hosts.some((p) => patternCovers(p, sni))) {
      refuse(client, `host ${sni}`);
      // dnsmasq has no upstream for this name: the lookup only leaves the query-log line the
      // server reports blocked hosts from.
      await deps.resolve(sni).catch(() => []); // best-effort: the refusal answer is expected
      return;
    }
    const addresses = (await deps.resolve(sni)).filter((ip) => !isForbiddenAddress(ip));
    const upstream = await dialFirst(addresses, ports, deps);
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    upstream.write(hello);
    tunnel(client, upstream, new HelloGuard(sni), rest);
  }

  function accept(client: Socket): void {
    client.on("error", () => client.destroy());
    if (open >= maxTunnels) {
      deps.log("refused: too many connections");
      client.destroy();
      return;
    }
    open++;
    client.once("close", () => open--);
    client.setTimeout(deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS, () => {
      deps.log("refused: no ClientHello in time");
      client.destroy();
    });
    let buf: Buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const hello = parseClientHello(buf);
      if (hello.kind === "need") return;
      client.off("data", onData);
      client.pause();
      client.setTimeout(0);
      if (hello.kind === "reject") {
        refuse(client, hello.reason);
        return;
      }
      const { sni, consumed } = hello;
      serve(client, buf.subarray(0, consumed), sni, buf.subarray(consumed)).catch((err: Error) => {
        deps.log(`failed ${sni}: ${err.message}`);
        client.destroy();
      });
    };
    client.on("data", onData);
  }

  return createServer({ allowHalfOpen: true }, accept);
}

/** The session's 443 patterns, re-read per connection so a live allowlist change applies at once. */
export async function readHostsFile(path: string): Promise<string[]> {
  const v: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(v) || !v.every((h) => typeof h === "string"))
    throw new Error("invalid hosts file");
  return v;
}

/** A records from the session's dnsmasq. Retries transport errors: a live reload restarts it. */
async function resolveViaDnsmasq(resolver: Resolver, host: string): Promise<string[]> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await resolver.resolve4(host);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      const definitive = /REFUSED|NOTFOUND|NODATA/.test(code) && code !== "ECONNREFUSED";
      if (definitive || attempt === RESOLVE_ATTEMPTS) throw err;
      await Bun.sleep(RESOLVE_RETRY_MS);
    }
  }
}

/** Whether a dial really leaves from the requested source port. Bun before 1.4.0 ignores
 *  `localPort`; nft would then redirect the proxy's own dials back to it. */
export function dialsFromSourcePort(localPort: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer((peer) => {
      const seen = peer.remotePort;
      peer.destroy();
      finish(seen === localPort);
    });
    let socket: Socket | null = null;
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      socket?.destroy();
      server.close();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 2_000);
    server.once("error", () => finish(false));
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      socket = connect({ host: "127.0.0.1", port, localPort });
      socket.on("error", () => finish(false));
    });
  });
}

async function main(tmpDir: string): Promise<void> {
  if (!(await dialsFromSourcePort(MAX_SOURCE_PORT))) {
    // Never reports ready, so the runner refuses to start the agent and prints this line.
    const why = `can't dial from a chosen source port (Bun ${Bun.version}; needs 1.4.0 or newer)\n`;
    appendFileSync(join(tmpDir, "egress-proxy.log"), why, { mode: 0o600 });
    process.exit(1);
  }
  const resolver = new Resolver({ timeout: 5_000, tries: 2 });
  resolver.setServers(["127.0.0.1"]);
  let lines = 0;
  const server = createSniProxy({
    readHosts: () => readHostsFile(join(tmpDir, "egress-hosts.json")),
    resolve: (host) => resolveViaDnsmasq(resolver, host),
    dial: (host, localPort) => connect({ host, port: HTTPS_PORT, localPort, allowHalfOpen: true }),
    log: (line) => {
      if (++lines > MAX_LOG_LINES) return;
      const entry = `${new Date().toISOString()} ${line}\n`;
      appendFile(join(tmpDir, "egress-proxy.log"), entry, { mode: 0o600 }).catch(() => {}); // best-effort: diagnostics only
    },
  });
  server.once("error", (err) => {
    console.error(err);
    process.exit(1);
  });
  server.listen(HTTPS_PORT, "127.0.0.1", () => {
    // The runner starts the agent only once this file exists.
    writeFile(join(tmpDir, "proxy.ready"), "").catch(() => process.exit(1));
  });
}

if (import.meta.main) await main(process.argv[2]!);
