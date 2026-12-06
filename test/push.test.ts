import { test, expect, afterEach } from "bun:test";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import {
  PushService,
  attachPush,
  attachReviewPush,
  attachGitPush,
  attachMergePush,
  attachAutoMergeHoldPush,
  attachUsagePush,
  attachCreditsPush,
  blockSummary,
  buildPayload,
  notifySessionDone,
  USAGE_WARN_PCT,
  STEERING_HEADLINE_PUSH_CHARS,
  awaitingOperatorCount,
  type NotifyInput,
  type SendFn,
} from "../src/push";
import type { BlockReason } from "../src/blocked";
import { config } from "../src/config";

const sub = (endpoint: string) => ({ endpoint, keys: { p256dh: "p", auth: "a" } });
const keys = () => ({ publicKey: "PUB", privateKey: "PRIV" });

function svc(send: SendFn) {
  const store = new SessionStore(":memory:");
  const push = new PushService(store, send, keys);
  return { store, push };
}

/** A service with an injected clock + one "e1" subscription, for debounce tests. */
function svcAt(send: SendFn, now: () => number) {
  const store = new SessionStore(":memory:");
  const push = new PushService(store, send, keys, now);
  store.putPushSub(sub("e1"), "");
  return { store, push };
}

test("generates and persists VAPID keys when settings empty", () => {
  const store = new SessionStore(":memory:");
  new PushService(store, async () => ({}), keys);
  expect(store.getSetting("vapidPublic")).toBe("PUB");
  expect(store.getSetting("vapidPrivate")).toBe("PRIV");
});

test("reuses persisted VAPID keys (does not regenerate)", () => {
  const store = new SessionStore(":memory:");
  store.setSetting("vapidPublic", "EXIST");
  store.setSetting("vapidPrivate", "EXIST2");
  const push = new PushService(
    store,
    async () => ({}),
    () => {
      throw new Error("should not generate");
    },
  );
  expect(push.publicKey()).toBe("EXIST");
});

test("notify sends to all subscriptions", async () => {
  const sent: string[] = [];
  const send: SendFn = async (s, payload) => {
    sent.push(s.endpoint + ":" + payload);
    return {};
  };
  const { store, push } = svc(send);
  store.putPushSub(sub("e1"), "");
  store.putPushSub(sub("e2"), "");
  await push.notify({ kind: "done", sessionId: "s1", tag: "s1", name: "T" });
  expect(sent.length).toBe(2);
  expect(sent[0]).toContain('"title":"T — waiting"');
});

test("notify skips a subscription that muted the kind's category", async () => {
  const sent: string[] = [];
  const send: SendFn = async (s) => {
    sent.push(s.endpoint);
    return {};
  };
  const { store, push } = svc(send);
  store.putPushSub(sub("agent-on"), "");
  store.putPushSub(sub("agent-off"), "");
  store.setPushPrefs("agent-off", { agent: false, reviews: true, ci: true });
  // "done" is an agent-category kind → only the device that kept agent on hears it
  await push.notify({ kind: "done", sessionId: "s1", tag: "s1", name: "T" });
  expect(sent).toEqual(["agent-on"]);
});

test("notify routes each kind to its category", async () => {
  const sent: string[] = [];
  const send: SendFn = async (s) => {
    sent.push(s.endpoint);
    return {};
  };
  const { store, push } = svc(send);
  store.putPushSub(sub("only-ci"), "");
  store.setPushPrefs("only-ci", { agent: false, reviews: false, ci: true });
  await push.notify({ kind: "done", sessionId: "s1", tag: "s1", name: "T" }); // agent → skip
  await push.notify({ kind: "review", sessionId: "s2", tag: "s2", name: "T" }); // reviews → skip
  await push.notify({ kind: "ci", sessionId: "s3", tag: "s3", name: "T", ciState: "success" }); // ci → send
  expect(sent).toEqual(["only-ci"]);
});

test("notify leaves the cooldown clock untouched when every sub filtered it out", async () => {
  let count = 0;
  let t = 0;
  const send: SendFn = async () => {
    count++;
    return {};
  };
  const store = new SessionStore(":memory:");
  const push = new PushService(store, send, keys, () => t);
  store.putPushSub(sub("e1"), "");
  store.setPushPrefs("e1", { agent: false, reviews: true, ci: true });
  const n: NotifyInput = { kind: "done", sessionId: "s1", tag: "s1", name: "T" };
  await push.notify(n); // filtered out → nothing sent
  expect(count).toBe(0);
  // category re-enabled; the earlier suppressed attempt must not have armed cooldown
  store.setPushPrefs("e1", { agent: true, reviews: true, ci: true });
  t = 1;
  await push.notify(n);
  expect(count).toBe(1);
});

test("notify suppresses every send while a client reports it is active", async () => {
  let count = 0;
  const send: SendFn = async () => {
    count++;
    return {};
  };
  const store = new SessionStore(":memory:");
  // 5th arg: presence gate — the app is in active use, so the live UI already
  // shows this; an OS banner would be noise (and a SW can't drop it on Android).
  const push = new PushService(store, send, keys, undefined, () => true);
  store.putPushSub(sub("e1"), "");
  await push.notify({ kind: "done", sessionId: "s1", tag: "s1", name: "T" });
  await push.notify({ kind: "blocked", sessionId: "s2", tag: "s2", name: "T" });
  expect(count).toBe(0);
});

test("notify sends normally once no client is active", async () => {
  let active = true;
  let count = 0;
  const send: SendFn = async () => {
    count++;
    return {};
  };
  const store = new SessionStore(":memory:");
  const push = new PushService(store, send, keys, undefined, () => active);
  store.putPushSub(sub("e1"), "");
  await push.notify({ kind: "done", sessionId: "s1", tag: "s1", name: "T" });
  expect(count).toBe(0); // suppressed while active
  active = false;
  await push.notify({ kind: "done", sessionId: "s1", tag: "s1", name: "T" });
  expect(count).toBe(1); // flows once active clears
});

test("notify prunes a subscription that returns 410", async () => {
  const send: SendFn = async (s) => {
    if (s.endpoint === "dead") throw Object.assign(new Error("gone"), { statusCode: 410 });
    return {};
  };
  const { store, push } = svc(send);
  store.putPushSub(sub("dead"), "");
  store.putPushSub(sub("live"), "");
  await push.notify({ kind: "blocked", sessionId: "s", tag: "s", name: "T" });
  expect(store.listPushSubs().map((r) => r.endpoint)).toEqual(["live"]);
});

test("attachPush pushes on session:status=done", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachPush(events, store, push);
  events.emit("session:status", { id: "abc", status: "done" });
  await Promise.resolve();
  expect(calls.length).toBe(1);
  expect(calls[0]).toMatchObject({ kind: "done", sessionId: "abc", tag: "abc" });
});

test("attachPush stays quiet for a session waiting on the heavy-check slot", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachPush(events, store, push, (id) => id === "waiting");
  events.emit("session:status", { id: "waiting", status: "done" });
  events.emit("session:status", { id: "other", status: "done" });
  await Promise.resolve();
  expect(calls.map((c) => c.sessionId)).toEqual(["other"]);
});

