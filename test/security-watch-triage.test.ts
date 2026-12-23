// security-watch triage: verdict gate, retries, and the operator's file-now actions.
import { test, expect } from "bun:test";
import { agentError, cs, dep, REPO, world } from "./security-watch-fixture";

const NO = {
  fixable: false,
  confidence: "high",
  hypothesis: "h",
  files: [],
  reason: "false positive",
};

test("only fixable + high is filed", async () => {
  for (const verdict of [NO, { ...NO, fixable: true, confidence: "medium" }]) {
    const { w, poller, triage } = world();
    w.verdict = verdict;
    w.setCs([cs(1)]);
    await poller.poll();
    expect(w.created).toHaveLength(0);
    expect(triage.rejected().map((g) => g.triage?.reason)).toEqual(["false positive"]);
  }
});

test("the prompt is plugin-authored; alert text only arrives as untrusted sections", async () => {
  const { w, poller } = world();
  w.setCs([cs(1)]);
  w.setDep([dep(2)]);
  await poller.poll();
  for (const t of w.triaged) {
    expect(t.prompt).not.toContain("MESSAGE");
    expect(t.prompt).not.toContain("ADVISORY");
  }
  expect(w.triaged.map((t) => t.content).join()).toContain("MESSAGE-1");
  expect(w.triaged.map((t) => t.content).join()).toContain("ADVISORY-2");
});

test("a rejected set is not triaged again; a new alert in the group is", async () => {
  const { w, poller } = world();
  w.verdict = NO;
  w.setCs([cs(1)]);
  await poller.poll();
  await poller.poll();
  expect(w.triaged).toHaveLength(1);
  expect(w.status().triaged).toBe(1);
  w.setCs([cs(1), cs(2)]);
  await poller.poll();
  expect(w.triaged).toHaveLength(2);
});

test("cap-exceeded defers with backoff and keeps the group out of re-triage", async () => {
  const { w, poller, triage } = world();
  w.verdict = agentError("cap-exceeded");
  w.setCs([cs(1)]);
  await poller.poll();
  expect(w.status().deferred).toBe(1);
  expect(w.group().triage?.outcome).toBe("pending");
  await poller.poll();
  expect(w.status()["triage-pending"]).toBe(1);
  expect(w.triaged).toHaveLength(1);
  await triage.advance();
  expect(w.triaged).toHaveLength(1);
  w.clock += 16 * 60_000;
  await triage.advance();
  expect(w.triaged).toHaveLength(2);
  expect(w.group().triage?.retries).toBe(2);
  w.verdict = { fixable: true, confidence: "high", hypothesis: "h", files: [], reason: "r" };
  w.clock += 31 * 60_000;
  await triage.advance();
  expect(w.created).toHaveLength(1);
});

test("other agent errors reject with the code", async () => {
  const { w, poller } = world();
  w.verdict = agentError("no-output");
  w.setCs([cs(1)]);
  await poller.poll();
  expect(w.group().triage).toMatchObject({
    outcome: "rejected",
    reason: "triage failed: no-output",
  });
});

test("File anyway files a rejection, marks it, bypasses the cap and still counts", async () => {
  const { w, poller, triage } = world();
  w.verdict = NO;
  w.setCs([cs(1)]);
  await poller.poll();
  w.state.set("meta:daily", {
    day: new Date(w.clock).toISOString().slice(0, 10),
    counts: { [REPO]: 3 },
  });
  const res = await triage.fileAnyway(w.group().key);
  expect(res).toMatchObject({ ok: true, filing: { status: "filed" } });
  expect(w.created[0]?.body).toContain("operator override");
  expect(w.state.get<{ counts: Record<string, number> }>("meta:daily")?.counts[REPO]).toBe(4);
  expect(triage.rejected()).toHaveLength(0);
});

test("File anyway refusals", async () => {
  const { w, poller, triage } = world();
  expect(await triage.fileAnyway("map:nope")).toEqual({ ok: false, code: "unknown" });
  w.setCs([cs(1)]);
  await poller.poll();
  expect(await triage.fileAnyway(w.group().key)).toEqual({ ok: false, code: "not-rejected" });
});

test("opt-in gate refuses File anyway and File again, leaving the group untouched", async () => {
  const { w, poller, triage } = world();
  w.verdict = NO;
  w.setCs([cs(1)]);
  await poller.poll();
  w.visibility = "public";
  const before = w.group();
  expect(await triage.fileAnyway(before.key)).toEqual({
    ok: true,
    filing: { status: "needs-ack" },
  });
  expect(w.created).toHaveLength(0);
  expect(w.group()).toEqual(before);

  const again = world();
  again.w.setCs([cs(1)]);
  await again.poller.poll();
  again.w.closeIssue(41);
  await again.poller.poll();
  again.w.visibility = "unknown";
  expect(await again.triage.fileAgain(again.w.group().key)).toEqual({
    ok: true,
    filing: { status: "needs-ack" },
  });
  expect(again.w.created).toHaveLength(1);
});

