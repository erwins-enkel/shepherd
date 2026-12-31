import { describe, expect, test } from "bun:test";
import {
  HelloGuard,
  type HelloParse,
  type HelloReject,
  parseClientHello,
} from "../src/tls-client-hello";
import captured from "./fixtures/tls-client-hellos.json";
import { ECH, hello, helloMessage, record, SNI, sniBody } from "./tls-hello-builder";

const reject = (reason: HelloReject): HelloParse => ({ kind: "reject", reason });

describe("parseClientHello", () => {
  test.each(["curl", "node", "bun"] as const)("reads a real %s hello", (client) => {
    const buf = Buffer.from(captured[client], "base64");
    expect(parseClientHello(buf)).toEqual({
      kind: "hello",
      sni: `${client}.hello.test`,
      consumed: buf.length,
    });
  });

  test("a real Chromium hello carries ECH and is rejected", () => {
    expect(parseClientHello(Buffer.from(captured.chromium, "base64"))).toEqual(reject("ech"));
  });

  test("every prefix of a hello needs more bytes, never decides early", () => {
    const buf = hello("a.example.com");
    for (let n = 0; n < buf.length; n++)
      expect(parseClientHello(buf.subarray(0, n))).toEqual({ kind: "need" });
    expect(parseClientHello(buf).kind).toBe("hello");
  });

  test("lowercases the name and leaves trailing bytes to the caller", () => {
    const buf = hello("A.Example.COM");
    expect(parseClientHello(Buffer.concat([buf, Buffer.from("rest")]))).toEqual({
      kind: "hello",
      sni: "a.example.com",
      consumed: buf.length,
    });
  });

  const message = helloMessage([[SNI, sniBody("a.example.com")]]);
  const cases: Array<[string, Buffer, HelloReject]> = [
    ["SSH banner", Buffer.from("SSH-2.0-x\r\n"), "not-tls"],
    ["plain HTTP", Buffer.from("GET / HTTP/1.1\r\n"), "not-tls"],
    ["SSLv2-style version", Buffer.from([22, 2, 0, 0, 4]), "not-tls"],
    ["oversized record", Buffer.from([22, 3, 1, 0x40, 0x01]), "record-too-large"],
    ["other handshake message", record(22, Buffer.from([2, 0, 0, 0])), "not-client-hello"],
    ["hello split over records", record(22, message.subarray(0, 60)), "fragmented"],
    ["bytes after the hello", record(22, Buffer.concat([message, Buffer.from([0])])), "malformed"],
    ["empty record", record(22, Buffer.alloc(0)), "malformed"],
    ["no extension block", record(22, helloMessage(null)), "no-sni"],
    ["no server_name", record(22, helloMessage([[10, Buffer.alloc(2)]])), "no-sni"],
    [
      "two server_name extensions",
      hello("a.example.com", [[SNI, sniBody("b.example.com")]]),
      "malformed",
    ],
    [
      "two names",
      record(22, helloMessage([[SNI, sniBody("a.example.com", "b.example.com")]])),
      "bad-sni",
    ],
    ["empty name list", record(22, helloMessage([[SNI, Buffer.from([0, 0])]])), "malformed"],
    ["empty server_name", record(22, helloMessage([[SNI, Buffer.alloc(0)]])), "malformed"],
    ["IPv4 literal", hello("10.1.2.3"), "bad-sni"],
    ["IPv6 literal", hello("::1"), "bad-sni"],
    ["trailing dot", hello("a.example.com."), "bad-sni"],
    ["NUL in name", hello("a.example.com\0.b.com"), "bad-sni"],
    ["wildcard name", hello("*.example.com"), "bad-sni"],
    ["ECH after a valid name", hello("a.example.com", [[ECH, Buffer.alloc(8)]]), "ech"],
  ];
  test.each(cases)("rejects: %s", (_label, buf, reason) => {
    expect(parseClientHello(buf)).toEqual(reject(reason));
  });

  test("a corrupted length anywhere never throws", () => {
    const buf = hello("a.example.com");
    for (let i = 5; i < buf.length; i++) {
      for (const v of [0, 0x7f, 0xff]) {
        const bad = Buffer.from(buf);
        bad[i] = v;
        expect(["need", "reject", "hello"]).toContain(parseClientHello(bad).kind);
      }
    }
  });
});