test("notifySessionDone builds the same payload attachPush sends on the real edge", async () => {
  // The turn-end backstop recovers a finish push herdr's lost `done` edge never triggered (#2267).
  // It must reproduce the fast path's payload exactly — a different kind/tag/cooldown key would
  // land as a SECOND notification instead of the one the operator missed.
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachPush(events, store, push);
  events.emit("session:status", { id: "abc", status: "done" });
  await Promise.resolve();
  await notifySessionDone(push, store, "abc");
  expect(calls.length).toBe(2);
  expect(calls[1]).toEqual(calls[0]);
});

test("notifySessionDone falls back to the id when the session is unknown", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  await notifySessionDone(push, store, "gone");
  expect(calls[0]).toMatchObject({ kind: "done", sessionId: "gone", tag: "gone", name: "gone" });
});

test("attachPush ignores non-done statuses", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachPush(events, store, push);
  events.emit("session:status", { id: "abc", status: "running" });
  await Promise.resolve();
  expect(calls.length).toBe(0);
});

test("attachPush pushes on session:block with a reason, ignores null", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachPush(events, store, push);
  const reason: BlockReason = { shape: "yes-no", options: [], tail: [] };
  events.emit("session:block", { id: "z", block: reason });
  events.emit("session:block", { id: "z", block: null });
  await Promise.resolve();
  expect(calls.length).toBe(1);
  expect(calls[0]).toMatchObject({ kind: "blocked", sessionId: "z" });
});

test("attachPush never pushes for the Operator Assistant's done or block; a task's still push", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachPush(events, store, push);
  const assistant = store.create({
    name: "operator-assistant",
    prompt: "",
    repoPath: "/assistant",
    baseBranch: "",
    branch: null,
    worktreePath: "/assistant",
    isolated: false,
    herdrSession: "default",
    herdrAgentId: "term_oa",
    operatorAssistant: true,
  });
  const reason: BlockReason = { shape: "yes-no", options: [], tail: [] };
  events.emit("session:status", { id: assistant.id, status: "done" });
  events.emit("session:block", { id: assistant.id, block: reason });
  events.emit("session:status", { id: "task", status: "done" });
  events.emit("session:block", { id: "task", block: reason });
  await Promise.resolve();
  expect(calls.map((c) => [c.kind, c.sessionId])).toEqual([
    ["done", "task"],
    ["blocked", "task"],
  ]);
});

test("notify drops every per-session push for a shelved session; badge count skips it", async () => {
  let count = 0;
  const { store, push } = svc(async () => {
    count++;
    return {};
  });
  store.putPushSub(sub("e1"), "");
  const s = store.create({
    name: "shelved",
    prompt: "",
    repoPath: "/r",
    baseBranch: "main",
    branch: null,
    worktreePath: "/r",
    isolated: false,
    herdrSession: "default",
    herdrAgentId: "term_s",
  });
  store.setShelved(s.id, true);
  store.update(s.id, { status: "blocked" });
  expect(await push.notify({ kind: "done", sessionId: s.id, tag: s.id, name: "T" })).toBe(false);
  expect(count).toBe(0);
  expect(awaitingOperatorCount(store.list({ activeOnly: true }))).toBe(0);
  store.setShelved(s.id, false);
  expect(awaitingOperatorCount(store.list({ activeOnly: true }))).toBe(1);
  expect(await push.notify({ kind: "done", sessionId: s.id, tag: s.id, name: "T" })).toBe(true);
});

test("notify debounces repeats within the cooldown window, fires again after it", async () => {
  let count = 0;
  let t = 0;
  const send: SendFn = async () => {
    count++;
    return {};
  };
  const { push } = svcAt(send, () => t);

  const n: NotifyInput = { kind: "done", sessionId: "s1", tag: "s1", name: "T" };
  await push.notify(n); // sends
  t = 1; // 1ms later — well within the 120s default window
  await push.notify(n); // suppressed
  t = 60_000; // still inside the window
  await push.notify(n); // suppressed
  expect(count).toBe(1);

  t = 200_000; // past the 120s default window
  await push.notify(n); // sends again
  expect(count).toBe(2);
});

test("notify does not collapse different kinds for the same session", async () => {
  const sent: string[] = [];
  const send: SendFn = async (_s, payload) => {
    sent.push(payload);
    return {};
  };
  const { push } = svcAt(send, () => 0); // frozen clock

  await push.notify({ kind: "done", sessionId: "s1", tag: "s1", name: "T" });
  await push.notify({
    kind: "blocked",
    sessionId: "s1",
    tag: "s1",
    name: "T",
    reason: { shape: "yes-no", options: [], tail: [] },
  });
  // both fire even at the same instant: done and blocked use distinct keys
  expect(sent.length).toBe(2);
  expect(sent[0]).toContain('"kind":"done"');
  expect(sent[1]).toContain('"kind":"blocked"');
});

test("blockSummary maps shapes to human text", () => {
  expect(blockSummary({ shape: "menu", options: [], tail: [] })).toMatch(/menu/i);
  expect(blockSummary({ shape: "yes-no", options: [], tail: [] })).toMatch(/yes/i);
  expect(blockSummary({ shape: "awaiting-input", options: [], tail: [] })).toMatch(/input/i);
  // a stall reads as quiet/stuck, not a generic input prompt (EN + DE)
  expect(blockSummary({ shape: "stall", options: [], tail: [] })).toMatch(/quiet|stuck/i);
  expect(blockSummary({ shape: "stall", options: [], tail: [] }, "de")).toMatch(/ruhig|hängen/i);
});

test("blockSummary returns locale-specific quota strings for each quotaKind", () => {
  expect(blockSummary({ shape: "quota", quotaKind: "rework", options: [], tail: [] }, "en")).toBe(
    "Auto-fix hit its limit — open findings still need you.",
  );
  expect(blockSummary({ shape: "quota", quotaKind: "review", options: [], tail: [] }, "en")).toBe(
    "Critic keeps finding issues — auto-review paused.",
  );
  expect(blockSummary({ shape: "quota", quotaKind: "error", options: [], tail: [] }, "en")).toBe(
    "Critic can't review this PR — needs you.",
  );
  expect(blockSummary({ shape: "quota", quotaKind: "plan", options: [], tail: [] }, "en")).toBe(
    "Plan review stuck — keeps requesting changes.",
  );
  // German translations
  expect(blockSummary({ shape: "quota", quotaKind: "plan", options: [], tail: [] }, "de")).toBe(
    "Plan-Review hängt — fordert weiter Änderungen.",
  );
});

test("blockSummary falls back to other for unknown quotaKind", () => {
  expect(blockSummary({ shape: "quota", quotaKind: undefined, options: [], tail: [] }, "en")).toBe(
    "Waiting on your input.",
  );
});

test("buildPayload localizes title + body by subscriber locale", () => {
  const done: NotifyInput = { kind: "done", sessionId: "s", tag: "s", name: "Bob" };
  expect(buildPayload(done, "en")).toMatchObject({
    title: "Bob — waiting",
    body: "Agent finished its turn.",
  });
  expect(buildPayload(done, "de")).toMatchObject({
    title: "Bob — wartet",
    body: "Agent hat seinen Zug beendet.",
  });
  // blocked body falls through to the localized block summary; unknown locale → en
  const blocked: NotifyInput = {
    kind: "blocked",
    sessionId: "s",
    tag: "s",
    name: "B",
    reason: { shape: "menu", options: [], tail: [] },
  };
  expect(buildPayload(blocked, "de").body).toBe("Wartet auf eine Menüauswahl.");
  expect(buildPayload(blocked, "fr").body).toBe("Waiting on a menu choice.");
});

