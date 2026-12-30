import {
  entireSecretChecksum,
  EntireTokenSource,
  parseEntireSecret,
} from "../../src/forge/entire-auth";
import { EntireForge } from "../../src/forge/entire";

const ACCOUNT = "01HZZZZZZZZZZZZZZZZZZZZZZA";
const SECRET_BODY = `ent_svc_us_${ACCOUNT}_01HZZZZZZZZZZZZZZZZZZZZZZB_${"a".repeat(52)}`;
export const FAKE_ACCOUNT = ACCOUNT;
/** Well-formed, but names no real account. */
export const FAKE_SECRET = SECRET_BODY + entireSecretChecksum(SECRET_BODY);
/** The time in the fake secret's own ULID (`01HZZZZZZZ…`). */
export const FAKE_SECRET_CREATED_AT = parseEntireSecret(FAKE_SECRET)!.secretCreatedAt;
export const LOGIN = "https://us.auth.entire.io";
export const REGION = "https://test-region.api.entire.io";
export const REPO_ID = "01HZZZZZZZZZZZZZZZZZZZZZZR";
export const HEAD = "a".repeat(40);

export interface FakeChange {
  id: string;
  number: number;
  title: string;
  status: string;
  branch: string | null;
  original_branch: string;
  base: string;
  author: { login: string };
  ready_for_review: boolean;
  created_at: string;
  url: string;
  head_sha: string | null;
  mergeability: Record<string, unknown> | null;
  /** The trail the change belongs to; absent when Entire doesn't name it. */
  parent?: { id: string };
}

export interface FakeTrail {
  etag: string;
  status: string;
  title: string;
  intent: string;
  authorAccountId: string;
}

export interface FakeFinding {
  id: string;
  review_id: string;
  actor_id: string | null;
  body: string;
  status: string;
  stale: boolean;
}

export interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: any;
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };

const problem = (status: number, code: string): Reply => ({
  status,
  body: { status, code, detail: `fake ${code}` },
});

/** In-memory Entire: login host + region API. An unexpected request fails the test. */
export class FakeEntire {
  now = 1_000_000;
  calls: Call[] = [];
  changes: FakeChange[] = [];
  findings = new Map<number, FakeFinding[]>();
  branches = new Map<string, string>([["main", "b".repeat(40)]]);
  files: Array<Record<string, unknown>> = [{ filename: "src/a.ts", status: "modified" }];
  truncated = false;
  pageSize = 100;
  /** The Findings gate: a merge is refused while a high finding is open and not stale. */
  findingsGate = true;
  /** Off: the findings gate is evaluated, but holds no merge. */
  findingsBlocking = true;
  /** The findings gate starts unevaluated; the first merge attempt evaluates it. */
  idleGate = false;
  /** Draft state exists only while this gate is on; without it `ready_for_review` is always false. */
  approvalsGate = true;
  /** Review summaries posted without or alongside findings. */
  summaries: string[] = [];
  trails = new Map<string, FakeTrail>();
  exchanges = 0;
  /** `METHOD path-suffix` → a canned reply, checked first; consumed once unless `sticky`. */
  overrides: Array<{ match: (c: Call) => boolean; reply: Reply; sticky?: boolean }> = [];

  override(method: string, suffix: string, reply: Reply, sticky = false): void {
    this.overrides.push({
      match: (c) => c.method === method && c.url.pathname.endsWith(suffix),
      reply,
      sticky,
    });
  }

  addChange(over: Partial<FakeChange> = {}): FakeChange {
    const number = this.changes.length + 1;
    const branch = over.branch === undefined ? `feat-${number}` : over.branch;
    const change: FakeChange = {
      id: `change-${number}`,
      number,
      title: `Change ${number}`,
      status: "open",
      branch,
      original_branch: branch ?? `feat-${number}`,
      base: "main",
      author: { login: "bot" },
      ready_for_review: true,
      created_at: new Date(1_700_000_000_000 + number * 1000).toISOString(),
      url: `https://entire.com/et/acme/web/changes/${number}`,
      head_sha: HEAD,
      mergeability: {
        mergeable: true,
        behind_by: 0,
        conflict_status: "clean",
        gates: [],
        checks: { availability: "available", runs: [] },
      },
      ...over,
    };
    this.changes.push(change);
    this.findings.set(number, []);
    return change;
  }

  addTrail(over: Partial<FakeTrail> = {}): string {
    const id = `trail-${this.trails.size + 1}`;
    this.trails.set(id, {
      etag: `W/"${id}"`,
      status: "open",
      title: "",
      intent: "",
      authorAccountId: `svc_${ACCOUNT}`,
      ...over,
    });
    return id;
  }

