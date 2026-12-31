import { createHash, randomBytes } from "node:crypto";
import { PeerThrottle, type ThrottleKey } from "./attempt-budget";

export const PAIRING_TTL_MS = 5 * 60_000;
const MAX_CODES = 5;
/** How long, and how many, spent codes are remembered to tell an expired code from a used one. */
export const SPENT_TTL_MS = 60 * 60_000;
export const MAX_SPENT = 50;
/** All `/api/pair` attempts together per minute, per class — direct vs proxied (#3338, #3368). */
const GLOBAL_ATTEMPTS = 30;
const hash = (code: string) => createHash("sha256").update(code).digest("hex");

/** `invalid`: never minted here, or spent so long ago that it is forgotten. */
export type PairingOutcome = "ok" | "expired" | "used" | "invalid";
type Spent = { outcome: "expired" | "used"; at: number };

/** Ephemeral, hashed invitations. Consumption is synchronous: no await can reuse a code. */
export class PairingCodeService {
  private readonly codes = new Map<string, number>();
  /** Only codes minted here get in, so guesses cannot fill it. Oldest first. */
  private readonly spent = new Map<string, Spent>();
  private readonly attempts: PeerThrottle;
  constructor(private readonly now: () => number = Date.now) {
    this.attempts = new PeerThrottle(now, GLOBAL_ATTEMPTS, GLOBAL_ATTEMPTS);
  }

  mint(): { code: string; expiresAt: number } {
    this.purge();
    // Pushed out by newer codes: no longer valid, so it reads as expired.
    if (this.codes.size >= MAX_CODES) this.spend(this.codes.keys().next().value!, "expired");
    const code = `shpp_${randomBytes(32).toString("base64url")}`;
    const expiresAt = this.now() + PAIRING_TTL_MS;
    this.codes.set(hash(code), expiresAt);
    return { code, expiresAt };
  }

  consume(code: unknown): PairingOutcome {
    this.purge();
    if (typeof code !== "string" || !/^shpp_[A-Za-z0-9_-]{43}$/.test(code)) return "invalid";
    const key = hash(code);
    if (!this.codes.has(key)) return this.spent.get(key)?.outcome ?? "invalid";
    this.spend(key, "used");
    return "ok";
  }

  /** Bound both attempts and memory; saturated buckets fail closed until the window ends. */
  allowAttempt(key: ThrottleKey): boolean {
    return this.attempts.allowAttempt(key);
  }

  private purge(): void {
    const now = this.now();
    for (const [key, expiresAt] of this.codes)
      if (expiresAt <= now) this.spend(key, "expired", expiresAt);
    for (const [key, { at }] of this.spent) if (at + SPENT_TTL_MS <= now) this.spent.delete(key);
  }

  private spend(key: string, outcome: Spent["outcome"], at = this.now()): void {
    this.codes.delete(key);
    this.spent.set(key, { outcome, at });
    if (this.spent.size > MAX_SPENT) this.spent.delete(this.spent.keys().next().value!);
  }
}