test("buildPayload review kind localizes to German", () => {
  const review: NotifyInput = { kind: "review", sessionId: "s", tag: "t", name: "TASK-01" };
  expect(buildPayload(review, "de")).toMatchObject({
    title: "TASK-01 — Review",
    body: "Kritiker fordert Änderungen am PR an.",
  });
  expect(buildPayload(review, "en")).toMatchObject({
    title: "TASK-01 — review",
    body: "Critic requested changes on the PR.",
  });
});

test("buildPayload review kind varies copy by decision", () => {
  const commented: NotifyInput = {
    kind: "review",
    sessionId: "s",
    tag: "t",
    name: "TASK-02",
    decision: "commented",
  };
  expect(buildPayload(commented, "en").body).toBe("Critic left a comment on the PR.");
  expect(buildPayload(commented, "de").body).toBe("Kritiker hat den PR kommentiert.");
  // no decision → defaults to the changes-requested copy (back-compat)
  const noDecision: NotifyInput = { kind: "review", sessionId: "s", tag: "t", name: "TASK-02" };
  expect(buildPayload(noDecision, "en").body).toBe("Critic requested changes on the PR.");
});

test("attachReviewPush notifies on changes_requested and commented, ignores error/null", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachReviewPush(events, store, push);

  events.emit("session:review", { id: "r1", review: { decision: "changes_requested" } });
  events.emit("session:review", { id: "r2", review: { decision: "commented" } });
  // should NOT fire
  events.emit("session:review", { id: "r3", review: { decision: "error" } });
  events.emit("session:review", { id: "r4", review: null });

  await Promise.resolve();
  expect(calls.length).toBe(2);
  expect(calls[0]).toMatchObject({
    kind: "review",
    sessionId: "r1",
    decision: "changes_requested",
  });
  expect(calls[1]).toMatchObject({ kind: "review", sessionId: "r2", decision: "commented" });
});

test("attachReviewPush skips a dismissed verdict (operator took over → no re-notify)", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachReviewPush(events, store, push);

  // clearStallState re-emits session:review carrying the unchanged changes_requested decision.
  events.emit("session:review", {
    id: "r1",
    review: { decision: "changes_requested", dismissed: true },
  });
  await Promise.resolve();
  expect(calls.length).toBe(0);
});

function gitState(over: Partial<any> = {}) {
  return {
    kind: "github",
    state: "open",
    number: 1,
    checks: "pending",
    deployConfigured: false,
    ...over,
  };
}

test("attachGitPush notifies on each CI transition, not on 'none'", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachGitPush(events, store, push);

  events.emit("session:git", { id: "g1", git: gitState({ checks: "none" }) }); // first sighting → primed, no fire
  events.emit("session:git", { id: "g1", git: gitState({ checks: "pending" }) });
  events.emit("session:git", { id: "g1", git: gitState({ checks: "success" }) });
  events.emit("session:git", { id: "g1", git: gitState({ checks: "success" }) }); // unchanged → no fire
  events.emit("session:git", { id: "g1", git: gitState({ checks: "none" }) }); // none → no fire
  await Promise.resolve();

  const ci = calls.filter((c) => c.kind === "ci");
  expect(ci.map((c) => c.ciState)).toEqual(["pending", "success"]);
  expect(ci[0].cooldownKey).toBe("ci:g1:pending");
  expect(ci[1].cooldownKey).toBe("ci:g1:success");
});

test("attachGitPush notifies on a newer human review only", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachGitPush(events, store, push);

  const r1 = { state: "commented", author: "a", submittedAt: 100 };
  const r2 = { state: "changes_requested", author: "b", submittedAt: 200 };
  // First sighting carries no review → primed without seeding a review ts, so a
  // review landing afterward still notifies (priming only suppresses what was
  // already present at startup, not genuinely-new reviews).
  events.emit("session:git", { id: "g2", git: gitState({ checks: "none" }) });
  events.emit("session:git", { id: "g2", git: gitState({ checks: "none", latestReview: r1 }) });
  events.emit("session:git", { id: "g2", git: gitState({ checks: "none", latestReview: r1 }) }); // same → no fire
  events.emit("session:git", { id: "g2", git: gitState({ checks: "none", latestReview: r2 }) });
  await Promise.resolve();

  const hr = calls.filter((c) => c.kind === "review-human");
  expect(hr.map((c) => c.reviewState)).toEqual(["commented", "changes_requested"]);
  expect(hr.map((c) => c.cooldownKey)).toEqual(["review-human:g2:100", "review-human:g2:200"]);
});

test("attachGitPush primes first sighting without notifying (no restart storm)", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachGitPush(events, store, push);

  // Simulate a restart: the very first poll re-emits each open PR's *current*
  // settled state. Nothing should fire — these aren't fresh transitions.
  const review = { state: "changes_requested", author: "a", submittedAt: 100 };
  events.emit("session:git", {
    id: "g4",
    git: gitState({ checks: "success", latestReview: review }),
  });
  events.emit("session:git", {
    id: "g4",
    git: gitState({ checks: "success", latestReview: review }),
  });
  await Promise.resolve();
  expect(calls.length).toBe(0);

  // A genuine transition after priming still notifies.
  events.emit("session:git", {
    id: "g4",
    git: gitState({ checks: "failure", latestReview: review }),
  });
  await Promise.resolve();
  expect(calls.filter((c) => c.kind === "ci").map((c) => c.ciState)).toEqual(["failure"]);
});

test("attachGitPush forgets a session's dedup state on archive (re-primes, no stale fire)", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachGitPush(events, store, push);

  events.emit("session:git", { id: "g3", git: gitState({ checks: "success" }) }); // prime, no fire
  events.emit("session:git", { id: "g3", git: gitState({ checks: "failure" }) }); // transition → fire
  events.emit("session:archived", { id: "g3" }); // prune primed + dedup maps
  // id reused by a fresh session: its first sighting must re-prime, NOT be read
  // as a failure→success transition (which would fire a spurious "success").
  events.emit("session:git", { id: "g3", git: gitState({ checks: "success" }) }); // re-prime, no fire
  events.emit("session:git", { id: "g3", git: gitState({ checks: "pending" }) }); // transition → fire
  await Promise.resolve();

  expect(calls.filter((c) => c.kind === "ci").map((c) => c.ciState)).toEqual([
    "failure",
    "pending",
  ]);
});

test("buildPayload localizes ci + review-human kinds", () => {
  const ci: NotifyInput = { kind: "ci", sessionId: "s", tag: "t", name: "N", ciState: "failure" };
  expect(buildPayload(ci, "en").body).toBe("CI failed.");
  expect(buildPayload(ci, "de").body).toBe("CI fehlgeschlagen.");
  const hr: NotifyInput = {
    kind: "review-human",
    sessionId: "s",
    tag: "t",
    name: "N",
    reviewState: "approved",
  };
  expect(buildPayload(hr, "en").body).toBe("A reviewer approved your PR.");
  expect(buildPayload(hr, "de").body).toBe("Ein Reviewer hat deinen PR genehmigt.");
});

