import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSniProxy,
  dialsFromSourcePort,
  isForbiddenAddress,
  type ProxyDeps,
  readHostsFile,
} from "../scripts/egress-sni-proxy";
import { hello, record } from "./tls-hello-builder";

const ALERT = Buffer.from([21, 3, 3, 0, 2, 2, 49]);
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function listen(server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("error", () => s.destroy());
  });
  cleanups.push(() => {
    server.close();
    for (const s of sockets) s.destroy();
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );
}

/** A proxy whose dials land on a loopback upstream; records what it resolved, dialled and logged. */
async function setup(over: Partial<ProxyDeps> = {}, onUpstream = (s: Socket) => void s.pipe(s)) {
  const upstreamPort = await listen(createServer({ allowHalfOpen: true }, onUpstream));
  const seen = { resolved: [] as string[], dialled: [] as string[], logs: [] as string[] };
  const ports: number[] = [];
  const proxyPort = await listen(
    createSniProxy({
      readHosts: async () => ["a.example.com", "*.wild.example.com"],
      resolve: async (h) => {
        seen.resolved.push(h);
        return ["93.184.216.34"];
      },
      dial: (address, port) => {
        seen.dialled.push(address);
        ports.push(port);
        return connect({ host: "127.0.0.1", port: upstreamPort, allowHalfOpen: true });
      },
      log: (l) => void seen.logs.push(l),
      ...over,
    }),
  );
  return { proxyPort, upstreamPort, seen, ports };
}

/** Send `parts` one by one, half-close, and return everything received until close. */
function exchange(port: number, parts: Buffer[], end = true): Promise<Buffer> {
  return new Promise((resolve) => {
    const got: Buffer[] = [];
    const s = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
    cleanups.push(() => s.destroy());
    s.on("data", (d) => got.push(Buffer.from(d)));
    s.on("error", () => {});
    s.on("end", () => s.end());
    s.on("close", () => resolve(Buffer.concat(got)));
    s.on("connect", async () => {
      for (const p of parts) {
        s.write(p);
        await Bun.sleep(5);
      }
      if (end) s.end();
    });
  });
}