  /** A push: whatever it changed, Entire marks the open findings stale. They stay open, but the
   *  findings gate stops counting them. */
  push(change: FakeChange, sha: string): void {
    change.head_sha = sha;
    for (const f of this.openFindings(change.number)) f.stale = true;
  }

  openFindings(number: number): FakeFinding[] {
    return (this.findings.get(number) ?? []).filter((f) => f.status === "open");
  }

  tokens(): EntireTokenSource {
    return new EntireTokenSource(FAKE_SECRET, this.fetch, () => this.now);
  }

  forge(): EntireForge {
    return new EntireForge("et/acme/web", {}, "test-region.entire.io", undefined, this.tokens());
  }

  /** Requests that reached the region API, as `METHOD /path-below-api-v1`. */
  regionCalls(): string[] {
    return this.calls
      .filter((c) => c.url.origin === REGION)
      .map((c) => `${c.method} ${c.url.pathname.replace("/api/v1", "")}`);
  }

  fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const raw = typeof init.body === "string" ? init.body : "";
    const isForm = url.pathname === "/oauth/token";
    const call: Call = {
      method: init.method ?? "GET",
      url,
      headers: new Headers(init.headers),
      body: isForm ? Object.fromEntries(new URLSearchParams(raw)) : raw ? JSON.parse(raw) : null,
    };
    this.calls.push(call);
    const at = this.overrides.findIndex((o) => o.match(call));
    let reply: Reply;
    if (at >= 0) {
      reply = this.overrides[at]!.reply;
      if (!this.overrides[at]!.sticky) this.overrides.splice(at, 1);
    } else {
      reply = url.origin === LOGIN ? this.login(call) : this.region(call);
    }
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: reply.headers,
    });
  }) as unknown as typeof fetch;

  private login(c: Call): Reply {
    if (c.url.pathname === "/oauth/token") {
      this.exchanges++;
      return { body: { access_token: `token-${this.exchanges}`, expires_in: 600 } };
    }
    if (c.url.pathname === "/api/v1/repos")
      return {
        body: {
          repos: [
            {
              full_name: "Acme/web",
              provider: "entire",
              permission: "write",
              placements: [
                {
                  id: "other",
                  apiBaseUrl: "https://elsewhere.api.entire.io",
                  clusterSlug: "elsewhere",
                },
                { id: REPO_ID, apiBaseUrl: REGION, clusterSlug: "test-region" },
              ],
              primaries: { processing: REPO_ID },
            },
          ],
        },
      };
    throw new Error(`unexpected login request ${c.method} ${c.url}`);
  }

  private region(c: Call): Reply {
    if (c.url.origin !== REGION) throw new Error(`unexpected host ${c.url.host}`);
    const path = c.url.pathname.replace("/api/v1", "");
    const repo = `/repos/${REPO_ID}`;
    if (path === `/git${repo}/branches`) return this.branchCall(c);
    if (path.startsWith("/et/acme/trails")) return this.trailCall(c, path);
    if (path === repo) return { body: { default_branch: "main", open_pr_count: 3 } };
    if (path === `${repo}/compare/files`)
      return { body: { files: this.files, truncated: this.truncated } };
    if (path === `${repo}/changes`) return this.changeList(c);
    const m = new RegExp(`^${repo}/changes/(\\d+)(/.*)?$`).exec(path);
    const change = m && this.changes.find((x) => x.number === Number(m[1]));
    if (change) return this.changeCall(c, change, m[2] ?? "");
    throw new Error(`unexpected region request ${c.method} ${path}`);
  }

  private page<T>(c: Call, key: string, all: T[]): Reply {
    const from = Number(c.url.searchParams.get("cursor") ?? 0);
    const to = from + this.pageSize;
    return {
      body: {
        [key]: all.slice(from, to),
        ...(to < all.length ? { next_cursor: String(to) } : {}),
      },
    };
  }

  private changeList(c: Call): Reply {
    const q = (c.url.searchParams.get("q") ?? "").toLowerCase();
    const hit = (x: FakeChange) =>
      [x.title, x.branch ?? "", x.original_branch].some((v) => v.toLowerCase().includes(q));
    const rows = this.changes
      .filter(hit)
      .map((x) => ({ ...x, head_sha: undefined, mergeability: undefined }));
    return this.page(c, "items", rows);
  }

  private branchCall(c: Call): Reply {
    if (c.method === "GET") {
      const re = new RegExp(c.url.searchParams.get("regex") ?? "");
      return {
        body: {
          branches: [...this.branches]
            .filter(([name]) => re.test(name))
            .map(([name, commitSHA]) => ({ name, commitSHA })),
        },
      };
    }
    if (this.branches.has(c.body.branch)) return problem(409, "branch_exists");
    this.branches.set(c.body.branch, c.body.commitSHA);
    return { status: 201, body: {} };
  }

  private trailCall(c: Call, path: string): Reply {
    if (path === "/et/acme/trails") {
      const id = this.addTrail({ title: c.body.title, intent: c.body.intent });
      return { status: 201, body: { id }, headers: { etag: this.trails.get(id)!.etag } };
    }
    const [, , , , id, rest] = path.split("/") as string[];
    const trail = this.trails.get(id!)!;
    if (!rest && c.method === "GET")
      return { body: { id, ...trail }, headers: { etag: trail.etag } };
    if (c.method === "PATCH") {
      const match = c.headers.get("if-match");
      if (match && match !== trail.etag) return problem(412, "etag_mismatch");
      Object.assign(trail, c.body, { etag: `${trail.etag}+` });
      return { body: { id, ...trail } };
    }
    if (rest !== "changes") throw new Error(`unexpected trail request ${path}`);
    if (c.headers.get("if-match") !== trail.etag) return problem(412, "etag_mismatch");
    if (!c.headers.get("idempotency-key")) return problem(400, "idempotency_key_required");
    const change = this.addChange({
      title: c.body.title,
      branch: c.body.branchName,
      base: c.body.base,
      ready_for_review: c.body.readyForReview,
      parent: { id: id! },
    });
    return { status: 201, body: { id: change.id, trailId: id, repositoryId: REPO_ID } };
  }

  private changeCall(c: Call, change: FakeChange, rest: string): Reply {
    if (rest === "") {
      if (c.method !== "PATCH") return { body: this.detail(change) };
      Object.assign(change, c.body);
      return { body: { trail: this.detail(change) } };
    }
    if (rest === "/merge") return this.mergeCall(c, change);
    // What the real API answers a service account.
    if (rest === "/discussions") return problem(500, "internal_error");
    if (rest === "/reviews") return { status: 201, body: { review_id: "review-1" } };
    const findings = this.findings.get(change.number)!;
    if (rest === "/reviews/comments") {
      const any = c.url.searchParams.get("stale") === "any";
      const status = c.url.searchParams.get("status");
      return this.page(
        c,
        "comments",
        findings.filter((f) => f.status === status && (any || !f.stale)),
      );
    }
    if (rest === "/reviews/review-1/comments") {
      if (c.body.summary) this.summaries.push(c.body.summary);
      if (c.body.comments.length === 0) return { body: { results: [] } };
      const finding: FakeFinding = {
        id: `finding-${findings.length + 1}`,
        review_id: "review-1",
        actor_id: `svc_${ACCOUNT}`,
        body: c.body.comments[0].body,
        status: "open",
        stale: false,
      };
      findings.push(finding);
      return {
        body: {
          results: [
            { client_id: c.body.comments[0].client_id, status: "created", comment: finding },
          ],
        },
      };
    }
    const finding = findings.find((f) => rest === `/reviews/${f.review_id}/comments/${f.id}`);
    if (!finding || c.method !== "PATCH") throw new Error(`unexpected change request ${rest}`);
    finding.status = c.body.status;
    return { body: finding };
  }

  /** Whether the findings gate fails. */
  private gated(change: FakeChange): boolean {
    return this.findingsGate && this.openFindings(change.number).some((f) => !f.stale);
  }

  private detail(change: FakeChange): FakeChange {
    const failed = this.gated(change);
    const status = failed ? "failed" : this.idleGate ? "pending" : "passed";
    const state = !failed && this.idleGate ? "not_run" : "evaluated";
    const findings = this.findingsGate
      ? { status, state }
      : { status: "skipped", state: "disabled" };
    const gates = [
      {
        gate_type: "approvals",
        blocking: true,
        status: this.approvalsGate ? "passed" : "skipped",
        state: this.approvalsGate ? "evaluated" : "disabled",
      },
      { gate_type: "findings", blocking: this.findingsBlocking, ...findings },
    ];
    const ok = !this.findingsBlocking || status === "passed";
    return {
      ...change,
      ready_for_review: this.approvalsGate && change.ready_for_review,
      mergeability: {
        ...change.mergeability,
        gates,
        ...(ok ? {} : { mergeable: false }),
      },
    };
  }

  private mergeCall(c: Call, change: FakeChange): Reply {
    if (c.body.expectedHeadSha && c.body.expectedHeadSha !== change.head_sha)
      return problem(409, "merge_head_mismatch");
    if (this.findingsBlocking && this.gated(change)) return problem(422, "merge_gates_failed");
    if (this.idleGate) {
      this.idleGate = false;
      return problem(422, "merge_gates_pending");
    }
    change.status = "merged";
    if (c.body.deleteBranch) change.branch = null;
    return { body: { ok: true, mergeCommitSha: "c".repeat(40), branchDeleted: true } };
  }
}