test("buildPayload merge_attention localizes merge_error EN+DE", () => {
  const mergeErr: NotifyInput = {
    kind: "merge_attention",
    sessionId: "s",
    tag: "t",
    name: "TASK-07",
    mergeState: "merge_error",
    desig: "TASK-07",
  };
  expect(buildPayload(mergeErr, "en")).toMatchObject({
    title: "Merge failed",
    body: "TASK-07: the merge train needs your help",
  });
  expect(buildPayload(mergeErr, "de")).toMatchObject({
    title: "Merge fehlgeschlagen",
    body: "TASK-07: der Merge-Train braucht deine Hilfe",
  });
});

test("buildPayload merge_attention localizes rebase_cap EN+DE", () => {
  const rebaseCap: NotifyInput = {
    kind: "merge_attention",
    sessionId: "s",
    tag: "t",
    name: "TASK-08",
    mergeState: "rebase_cap",
    desig: "TASK-08",
  };
  expect(buildPayload(rebaseCap, "en")).toMatchObject({
    title: "Rebase limit reached",
    body: "TASK-08: too many rebase attempts — over to you",
  });
  expect(buildPayload(rebaseCap, "de")).toMatchObject({
    title: "Rebase-Limit erreicht",
    body: "TASK-08: zu viele Rebase-Versuche — du bist dran",
  });
});

test("merge_attention routes to ci category", async () => {
  const sent: string[] = [];
  const send: SendFn = async (s) => {
    sent.push(s.endpoint);
    return {};
  };
  const { store, push } = svc(send);
  store.putPushSub(sub("only-ci"), "");
  store.setPushPrefs("only-ci", { agent: false, reviews: false, ci: true });
  await push.notify({
    kind: "merge_attention",
    sessionId: "s1",
    tag: "t1",
    name: "TASK-07",
    mergeState: "merge_error",
    desig: "TASK-07",
  });
  expect(sent).toEqual(["only-ci"]);
});

test("buildPayload landing_conflict localizes EN+DE with the epic + PR numbers", () => {
  const n: NotifyInput = {
    kind: "landing_conflict",
    sessionId: "",
    tag: "landing-conflict:/repo#327",
    name: "epic",
    epicNumber: 327,
    landingPr: 602,
  };
  expect(buildPayload(n, "en")).toMatchObject({
    title: "Landing needs rework",
    body: "Epic #327's landing PR #602 has a conflict with the default branch — over to you.",
  });
  expect(buildPayload(n, "de")).toMatchObject({
    title: "Landing braucht Überarbeitung",
    body: "Der Landing-PR #602 von Epic #327 hat einen Konflikt mit dem Standard-Branch — du bist dran.",
  });
});

test("buildPayload landing_conflict omits the PR number when absent", () => {
  const n: NotifyInput = {
    kind: "landing_conflict",
    sessionId: "",
    tag: "landing-conflict:/repo#327",
    name: "epic",
    epicNumber: 327,
  };
  expect(buildPayload(n, "en").body).toBe(
    "Epic #327's landing PR has a conflict with the default branch — over to you.",
  );
  expect(buildPayload(n, "de").body).toBe(
    "Der Landing-PR von Epic #327 hat einen Konflikt mit dem Standard-Branch — du bist dran.",
  );
});

test("buildPayload landing_conflict stale re-escalation (#1841) names the age EN+DE", () => {
  const n: NotifyInput = {
    kind: "landing_conflict",
    sessionId: "",
    tag: "landing-conflict:/repo#327",
    name: "epic",
    epicNumber: 327,
    landingPr: 602,
    staleHours: 7,
  };
  expect(buildPayload(n, "en")).toMatchObject({
    title: "Landing needs rework",
    body: "Epic #327's landing PR #602 is still conflicted after ~7h — over to you.",
  });
  expect(buildPayload(n, "de").body).toBe(
    "Der Landing-PR #602 von Epic #327 hat seit ~7h einen ungelösten Konflikt — du bist dran.",
  );
  expect(buildPayload({ ...n, landingPr: undefined }, "en").body).toBe(
    "Epic #327's landing PR is still conflicted after ~7h — over to you.",
  );
});

test("landing_conflict routes to ci category", async () => {
  const sent: string[] = [];
  const send: SendFn = async (s) => {
    sent.push(s.endpoint);
    return {};
  };
  const { store, push } = svc(send);
  store.putPushSub(sub("only-ci"), "");
  store.setPushPrefs("only-ci", { agent: false, reviews: false, ci: true });
  store.putPushSub(sub("no-ci"), "");
  store.setPushPrefs("no-ci", { agent: true, reviews: true, ci: false });
  await push.notify({
    kind: "landing_conflict",
    sessionId: "",
    tag: "landing-conflict:/repo#327",
    name: "epic",
    epicNumber: 327,
    landingPr: 602,
  });
  expect(sent).toEqual(["only-ci"]);
});

test("buildPayload usage_limit localizes EN+DE and includes the reset time", () => {
  const n: NotifyInput = {
    kind: "usage_limit",
    sessionId: "",
    tag: "usage-5h",
    name: "5h",
    pct: 85,
    resetAt: Date.UTC(2026, 5, 9, 19, 30),
  };
  const en = buildPayload(n, "en");
  expect(en.title).toBe("5-hour limit at 85%");
  expect(en.body).toMatch(/^Approaching the usage cap — resets at .+\.$/);
  const de = buildPayload(n, "de");
  expect(de.title).toBe("5-Stunden-Limit bei 85 %");
  expect(de.body).toMatch(/^Limit fast erreicht — Reset um .+\.$/);
  // no resetAt → body without the time suffix
  const bare = buildPayload({ ...n, resetAt: undefined }, "en");
  expect(bare.body).toBe("Approaching the usage cap.");
});

test("buildPayload weekly usage_limit names the reset weekday, EN+DE", () => {
  const n: NotifyInput = {
    kind: "usage_limit",
    sessionId: "",
    tag: "usage-wk",
    name: "week",
    window: "week",
    pct: 82,
    resetAt: Date.UTC(2026, 5, 9, 19, 30),
  };
  const en = buildPayload(n, "en");
  expect(en.title).toBe("Weekly limit at 82%");
  // a reset days away must carry its day, never a bare time that reads as "today"
  expect(en.body).toMatch(
    /^Approaching the weekly cap — resets (Mon|Tue|Wed|Thu|Fri|Sat|Sun) .+\.$/,
  );
  const de = buildPayload(n, "de");
  expect(de.title).toBe("Wochenlimit bei 82 %");
  expect(de.body).toMatch(/^Wochenlimit fast erreicht — Reset (Mo|Di|Mi|Do|Fr|Sa|So)\..+\.$/);
  expect(buildPayload({ ...n, resetAt: undefined }, "en").body).toBe("Approaching the weekly cap.");
  expect(buildPayload({ ...n, resetAt: undefined }, "de").body).toBe("Wochenlimit fast erreicht.");
});

