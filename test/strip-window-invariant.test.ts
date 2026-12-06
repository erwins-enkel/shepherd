import { test, expect } from "bun:test";
import { DEFAULT_STALL } from "../src/stall";
import { FUSE_MS } from "../ui/src/lib/fuse";

// The UI cannot import server code at runtime, so `FUSE_MS` is a literal mirror of
// the server's stall threshold. This guard fails loudly if the two ever diverge —
// otherwise the "empty fuse == stalled" invariant would break silently when the
// stall threshold is tuned.
test("UI activity fuse span matches the server stall threshold", () => {
  expect(FUSE_MS).toBe(DEFAULT_STALL.stallMs);
});
