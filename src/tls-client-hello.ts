/**
 * Strict TLS ClientHello reader for the per-session 443 proxy (`scripts/egress-sni-proxy.ts`).
 * Pure and fail-closed: anything it can't read unambiguously is a reject, never a guess.
 */

import { HOSTNAME_RE, IPV4_RE } from "./egress-pattern";

const RECORD_HEADER = 5;
const RECORD_ALERT = 21;
const RECORD_HANDSHAKE = 22;
/** Plaintext record payload limit (RFC 8446 §5.1). */
const MAX_PLAINTEXT = 16_384;
/** Encrypted payload limit, with the TLS 1.2 expansion allowance (RFC 5246 §6.2.3). */
const MAX_CIPHERTEXT = MAX_PLAINTEXT + 2048;
const HANDSHAKE_CLIENT_HELLO = 1;
const HANDSHAKE_SERVER_HELLO = 2;
/** The ServerHello `random` that marks a HelloRetryRequest (RFC 8446 §4.1.3). */
const RETRY_RANDOM = Buffer.from(
  "cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c",
  "hex",
);
/** Record header, handshake header and legacy_version before that `random`. */
const SERVER_RANDOM_OFFSET = RECORD_HEADER + 4 + 2;
const EXT_SERVER_NAME = 0;
const EXT_ENCRYPTED_CLIENT_HELLO = 0xfe0d;

export type HelloReject =
  | "not-tls"
  | "record-too-large"
  | "not-client-hello"
  | "fragmented"
  | "malformed"
  | "no-sni"
  | "bad-sni"
  | "ech";

export type HelloParse =
  | { kind: "need" }
  | { kind: "reject"; reason: HelloReject }
  | { kind: "hello"; sni: string; consumed: number };

class Reject extends Error {
  constructor(readonly reason: HelloReject) {
    super(reason);
  }
}