test("usage_limit routes to agent category", async () => {
  const sent: string[] = [];
  const send: SendFn = async (s) => {
    sent.push(s.endpoint);
    return {};
  };
  const { store, push } = svc(send);
  store.putPushSub(sub("agent-on"), "");
  store.putPushSub(sub("agent-off"), "");
  store.setPushPrefs("agent-off", { agent: false, reviews: true, ci: true });
  await push.notify({ kind: "usage_limit", sessionId: "", tag: "usage-5h", name: "5h", pct: 90 });
  expect(sent).toEqual(["agent-on"]);
});

const limitsEvent = (pct: number, resetAt: number) => ({
  session5h: { pct, resetAt },
  week: null,
  stale: false,
  calibratedAt: 1,
});

/** Flush the notify→then→setSetting chain (plain microtasks aren't enough). */
const tick = () => new Promise((r) => setTimeout(r, 0));

test("attachUsagePush fires once per window at the threshold, re-arms after reset", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => {
    calls.push(p);
    return true; // delivered
  };
  const events = new EventHub();
  let t = 1_000;
  attachUsagePush(events, store, push, () => t);

  const resetAt = 10_000;
  events.emit("usage:limits", limitsEvent(USAGE_WARN_PCT - 1, resetAt)); // below → no fire
  events.emit("usage:limits", limitsEvent(USAGE_WARN_PCT, resetAt)); // crossing → fire
  await tick();
  events.emit("usage:limits", limitsEvent(92, resetAt)); // same window → suppressed
  events.emit("usage:limits", { session5h: null, week: null, stale: false, calibratedAt: 1 });
  await tick();
  expect(calls.length).toBe(1);
  expect(calls[0]).toMatchObject({
    kind: "usage_limit",
    tag: "usage-5h",
    pct: USAGE_WARN_PCT,
    resetAt,
    cooldownKey: "usage_limit:5h",
  });

  // window reset: now passes the stored resetAt and the next crossing fires again
  t = 11_000;
  events.emit("usage:limits", limitsEvent(81, 21_000));
  await tick();
  expect(calls.length).toBe(2);
  expect(calls[1]).toMatchObject({ pct: 81, resetAt: 21_000 });
});

test("attachUsagePush survives a restart without re-announcing (persisted marker)", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => {
    calls.push(p);
    return true;
  };
  let events = new EventHub();
  attachUsagePush(events, store, push, () => 1_000);
  events.emit("usage:limits", limitsEvent(85, 10_000));
  await tick();
  expect(calls.length).toBe(1);

  // "restart": fresh hub + fresh attach over the SAME store — marker persists
  events = new EventHub();
  attachUsagePush(events, store, push, () => 2_000);
  events.emit("usage:limits", limitsEvent(85, 10_000));
  await tick();
  expect(calls.length).toBe(1);
});

test("attachUsagePush retries while the push is suppressed, marks only on delivery", async () => {
  const calls: any[] = [];
  let delivered = false;
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => {
    calls.push(p);
    return delivered;
  };
  const events = new EventHub();
  attachUsagePush(events, store, push, () => 1_000);

  events.emit("usage:limits", limitsEvent(85, 10_000)); // suppressed (e.g. app active)
  await tick();
  events.emit("usage:limits", limitsEvent(86, 10_000)); // still over → retried
  await tick();
  expect(calls.length).toBe(2);

  delivered = true;
  events.emit("usage:limits", limitsEvent(87, 10_000)); // delivered → window marked
  await tick();
  events.emit("usage:limits", limitsEvent(88, 10_000)); // marked → no more calls
  await tick();
  expect(calls.length).toBe(3);
});

test("attachUsagePush does not double-warn when an emit lands mid-delivery", async () => {
  const calls: any[] = [];
  let release!: (sent: boolean) => void;
  const { store, push } = svc(async () => ({}));
  (push as any).notify = (p: any) => {
    calls.push(p);
    return new Promise<boolean>((r) => {
      release = r;
    });
  };
  const events = new EventHub();
  attachUsagePush(events, store, push, () => 1_000);

  events.emit("usage:limits", limitsEvent(85, 10_000)); // notify in flight
  events.emit("usage:limits", limitsEvent(86, 10_000)); // marker not persisted yet → must skip
  expect(calls.length).toBe(1);

  release(true); // delivery completes, window marked
  await tick();
  events.emit("usage:limits", limitsEvent(87, 10_000)); // marked → still no second call
  await tick();
  expect(calls.length).toBe(1);
});

test("attachUsagePush warns once per weekly window, independent of the 5h window", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => {
    calls.push(p);
    return true;
  };
  const events = new EventHub();
  let t = 1_000;
  attachUsagePush(events, store, push, () => t);

  const week = (pct: number, resetAt: number) => ({ session5h: null, week: { pct, resetAt } });
  events.emit("usage:limits", week(USAGE_WARN_PCT - 1, 50_000)); // below → no fire
  events.emit("usage:limits", week(USAGE_WARN_PCT, 50_000));
  await tick();
  events.emit("usage:limits", week(95, 50_000)); // same week → suppressed
  await tick();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    kind: "usage_limit",
    tag: "usage-wk",
    name: "week",
    window: "week",
    pct: USAGE_WARN_PCT,
    resetAt: 50_000,
    cooldownKey: "usage_limit:week",
  });

  // a 5h crossing in the same week still warns: the markers are separate
  events.emit("usage:limits", {
    session5h: { pct: 85, resetAt: 10_000 },
    week: { pct: 95, resetAt: 50_000 },
  });
  await tick();
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ tag: "usage-5h", cooldownKey: "usage_limit:5h" });

  // next week re-arms
  t = 51_000;
  events.emit("usage:limits", week(81, 120_000));
  await tick();
  expect(calls).toHaveLength(3);
  expect(calls[2]).toMatchObject({ tag: "usage-wk", pct: 81, resetAt: 120_000 });
});

// Credits live on usage:limits alongside session5h/week; only `credits` matters here.
const creditsEvent = (
  c: {
    spent: number;
    cap: number;
    currency?: string;
    resetAt: number | null;
    stale?: boolean;
  } | null,
) => ({
  session5h: null,
  week: null,
  stale: false,
  calibratedAt: 1,
  credits:
    c === null
      ? null
      : {
          pct: 0,
          spent: c.spent,
          cap: c.cap,
          currency: c.currency ?? "$",
          resetAt: c.resetAt,
          scrapedAt: 1,
          stale: c.stale ?? false,
        },
});

// Fixed epochs: July 2026 → bucket "2026-07"; August 2026 → "2026-08".
const JULY = new Date(2026, 6, 1).getTime();
const AUGUST = new Date(2026, 7, 1).getTime();

test("attachCreditsPush fires once when credits are fresh and spend > 0", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => {
    calls.push(p);
    return true;
  };
  const events = new EventHub();
  attachCreditsPush(events, store, push, () => JULY);

  events.emit("usage:limits", creditsEvent({ spent: 0.29, cap: 50, currency: "$", resetAt: JULY }));
  await tick();
  expect(calls.length).toBe(1);
  expect(calls[0]).toMatchObject({
    kind: "extra_credits",
    tag: "usage-credits",
    creditSpent: 0.29,
    creditCap: 50,
    currency: "$",
    cooldownKey: "usage_limit:credits",
  });
  expect(buildPayload(calls[0], "en").body).toContain("$0.29 / $50.00");
});