test("File again re-files a closed group; only closed groups qualify", async () => {
  const { w, poller, triage } = world();
  w.setCs([cs(1)]);
  await poller.poll();
  const key = w.group().key;
  expect(await triage.fileAgain(key)).toEqual({ ok: false, code: "not-closed" });
  w.closeIssue(41);
  await poller.poll();
  expect(triage.closedStillOpen().map((g) => g.key)).toEqual([key]);
  expect(await triage.fileAgain(key)).toMatchObject({ ok: true, filing: { status: "filed" } });
  expect(w.group().filing).toMatchObject({ number: 42, attempts: 2, sync: "open" });
  expect(triage.closedStillOpen()).toHaveLength(0);
});

test("retries stop when the repo is unwatched or loses the opt-in", async () => {
  const { w, poller, triage } = world();
  w.verdict = agentError("cap-exceeded");
  w.setCs([cs(1)]);
  await poller.poll();
  w.clock += 16 * 60_000;
  w.setConfig({ enabled: false });
  await triage.advance();
  expect(w.triaged).toHaveLength(1);
  w.setConfig({ enabled: true });
  w.state.set("visibility:/r/web", "public");
  await triage.advance();
  expect(w.triaged).toHaveLength(1);
});

test("File again that hits a forge error is retried, even after an earlier filing", async () => {
  const { w, poller, triage } = world();
  w.setCs([cs(1)]);
  await poller.poll();
  w.closeIssue(41);
  await poller.poll();
  w.createError = new Error("HTTP 502");
  expect(await triage.fileAgain(w.group().key)).toEqual({ ok: true, filing: null });
  expect(w.group().triage?.filing).toBeUndefined();
  w.createError = null;
  w.clock += 16 * 60_000;
  await triage.advance();
  expect(w.created).toHaveLength(2);
  expect(w.group().filing).toMatchObject({ number: 42, attempts: 2, sync: "open" });
});

test("retries stop when the group's source is unticked: no agent run, no filing", async () => {
  const deferred = world();
  deferred.w.verdict = agentError("cap-exceeded");
  deferred.w.setDep([dep(1)]);
  await deferred.poller.poll();
  deferred.w.clock += 16 * 60_000;
  deferred.w.setConfig({ dependabot: false });
  await deferred.triage.advance();
  expect(deferred.w.triaged).toHaveLength(1);

  const unfiled = world({ autoDrain: true });
  unfiled.w.createError = new Error("HTTP 502");
  unfiled.w.setDep([dep(1)]);
  await unfiled.poller.poll();
  expect(unfiled.w.group("npm/lodash").triage).toMatchObject({ outcome: "accepted" });
  unfiled.w.createError = null;
  unfiled.w.clock += 16 * 60_000;
  unfiled.w.setConfig({ autoDrain: true, dependabot: false });
  await unfiled.triage.advance();
  expect(unfiled.w.created).toHaveLength(0);
  unfiled.w.setConfig({ autoDrain: true, dependabot: true });
  await unfiled.triage.advance();
  expect(unfiled.w.created).toHaveLength(1);
});

const FP = { ...NO, disposition: "false-positive", reason: "cannot occur: a.ts:5" };

test("dependency groups are filed at medium confidence; code findings are not", async () => {
  const { w, poller } = world();
  w.verdict = { ...NO, disposition: "real", fixable: true, confidence: "medium" };
  w.setCs([
    cs(1, { tool: "osv-scanner", ruleId: "CVE-2026-1", path: "bun.lock" }),
    cs(2, { tool: "osv-scanner", ruleId: "CVE-2026-2", path: "bun.lock" }),
    cs(3),
  ]);
  await poller.poll();
  expect(w.created).toHaveLength(1);
  expect(w.created[0]!.title).toBe("Dependencies: osv-scanner advisories in bun.lock");
  expect(w.triaged.find((t) => t.content.includes("CVE-2026-1"))!.prompt).toContain(
    "vulnerable-dependency",
  );
});

test("opt-in: a high-confidence false positive is dismissed with the triage reason", async () => {
  const { w, poller } = world({ dismissFalsePositives: true });
  w.verdict = FP;
  w.setCs([cs(1), cs(2)]);
  await poller.poll();
  expect(w.dismissed).toEqual([
    { number: 1, reason: "false positive", comment: "Security Watch triage: cannot occur: a.ts:5" },
    { number: 2, reason: "false positive", comment: "Security Watch triage: cannot occur: a.ts:5" },
  ]);
  expect(w.created).toHaveLength(0);
  expect(w.status().dismissed).toBe(1);
  expect(w.state.get(`dismissed:${REPO}`)).toEqual([1, 2]);
});

test("a delegated repo gets a dismissal request, counted apart", async () => {
  const { w, poller } = world({ dismissFalsePositives: true });
  w.verdict = FP;
  w.dismissResult = "requested";
  w.setCs([cs(1)]);
  await poller.poll();
  expect(w.status()["dismissal-requested"]).toBe(1);
});