/** Bounds-checked big-endian reader; running past the end is a malformed hello. */
class Reader {
  #off = 0;
  constructor(readonly buf: Buffer) {}
  get done(): boolean {
    return this.#off === this.buf.length;
  }
  bytes(n: number): Buffer {
    if (this.#off + n > this.buf.length) throw new Reject("malformed");
    this.#off += n;
    return this.buf.subarray(this.#off - n, this.#off);
  }
  uint(size: 1 | 2 | 3): number {
    return this.bytes(size).readUIntBE(0, size);
  }
  /** A vector prefixed with its `size`-byte length. */
  vector(size: 1 | 2): Buffer {
    return this.bytes(this.uint(size));
  }
}

/** The one host_name of a server_name extension, lowercased. */
function readServerName(ext: Buffer): string {
  const r = new Reader(ext);
  const list = new Reader(r.vector(2));
  if (!r.done) throw new Reject("malformed");
  if (list.uint(1) !== 0) throw new Reject("bad-sni");
  const name = list.vector(2).toString("latin1").toLowerCase();
  if (!list.done || !HOSTNAME_RE.test(name) || IPV4_RE.test(name)) throw new Reject("bad-sni");
  return name;
}

function readHello(record: Buffer): string {
  const r = new Reader(record);
  if (r.uint(1) !== HANDSHAKE_CLIENT_HELLO) throw new Reject("not-client-hello");
  const length = r.uint(3);
  // One record = one whole hello. A hello split over records could be read differently upstream.
  if (length > record.length - 4) throw new Reject("fragmented");
  if (length < record.length - 4) throw new Reject("malformed");
  r.bytes(2 + 32); // legacy_version, random
  r.vector(1); // session id
  r.vector(2); // cipher suites
  r.vector(1); // compression methods
  if (r.done) throw new Reject("no-sni");
  const exts = new Reader(r.vector(2));
  if (!r.done) throw new Reject("malformed");
  const seen = new Set<number>();
  let sni: string | null = null;
  while (!exts.done) {
    const type = exts.uint(2);
    const body = exts.vector(2);
    if (seen.has(type)) throw new Reject("malformed");
    seen.add(type);
    if (type === EXT_ENCRYPTED_CLIENT_HELLO) throw new Reject("ech");
    if (type === EXT_SERVER_NAME) sni = readServerName(body);
  }
  if (sni === null) throw new Reject("no-sni");
  return sni;
}

/** Read the ClientHello at the start of a client's byte stream; `need` until it is complete. */
export function parseClientHello(buf: Buffer): HelloParse {
  if (buf.length === 0) return { kind: "need" };
  if (buf[0] !== RECORD_HANDSHAKE || (buf.length > 1 && buf[1] !== 3))
    return { kind: "reject", reason: "not-tls" };
  if (buf.length < RECORD_HEADER) return { kind: "need" };
  const length = buf.readUInt16BE(3);
  if (length > MAX_PLAINTEXT) return { kind: "reject", reason: "record-too-large" };
  const consumed = RECORD_HEADER + length;
  if (buf.length < consumed) return { kind: "need" };
  try {
    return { kind: "hello", sni: readHello(buf.subarray(RECORD_HEADER, consumed)), consumed };
  } catch (err) {
    if (err instanceof Reject) return { kind: "reject", reason: err.reason };
    throw err;
  }
}

/** Whether a server's stream starts with a HelloRetryRequest; null = more bytes needed. */
function isRetryRequest(head: Buffer): boolean | null {
  if (head.length === 0 || head[0] === RECORD_ALERT) return null;
  if (head[0] !== RECORD_HANDSHAKE) return false;
  if (head.length > RECORD_HEADER && head[RECORD_HEADER] !== HANDSHAKE_SERVER_HELLO) return false;
  const end = SERVER_RANDOM_OFFSET + RETRY_RANDOM.length;
  if (head.length < end) return null;
  return head.subarray(SERVER_RANDOM_OFFSET, end).equals(RETRY_RANDOM);
}

/**
 * Watches a tunnel after the client's first ClientHello. A TLS 1.3 HelloRetryRequest makes the
 * client send a second plaintext ClientHello; it must name the same host. Until that is settled the
 * guard walks the client's record headers (change_cipher_spec, alert and encrypted records pass
 * through unbuffered) and takes any handshake record for a second hello. The server's first record
 * settles it unless it is a HelloRetryRequest: later handshake records may be encrypted (TLS 1.2),
 * so their content says nothing.
 */
export class HelloGuard {
  readonly #sni: string;
  #settled = false;
  /** Payload bytes of the current record still to pass through. */
  #pass = 0;
  #held: Buffer = Buffer.alloc(0);
  /** Start of the server's stream, until it tells a retry from anything else; null = decided. */
  #server: Buffer | null = Buffer.alloc(0);

  constructor(sni: string) {
    this.#sni = sni;
  }

  /** Look at server bytes; call before they are passed to the client, so it can't answer first. */
  observeServer(chunk: Buffer): void {
    if (this.#server === null) return;
    let head = Buffer.concat([this.#server, chunk]);
    // Older servers may send a warning alert before their hello.
    while (head[0] === RECORD_ALERT && head.length >= RECORD_HEADER) {
      const size = RECORD_HEADER + head.readUInt16BE(3);
      if (head.length < size) break;
      head = head.subarray(size);
    }
    const retry = isRetryRequest(head);
    this.#server = retry === null ? head : null;
    if (retry === false) this.#settled = true;
  }

  /** The bytes of `chunk` (plus any held back) that may go upstream now. Throws to kill the tunnel. */
  feed(chunk: Buffer): Buffer {
    if (this.#settled && this.#held.length === 0) return chunk;
    const buf = this.#held.length > 0 ? Buffer.concat([this.#held, chunk]) : chunk;
    let off = 0;
    for (let n = -1; n !== 0 && off < buf.length; off += n) n = this.#release(buf.subarray(off));
    this.#held = buf.subarray(off);
    return buf.subarray(0, off);
  }

  /** How many leading bytes of `buf` may pass; 0 = wait for more. */
  #release(buf: Buffer): number {
    if (this.#settled) return buf.length;
    if (this.#pass === 0) {
      if (buf.length < RECORD_HEADER) return 0;
      const size = RECORD_HEADER + buf.readUInt16BE(3);
      if (buf[0]! < 20 || buf[0]! > 23 || buf[1] !== 3 || size > RECORD_HEADER + MAX_CIPHERTEXT)
        throw new Error("bad TLS record");
      if (buf[0] === RECORD_HANDSHAKE) {
        if (buf.length < size) return 0;
        this.#checkSecondHello(buf);
        this.#settled = true;
        return buf.length;
      }
      this.#pass = size;
    }
    const n = Math.min(this.#pass, buf.length);
    this.#pass -= n;
    return n;
  }

  #checkSecondHello(buf: Buffer): void {
    const again = parseClientHello(buf);
    if (again.kind !== "hello" || again.sni !== this.#sni)
      throw new Error("second ClientHello does not match the first");
  }
}