describe("HelloGuard", () => {
  const ccs = record(20, Buffer.from([1]));
  const data = record(23, Buffer.alloc(300, 5));

  /** Everything the guard forwards for `stream`, fed `step` bytes at a time. */
  function run(stream: Buffer, step: number): Buffer {
    const g = new HelloGuard("a.example.com");
    const out: Buffer[] = [];
    for (let i = 0; i < stream.length; i += step) out.push(g.feed(stream.subarray(i, i + step)));
    return Buffer.concat(out);
  }

  test.each([1, 7, 10_000])("forwards legitimate streams unchanged (%i-byte chunks)", (step) => {
    const tls13 = Buffer.concat([ccs, data, data]);
    const retry = Buffer.concat([ccs, hello("a.example.com"), data]);
    for (const s of [tls13, retry]) expect(run(s, step).equals(s)).toBe(true);
  });

  test("encrypted payload is not held back until its record completes", () => {
    const g = new HelloGuard("a.example.com");
    expect(g.feed(data.subarray(0, 100)).length).toBe(100);
  });

  const RETRY = Buffer.from(
    "cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c",
    "hex",
  );
  const serverHello = (random: Buffer) =>
    record(22, Buffer.concat([Buffer.from([2, 0, 0, 40, 3, 3]), random, Buffer.alloc(6)]));
  const alert = record(21, Buffer.from([1, 112]));

  test.each([1, 9, 10_000])(
    "once the server answered, encrypted handshake records pass whatever they hold (%i-byte chunks)",
    (step) => {
      // Resumed TLS 1.2: an encrypted Finished whose first byte looks like a ClientHello.
      const finished = record(22, Buffer.concat([Buffer.from([1, 0, 0, 28]), Buffer.alloc(28, 6)]));
      const keyExchange = record(22, Buffer.from([16, 0, 0, 0]));
      const answer = Buffer.concat([alert, serverHello(Buffer.alloc(32, 4))]);
      const g = new HelloGuard("a.example.com");
      for (let i = 0; i < answer.length; i += step) g.observeServer(answer.subarray(i, i + step));
      const stream = Buffer.concat([keyExchange, ccs, finished, data]);
      const out: Buffer[] = [];
      for (let i = 0; i < stream.length; i += step) out.push(g.feed(stream.subarray(i, i + step)));
      expect(Buffer.concat(out).equals(stream)).toBe(true);
    },
  );

  test.each([1, 9, 10_000])("a retry request keeps the check on (%i-byte chunks)", (step) => {
    const answer = Buffer.concat([alert, serverHello(RETRY)]);
    for (const host of ["a.example.com", "b.example.com"]) {
      const g = new HelloGuard("a.example.com");
      for (let i = 0; i < answer.length; i += step) g.observeServer(answer.subarray(i, i + step));
      const feed = () => g.feed(Buffer.concat([ccs, hello(host)]));
      if (host === "a.example.com") expect(feed().length).toBe(ccs.length + hello(host).length);
      else expect(feed).toThrow();
    }
  });

  const second: Array<[string, Buffer]> = [
    ["another host", hello("b.example.com")],
    ["ECH", hello("a.example.com", [[ECH, Buffer.alloc(8)]])],
    ["a fragment", record(22, helloMessage([[SNI, sniBody("b.example.com")]]).subarray(0, 40))],
    ["an empty handshake record", record(22, Buffer.alloc(0))],
    ["another handshake message", record(22, Buffer.from([16, 0, 0, 0]))],
    ["non-TLS bytes", Buffer.from("GET / HTTP/1.1\r\n")],
  ];
  test.each(second)("kills the tunnel on a second hello with %s", (_label, buf) => {
    for (const prefix of [Buffer.alloc(0), ccs, Buffer.concat([data, ccs])])
      expect(() => run(Buffer.concat([prefix, buf]), 9)).toThrow();
  });
});