test("never dismissed: opt-in off, medium confidence, or a real finding that can't be fixed here", async () => {
  const cases = [
    { cfg: {}, verdict: FP },
    { cfg: { dismissFalsePositives: true }, verdict: { ...FP, confidence: "medium" } },
    { cfg: { dismissFalsePositives: true }, verdict: { ...NO, disposition: "real" } },
  ];
  for (const c of cases) {
    const { w, poller, triage } = world(c.cfg);
    w.verdict = c.verdict;
    w.setCs([cs(1)]);
    await poller.poll();
    expect(w.dismissed).toHaveLength(0);
    expect(w.created).toHaveLength(0);
    expect(triage.rejected()).toHaveLength(1);
  }
});

test("test-only dismisses only non-production alerts, as used in tests", async () => {
  const { w, poller } = world({ dismissFalsePositives: true });
  w.verdict = { ...NO, disposition: "test-only" };
  w.setCs([cs(1, { classifications: ["test"] })]);
  await poller.poll();
  expect(w.triaged[0]!.prompt).toContain('"test-only"');
  expect(w.dismissed.map((d) => [d.number, d.reason])).toEqual([[1, "used in tests"]]);

  const prod = world({ dismissFalsePositives: true });
  prod.w.verdict = { ...NO, disposition: "test-only" };
  prod.w.setCs([cs(2)]);
  await prod.poller.poll();
  expect(prod.w.triaged[0]!.prompt).not.toContain('"test-only"');
  expect(prod.w.dismissed).toHaveLength(0);
  expect(prod.triage.rejected()[0]!.triage?.dismissNote).toBe("production");

  const lib = world({ dismissFalsePositives: true });
  lib.w.verdict = { ...NO, disposition: "test-only" };
  lib.w.setCs([cs(3, { classifications: ["library"] })]);
  await lib.poller.poll();
  expect(lib.w.triaged[0]!.prompt).not.toContain('"test-only"');
  expect(lib.w.dismissed).toHaveLength(0);
  expect(lib.triage.rejected()[0]!.triage?.dismissNote).toBe("production");
});

test("a real finding in non-production code is filed under the opt-in", async () => {
  const { w, poller } = world({ dismissFalsePositives: true });
  w.verdict = { ...NO, disposition: "real", fixable: true };
  w.setCs([cs(1, { classifications: ["test"] })]);
  await poller.poll();
  expect(w.created).toHaveLength(1);
  expect(w.dismissed).toHaveLength(0);
});

test("a cut alert list is never dismissed", async () => {
  const { w, poller, triage } = world({ dismissFalsePositives: true });
  w.verdict = FP;
  w.setCs(Array.from({ length: 40 }, (_, i) => cs(i + 1, { message: "x".repeat(990) })));
  await poller.poll();
  expect(w.dismissed).toHaveLength(0);
  expect(triage.rejected()[0]!.triage?.dismissNote).toBe("cut");
});

test("a reopened alert is never dismissed a second time", async () => {
  const { w, poller, triage } = world({ dismissFalsePositives: true });
  w.verdict = FP;
  w.setCs([cs(1)]);
  await poller.poll();
  expect(w.dismissed).toHaveLength(1);
  w.setCs([]);
  await poller.poll();
  expect(w.groups()).toHaveLength(0);
  w.setCs([cs(1)]);
  await poller.poll();
  expect(w.triaged).toHaveLength(2);
  expect(w.dismissed).toHaveLength(1);
  expect(triage.rejected()[0]!.triage?.dismissNote).toBe("reopened");
});

test("a dismiss failure leaves the group rejected and counts dismiss-error", async () => {
  const { w, poller, triage } = world({ dismissFalsePositives: true });
  w.verdict = FP;
  w.dismissResult = new Error("HTTP 403");
  w.setCs([cs(1)]);
  await poller.poll();
  expect(w.status()["dismiss-error"]).toBe(1);
  expect(triage.rejected()).toHaveLength(1);
  expect(w.state.get(`dismissed:${REPO}`)).toBeNull();
});

test("turning the opt-in on re-triages an earlier rejection once, without looping on errors", async () => {
  const { w, poller } = world();
  w.verdict = FP;
  w.setCs([cs(1)]);
  await poller.poll();
  expect(w.triaged).toHaveLength(1);
  expect(w.dismissed).toHaveLength(0);
  w.setConfig({ dismissFalsePositives: true });
  w.dismissResult = new Error("HTTP 403");
  await poller.poll();
  expect(w.triaged).toHaveLength(2);
  expect(w.status()["dismiss-error"]).toBe(1);
  await poller.poll();
  expect(w.triaged).toHaveLength(2);
});

test("turning the opt-in on dismisses an earlier false-positive rejection", async () => {
  const { w, poller } = world();
  w.verdict = FP;
  w.setCs([cs(1)]);
  await poller.poll();
  w.setConfig({ dismissFalsePositives: true });
  await poller.poll();
  expect(w.dismissed.map((d) => d.number)).toEqual([1]);
});