test("attachCreditsPush does not fire when the snapshot is stale", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => {
    calls.push(p);
    return true;
  };
  const events = new EventHub();
  attachCreditsPush(events, store, push, () => JULY);
  events.emit("usage:limits", creditsEvent({ spent: 5, cap: 50, resetAt: JULY, stale: true }));
  await tick();
  expect(calls.length).toBe(0);
});

test("attachCreditsPush does not fire when spend is 0", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => {
    calls.push(p);
    return true;
  };
  const events = new EventHub();
  attachCreditsPush(events, store, push, () => JULY);
  events.emit("usage:limits", creditsEvent({ spent: 0, cap: 50, resetAt: JULY }));
  await tick();
  expect(calls.length).toBe(0);
});

test("attachCreditsPush does not fire when credits is null", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => {
    calls.push(p);
    return true;
  };
  const events = new EventHub();
  attachCreditsPush(events, store, push, () => JULY);
  events.emit("usage:limits", creditsEvent(null));
  await tick();
  expect(calls.length).toBe(0);
});

test("attachCreditsPush dedups within a month bucket, re-fires on a new window", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => {
    calls.push(p);
    return true;
  };
  const events = new EventHub();
  let nowT = JULY;
  attachCreditsPush(events, store, push, () => nowT);

  events.emit("usage:limits", creditsEvent({ spent: 1, cap: 50, resetAt: JULY }));
  await tick();
  events.emit("usage:limits", creditsEvent({ spent: 2, cap: 50, resetAt: JULY })); // same bucket → suppressed
  await tick();
  expect(calls.length).toBe(1);

  // Window rolled over: resetAt now in August → new bucket → fires again
  nowT = AUGUST;
  events.emit("usage:limits", creditsEvent({ spent: 3, cap: 50, resetAt: AUGUST }));
  await tick();
  expect(calls.length).toBe(2);
  expect(calls[1]).toMatchObject({ creditSpent: 3 });
});

test("attachCreditsPush marks only on delivery, retries while suppressed", async () => {
  const calls: any[] = [];
  let delivered = false;
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => {
    calls.push(p);
    return delivered;
  };
  const events = new EventHub();
  attachCreditsPush(events, store, push, () => JULY);

  events.emit("usage:limits", creditsEvent({ spent: 1, cap: 50, resetAt: JULY })); // suppressed
  await tick();
  events.emit("usage:limits", creditsEvent({ spent: 2, cap: 50, resetAt: JULY })); // retried
  await tick();
  expect(calls.length).toBe(2);
  expect(store.getSetting("usage_credits_warned")).toBeNull();

  delivered = true;
  events.emit("usage:limits", creditsEvent({ spent: 3, cap: 50, resetAt: JULY })); // delivered → marked
  await tick();
  expect(store.getSetting("usage_credits_warned")).toBe("2026-07");
  events.emit("usage:limits", creditsEvent({ spent: 4, cap: 50, resetAt: JULY })); // marked → no more
  await tick();
  expect(calls.length).toBe(3);
});

test("attachCreditsPush does not double-fire when an emit lands mid-delivery", async () => {
  const calls: any[] = [];
  let release!: (sent: boolean) => void;
  const { store, push } = svc(async () => ({}));
  (push as any).notify = (p: any) => {
    calls.push(p);
    return new Promise<boolean>((r) => {
      release = r;
    });
  };
  const events = new EventHub();
  attachCreditsPush(events, store, push, () => JULY);

  events.emit("usage:limits", creditsEvent({ spent: 1, cap: 50, resetAt: JULY })); // notify in flight
  events.emit("usage:limits", creditsEvent({ spent: 2, cap: 50, resetAt: JULY })); // not marked yet → skip
  expect(calls.length).toBe(1);

  release(true);
  await tick();
  events.emit("usage:limits", creditsEvent({ spent: 3, cap: 50, resetAt: JULY })); // marked → no second
  await tick();
  expect(calls.length).toBe(1);
});