describe("createSniProxy", () => {
  test("an allowed name is resolved by the proxy and tunnelled byte for byte", async () => {
    const { proxyPort, seen, ports } = await setup();
    const h = hello("a.example.com");
    const body = record(23, Buffer.alloc(9000, 3));
    // Hello split over TCP segments, with the next record glued to its tail.
    const parts = [h.subarray(0, 3), h.subarray(3, 50), Buffer.concat([h.subarray(50), body])];
    const sent = Buffer.concat(parts);
    expect((await exchange(proxyPort, parts)).equals(sent)).toBe(true);
    expect(seen.resolved).toEqual(["a.example.com"]);
    expect(seen.dialled).toEqual(["93.184.216.34"]);
    expect(ports.every((p) => p >= 1 && p <= 1023 && p !== 443)).toBe(true);
  });

  test("a wildcard covers subdomains only", async () => {
    const { proxyPort, seen } = await setup();
    const ok = hello("x.wild.example.com");
    expect((await exchange(proxyPort, [ok])).equals(ok)).toBe(true);
    expect((await exchange(proxyPort, [hello("wild.example.com")], false)).equals(ALERT)).toBe(
      true,
    );
    expect(seen.dialled).toHaveLength(1);
  });

  test("a name off the list gets an alert, is looked up for reporting and never dialled", async () => {
    const { proxyPort, seen } = await setup();
    const got = await exchange(proxyPort, [hello("b.example.com")], false);
    expect(got.equals(ALERT)).toBe(true);
    expect(seen.resolved).toEqual(["b.example.com"]);
    expect(seen.dialled).toEqual([]);
  });

  test("non-TLS is refused without a lookup", async () => {
    const { proxyPort, seen } = await setup();
    expect((await exchange(proxyPort, [Buffer.from("SSH-2.0-x\r\n")], false)).equals(ALERT)).toBe(
      true,
    );
    expect(seen).toEqual({ resolved: [], dialled: [], logs: ["refused not-tls"] });
  });

  test("a silent client is dropped after the deadline", async () => {
    const { proxyPort, seen } = await setup({ helloTimeoutMs: 50 });
    expect((await exchange(proxyPort, [], false)).length).toBe(0);
    expect(seen.logs).toEqual(["refused: no ClientHello in time"]);
  });

  test("an unreadable hosts list denies", async () => {
    const { proxyPort, seen } = await setup({ readHosts: () => Promise.reject(new Error("gone")) });
    expect((await exchange(proxyPort, [hello("a.example.com")], false)).length).toBe(0);
    expect(seen.dialled).toEqual([]);
  });

  test("a list change applies to the next connection", async () => {
    let hosts = ["a.example.com"];
    const { proxyPort } = await setup({ readHosts: async () => hosts });
    const h = hello("a.example.com");
    expect((await exchange(proxyPort, [h])).equals(h)).toBe(true);
    hosts = [];
    expect((await exchange(proxyPort, [h], false)).equals(ALERT)).toBe(true);
  });

  test("answers in forbidden ranges are never dialled", async () => {
    const { proxyPort, seen } = await setup({
      resolve: async () => ["127.0.0.1", "10.0.2.2", "169.254.169.254", "0.0.0.0", "224.0.0.1"],
    });
    expect((await exchange(proxyPort, [hello("a.example.com")], false)).length).toBe(0);
    expect(seen.dialled).toEqual([]);
  });

  test("tries the next address when one does not connect", async () => {
    const dead = createServer();
    const deadPort = await listen(dead);
    dead.close();
    const tried: string[] = [];
    const upstreamPort = await listen(createServer({ allowHalfOpen: true }, (s) => void s.pipe(s)));
    const { proxyPort } = await setup({
      resolve: async () => ["198.51.100.1", "198.51.100.2"],
      dial: (address) => {
        tried.push(address);
        const port = address.endsWith(".1") ? deadPort : upstreamPort;
        return connect({ host: "127.0.0.1", port, allowHalfOpen: true });
      },
    });
    const h = hello("a.example.com");
    expect((await exchange(proxyPort, [h])).equals(h)).toBe(true);
    expect(tried).toEqual(["198.51.100.1", "198.51.100.2"]);
  });

  test("a second hello naming another host kills the tunnel before it reaches upstream", async () => {
    const received: Buffer[] = [];
    const { proxyPort } = await setup(
      {},
      (s) => void s.on("data", (d) => received.push(Buffer.from(d))),
    );
    const first = hello("a.example.com");
    await exchange(proxyPort, [first, hello("b.example.com")], false);
    expect(Buffer.concat(received).equals(first)).toBe(true);
  });

  test("a large response survives the client's half-close", async () => {
    const big = Buffer.alloc(3_000_000, 8);
    const { proxyPort } = await setup({}, (s) => {
      s.resume();
      s.on("end", () => s.end(big));
    });
    expect((await exchange(proxyPort, [hello("a.example.com")])).length).toBe(big.length);
  });

  test("source ports are reused across many short tunnels, unique while open", async () => {
    const { proxyPort, ports } = await setup();
    const h = hello("a.example.com");
    for (let i = 0; i < 12; i++)
      await Promise.all(Array.from({ length: 100 }, () => exchange(proxyPort, [h])));
    expect(ports).toHaveLength(1200);
    expect(new Set(ports).size).toBeLessThanOrEqual(1022);
  });

  test("connections over the cap are dropped", async () => {
    const { proxyPort } = await setup({ maxTunnels: 1 });
    const h = hello("a.example.com");
    void exchange(proxyPort, [h], false);
    await Bun.sleep(30);
    expect((await exchange(proxyPort, [h], false)).length).toBe(0);
  });
});

test("dialsFromSourcePort is true only when the port could be used", async () => {
  const free = createServer();
  const port = await listen(free);
  expect(await dialsFromSourcePort(port)).toBe(false); // taken
  await new Promise((r) => free.close(r));
  expect(await dialsFromSourcePort(port)).toBe(true);
});

test("isForbiddenAddress allows public and corporate ranges", () => {
  for (const ip of ["93.184.216.34", "10.0.3.2", "10.1.2.3", "192.168.1.4", "172.16.0.1"])
    expect(isForbiddenAddress(ip)).toBe(false);
});

test("readHostsFile rejects anything but a string list", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sni-hosts-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const f = join(dir, "h.json");
  await expect(readHostsFile(f)).rejects.toThrow();
  for (const bad of ["", "{}", "[1]", '["a.example.com"']) {
    writeFileSync(f, bad);
    await expect(readHostsFile(f)).rejects.toThrow();
  }
  writeFileSync(f, '["a.example.com"]');
  expect(await readHostsFile(f)).toEqual(["a.example.com"]);
});
