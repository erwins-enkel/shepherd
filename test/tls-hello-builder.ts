/** Hand-built TLS records for the hostname-check tests. */

export const SNI = 0;
export const ECH = 0xfe0d;

const u8 = (n: number) => Buffer.from([n]);
const u16 = (n: number) => Buffer.from([n >> 8, n & 0xff]);
const vec8 = (b: Buffer) => Buffer.concat([u8(b.length), b]);
const vec16 = (b: Buffer) => Buffer.concat([u16(b.length), b]);

export function record(type: number, payload: Buffer): Buffer {
  return Buffer.concat([u8(type), u8(3), u8(1), vec16(payload)]);
}

/** A server_name extension body listing `names`. */
export function sniBody(...names: string[]): Buffer {
  return vec16(Buffer.concat(names.map((n) => Buffer.concat([u8(0), vec16(Buffer.from(n))]))));
}

/** The handshake message (no record header) of a ClientHello with `exts` (null = no ext block). */
export function helloMessage(exts: Array<[number, Buffer]> | null): Buffer {
  const body = Buffer.concat([
    u16(0x0303),
    Buffer.alloc(32, 7),
    vec8(Buffer.alloc(32, 9)),
    vec16(u16(0x1301)),
    vec8(u8(0)),
    ...(exts
      ? [vec16(Buffer.concat(exts.map(([t, b]) => Buffer.concat([u16(t), vec16(b)]))))]
      : []),
  ]);
  return Buffer.concat([u8(1), u8(0), u16(body.length), body]);
}

export function hello(host: string, extra: Array<[number, Buffer]> = []): Buffer {
  return record(22, helloMessage([[SNI, sniBody(host)], ...extra]));
}