test("attachMergePush notifies on merge_error and rebase_cap, ignores other states", async () => {
  const calls: any[] = [];
  const { push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachMergePush(events, push);

  events.emit("automerge:status", {
    repoPath: "/repo/a",
    enabled: true,
    state: "merge_error",
    detail: "TASK-07",
    sessionId: "sess-a",
  });
  events.emit("automerge:status", {
    repoPath: "/repo/b",
    enabled: true,
    state: "rebase_cap",
    detail: "TASK-08",
    sessionId: "sess-b",
  });
  // Second session in the SAME repo, same attention state: must surface independently
  // (distinct tag + cooldownKey keyed by session, not collapsed/suppressed by repo).
  events.emit("automerge:status", {
    repoPath: "/repo/a",
    enabled: true,
    state: "merge_error",
    detail: "TASK-09",
    sessionId: "sess-c",
  });
  events.emit("automerge:status", {
    repoPath: "/repo/c",
    enabled: true,
    state: "merging",
    detail: null,
    sessionId: "sess-d",
  }); // not an attention state → no notify
  events.emit("automerge:status", {
    repoPath: "/repo/d",
    enabled: true,
    state: null,
    detail: null,
    sessionId: null,
  }); // idle → no notify
  await Promise.resolve();

  expect(calls.length).toBe(3);
  expect(calls[0]).toMatchObject({
    kind: "merge_attention",
    sessionId: "sess-a",
    mergeState: "merge_error",
    desig: "TASK-07",
    tag: "merge_attention:sess-a",
    cooldownKey: "merge_error:sess-a",
  });
  expect(calls[1]).toMatchObject({
    kind: "merge_attention",
    sessionId: "sess-b",
    mergeState: "rebase_cap",
    desig: "TASK-08",
    tag: "merge_attention:sess-b",
    cooldownKey: "rebase_cap:sess-b",
  });
  // Same repo + same state as calls[0], different session → distinct keys, not suppressed.
  expect(calls[2]).toMatchObject({
    kind: "merge_attention",
    sessionId: "sess-c",
    mergeState: "merge_error",
    desig: "TASK-09",
    tag: "merge_attention:sess-c",
    cooldownKey: "merge_error:sess-c",
  });
});

test("attachMergePush notifies manual_steps with a per-session dedupe key (#1060)", async () => {
  const calls: any[] = [];
  const { push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachMergePush(events, push);

  events.emit("automerge:status", {
    repoPath: "/repo/a",
    enabled: true,
    state: "manual_steps",
    detail: "TASK-42",
    sessionId: "sess-x",
  });
  await Promise.resolve();

  expect(calls.length).toBe(1);
  expect(calls[0]).toMatchObject({
    kind: "manual_steps",
    sessionId: "sess-x",
    name: "TASK-42",
    tag: "manual_steps:sess-x",
    cooldownKey: "manual_steps:sess-x",
  });
});

test("buildPayload manual_steps localizes title + body by locale (#1060)", () => {
  const input = {
    kind: "manual_steps" as const,
    sessionId: "sess-x",
    tag: "manual_steps:sess-x",
    name: "TASK-42",
  };
  expect(buildPayload(input, "en")).toMatchObject({
    kind: "manual_steps",
    title: "TASK-42 — manual steps",
  });
  expect(buildPayload(input, "de").title).toBe("TASK-42 — manuelle Schritte");
});

// ── reducedPushMode tests ─────────────────────────────────────────────────────

let _savedReducedPushMode: boolean;
// Save and restore config.reducedPushMode around each test that mutates it.
// afterEach runs for all tests; guard ensures only our mutation is restored.
afterEach(() => {
  if (_savedReducedPushMode !== undefined) {
    config.reducedPushMode = _savedReducedPushMode;
    (_savedReducedPushMode as unknown) = undefined;
  }
});
function setReducedMode(on: boolean): void {
  _savedReducedPushMode = config.reducedPushMode;
  config.reducedPushMode = on;
}

test("reducedPushMode ON: drops blocked, done, ci, review, merge_attention", async () => {
  setReducedMode(true);
  let count = 0;
  const send: SendFn = async () => {
    count++;
    return {};
  };
  const { store, push } = svc(send);
  store.putPushSub(sub("e1"), "");

  await push.notify({ kind: "blocked", sessionId: "s", tag: "t", name: "T" });
  await push.notify({ kind: "done", sessionId: "s", tag: "t", name: "T" });
  await push.notify({ kind: "ci", sessionId: "s", tag: "t", name: "T", ciState: "success" });
  await push.notify({ kind: "review", sessionId: "s", tag: "t", name: "T" });
  await push.notify({
    kind: "merge_attention",
    sessionId: "s",
    tag: "t",
    name: "T",
    mergeState: "merge_error",
    desig: "T",
  });
  await push.notify({ kind: "steering_report", sessionId: "", tag: "sr", name: "steering" });
  expect(count).toBe(0);
});

test("reducedPushMode ON: allows ready, usage_limit, extra_credits through", async () => {
  setReducedMode(true);
  const sent: string[] = [];
  const send: SendFn = async (_s, payload) => {
    sent.push(payload);
    return {};
  };
  const { store, push } = svc(send);
  store.putPushSub(sub("e1"), "");

  await push.notify({ kind: "ready", sessionId: "s", tag: "t", name: "TASK-01" });
  await push.notify({ kind: "usage_limit", sessionId: "", tag: "ul", name: "5h", pct: 85 });
  await push.notify({
    kind: "extra_credits",
    sessionId: "",
    tag: "ec",
    name: "credits",
    creditSpent: 1,
    creditCap: 50,
    currency: "$",
  });
  expect(sent.length).toBe(3);
  expect(sent[0]).toContain('"kind":"ready"');
  expect(sent[1]).toContain('"kind":"usage_limit"');
  expect(sent[2]).toContain('"kind":"extra_credits"');
});

test("reducedPushMode OFF: blocked sends normally (guard is inert)", async () => {
  setReducedMode(false);
  const sent: string[] = [];
  const send: SendFn = async (_s, payload) => {
    sent.push(payload);
    return {};
  };
  const { store, push } = svc(send);
  store.putPushSub(sub("e1"), "");
  await push.notify({ kind: "blocked", sessionId: "s", tag: "t", name: "T" });
  expect(sent.length).toBe(1);
  expect(sent[0]).toContain('"kind":"blocked"');
});

test("ready bypasses category filter unconditionally (reducedPushMode ON)", async () => {
  setReducedMode(true);
  const sent: string[] = [];
  const send: SendFn = async (s) => {
    sent.push(s.endpoint);
    return {};
  };
  const { store, push } = svc(send);
  // Device has all categories muted
  store.putPushSub(sub("all-muted"), "");
  store.setPushPrefs("all-muted", { agent: false, reviews: false, ci: false });
  await push.notify({ kind: "ready", sessionId: "s", tag: "t", name: "TASK-01" });
  expect(sent).toEqual(["all-muted"]);
});

test("ready bypasses category filter even when reducedPushMode is OFF", async () => {
  setReducedMode(false);
  const sent: string[] = [];
  const send: SendFn = async (s) => {
    sent.push(s.endpoint);
    return {};
  };
  const { store, push } = svc(send);
  // Device has agent muted (ready's category is "agent")
  store.putPushSub(sub("agent-muted"), "");
  store.setPushPrefs("agent-muted", { agent: false, reviews: true, ci: true });
  await push.notify({ kind: "ready", sessionId: "s", tag: "t", name: "TASK-01" });
  // category bypass is unconditional on kind, regardless of mode
  expect(sent).toEqual(["agent-muted"]);
});

test("buildPayload ready: localizes title + body in en and de", () => {
  const ready: NotifyInput = { kind: "ready", sessionId: "s", tag: "t", name: "TASK-01" };
  expect(buildPayload(ready, "en")).toMatchObject({
    title: "TASK-01 — your turn",
    body: "Waiting on you for 5s — your turn.",
    kind: "ready",
  });
  expect(buildPayload(ready, "de")).toMatchObject({
    title: "TASK-01 — du bist dran",
    body: "Wartet seit 5s auf dich — du bist dran.",
    kind: "ready",
  });
});

test("buildPayload onboarding_stale localizes title + body, with and without an age", () => {
  const stale: NotifyInput = {
    kind: "onboarding_stale",
    sessionId: "",
    tag: "onboarding-stale",
    name: "onboarding",
    staleHours: 53,
  };
  expect(buildPayload(stale, "en")).toMatchObject({
    title: "Onboarding harness stale",
    body: "No onboarding harness run in ~53h — the nightly may not be running.",
  });
  expect(buildPayload(stale, "de").title).toBe("Onboarding-Harness veraltet");
  expect(buildPayload(stale, "de").body).toContain("~53h");

  // A host with the timer installed that has never once completed a run.
  const never: NotifyInput = { ...stale, staleHours: undefined };
  expect(buildPayload(never, "en").body).toBe(
    "The onboarding harness has never completed a run — the nightly may not be running.",
  );
  expect(buildPayload(never, "de").body).toContain("noch nie");
});

test("attachPush pushes once per new login request, with host and reason (#2882)", async () => {
  const calls: any[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: any) => calls.push(p);
  const events = new EventHub();
  attachPush(events, store, push);
  const request = { id: "r1", url: "https://app.example.com/login", reason: "staging" };
  events.emit("session:login-request", { id: "z", request });
  events.emit("session:login-request", { id: "z", request: null });
  await Promise.resolve();
  expect(calls).toEqual([
    expect.objectContaining({
      kind: "login_request",
      sessionId: "z",
      loginHost: "app.example.com",
      loginReason: "staging",
      cooldownKey: "login_request:r1",
    }),
  ]);
});

test("buildPayload localizes the login request push", () => {
  const input: NotifyInput = {
    kind: "login_request",
    sessionId: "z",
    tag: "z",
    name: "TASK-01",
    loginHost: "app.example.com",
    loginReason: "staging",
  };
  expect(buildPayload(input, "en")).toMatchObject({
    title: "TASK-01 — log in for it",
    body: "Log in at app.example.com in the Shared Browser: staging",
  });
  expect(buildPayload(input, "de").body).toBe(
    "Melde dich im Shared Browser bei app.example.com an: staging",
  );
});

// ── relayed notifications of connected machines' sessions (#3058) ──────────────

const MACBOOK = "0b6f2c1e-7c1d-4e53-9d1a-3c1f2e4b5a6d";
const relay = (endpoint: string, coveredInstances: string[], relayRemote = true) => ({
  ...sub(endpoint),
  relay: { coveredInstances, relayRemote },
});

/** Records each send as endpoint → parsed payload. */
function recordingSend() {
  const sent: { endpoint: string; payload: Record<string, unknown> }[] = [];
  const send: SendFn = async (s, payload) => {
    sent.push({ endpoint: s.endpoint, payload: JSON.parse(payload) as Record<string, unknown> });
    return {};
  };
  return { sent, send };
}

/** One device of every relay kind: an older client, one that wants relays, one registered with
 *  the MacBook itself, one that switched relays off, one registered with some other server. */
function devices(store: SessionStore) {
  store.putPushSub(sub("legacy"), "");
  store.putPushSub(relay("coordinator-only", []), "");
  store.putPushSub(relay("covers-macbook", [MACBOOK]), "");
  store.putPushSub(relay("relay-off", [], false), "");
  store.putPushSub(relay("covers-other", ["another-instance"]), "");
}

const blockedOnMacbook: NotifyInput = {
  kind: "blocked",
  sessionId: "s1",
  tag: "s1",
  name: "login",
  instanceId: MACBOOK,
  hostName: "MacBook",
};

test("a relayed notification skips older clients, opted-out devices and the machine's own", async () => {
  const { sent, send } = recordingSend();
  const { store, push } = svc(send);
  devices(store);
  expect(await push.notify(blockedOnMacbook)).toBe(true);
  expect(sent.map((s) => s.endpoint)).toEqual(["coordinator-only", "covers-other"]);
  expect(sent[0]!.payload).toMatchObject({
    title: "MacBook · login — needs you",
    sessionId: "s1",
    kind: "blocked",
    instanceId: MACBOOK,
  });
});

test("a local notification still reaches every device, carrying this server's instance ID", async () => {
  const { sent, send } = recordingSend();
  const { store, push } = svc(send);
  devices(store);
  await push.notify({ kind: "blocked", sessionId: "s1", tag: "s1", name: "login" });
  expect(sent).toHaveLength(5);
  const own = store.getSetting("instanceId");
  expect(own).toBeTruthy();
  for (const { payload } of sent) {
    expect(payload).toMatchObject({ title: "login — needs you", instanceId: own });
  }
});

test("a relayed notification names its machine in the device's language", () => {
  expect(buildPayload(blockedOnMacbook, "de")).toMatchObject({
    title: "MacBook · login — braucht dich",
    instanceId: MACBOOK,
  });
  expect(buildPayload({ ...blockedOnMacbook, kind: "done" }, "en").title).toBe(
    "MacBook · login — waiting",
  );
});

test("a relayed notification keys its cooldown by its machine", async () => {
  const { sent, send } = recordingSend();
  let t = 0;
  const { store, push } = svcAt(send, () => t);
  store.putPushSub(relay("coordinator-only", []), "");
  const local: NotifyInput = { kind: "done", sessionId: "s1", tag: "s1", name: "login" };
  const relayed: NotifyInput = { ...local, instanceId: MACBOOK, hostName: "MacBook" };
  await push.notify(local);
  await push.notify(relayed); // own key, not the local one's
  await push.notify(relayed); // inside its cooldown
  await push.notify({ ...relayed, instanceId: "another-instance" });
  expect(sent.map((s) => [s.endpoint, s.payload.instanceId])).toEqual([
    ["e1", store.getSetting("instanceId")],
    ["coordinator-only", store.getSetting("instanceId")],
    ["coordinator-only", MACBOOK],
    ["coordinator-only", "another-instance"],
  ]);
  t += config.pushCooldownMs + 1;
  expect(await push.notify(relayed)).toBe(true);
});

test("steering_report: headline finding as body, localized title", () => {
  const n: NotifyInput = {
    kind: "steering_report",
    sessionId: "",
    tag: "steering_report",
    name: "steering",
    headline: "Prompts that name the fix need fewer corrections.",
    sessionsReviewed: 12,
  };
  expect(buildPayload(n, "en")).toMatchObject({
    title: "Weekly steering report ready",
    body: "Prompts that name the fix need fewer corrections.",
    sessionId: "",
    kind: "steering_report",
  });
  expect(buildPayload(n, "de").title).toBe("Wöchentlicher Steuerungsbericht bereit");
});

test("steering_report: falls back to the session count, caps a long headline", () => {
  const n: NotifyInput = {
    kind: "steering_report",
    sessionId: "",
    tag: "steering_report",
    name: "steering",
    sessionsReviewed: 3,
  };
  expect(buildPayload(n, "en").body).toBe("Reviewed 3 sessions — open Usage → Steering.");
  expect(buildPayload(n, "de").body).toBe("3 Sitzungen ausgewertet — öffne Nutzung → Steuerung.");
  expect(buildPayload({ ...n, sessionsReviewed: 1 }, "en").body).toBe(
    "Reviewed 1 session — open Usage → Steering.",
  );
  const long = buildPayload({ ...n, headline: "x".repeat(400) }, "en").body;
  expect(long).toHaveLength(STEERING_HEADLINE_PUSH_CHARS);
  expect(long.endsWith("…")).toBe(true);
});

// ── automerge_held (#3832) ───────────────────────────────────────────────────

test("attachAutoMergeHoldPush notifies once per automerge-held hold, ignores other holds", async () => {
  const calls: NotifyInput[] = [];
  const { store, push } = svc(async () => ({}));
  (push as any).notify = async (p: NotifyInput) => calls.push(p);
  const events = new EventHub();
  attachAutoMergeHoldPush(events, store, push);
  const hold = { code: "automerge-held", params: { waitCode: "checks_absent", pr: 34 } };

  events.emit("session:hold", { id: "sess-a", hold });
  events.emit("session:hold", { id: "sess-a", hold: { code: "ci-red", params: { pr: 34 } } });
  events.emit("session:hold", { id: "sess-a", hold: null });

  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    kind: "automerge_held",
    sessionId: "sess-a",
    tag: "automerge_held:sess-a:checks_absent",
    cooldownKey: "automerge_held:sess-a:checks_absent",
    hold,
  });
});

test("automerge_held payload names the wait reason in EN and DE", () => {
  const input: NotifyInput = {
    kind: "automerge_held",
    sessionId: "s",
    tag: "t",
    name: "TASK-2966",
    hold: { code: "automerge-held", params: { waitCode: "checks_absent", pr: 34 } },
  };
  expect(buildPayload(input, "en")).toMatchObject({
    title: "TASK-2966 — merge waits on you",
    body: "Full auto-merge waits on you (PR #34): no CI checks reported for 10 minutes; CI apparently doesn't run for this PR.",
  });
  expect(buildPayload(input, "de")).toMatchObject({
    title: "TASK-2966 — Merge wartet auf dich",
    body: "Voll-Auto-Merge wartet auf dich (PR #34): seit 10 Minuten keine CI-Checks; CI läuft für diesen PR offenbar nicht.",
  });
});
