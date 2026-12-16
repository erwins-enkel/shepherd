import { createHash, randomUUID } from "node:crypto";
import type { SessionStore } from "./store";
import type { Session, PlanGate } from "./types";
import {
  planAnswerSteerText,
  planSteerText,
  resolvePlanAnswers,
  type RawAnswer,
  type ResolvedAnswer,
} from "./plan-answers";
import type { PlanDecisionDelivery, PlanDecisionStore } from "./plan-decision-store";
import { isArgvTooLarge } from "./argv-limit";

type AnswerResult = {
  status: number;
  body: { ok?: boolean; delivered?: boolean; deliveryPending?: boolean; error?: string };
};
type GateStore = Pick<SessionStore, "get" | "putPlanGate" | "getPlanGate"> &
  Partial<Pick<SessionStore, "getPlanWindow" | "planDecisions">>;

export interface PlanDeliveryTransport {
  deliver(
    sessionId: string,
    threadId: string,
    text: string,
    callbacks: { isCurrent: () => boolean; begin: () => boolean },
  ): Promise<"manual" | "started" | "stale" | "retry" | "uncertain">;
  prepareText(sessionId: string, text: string): string;
  ended(sessionId: string, threadId: string): Promise<boolean>;
  received(session: Session, threadId: string, text: string, since: number): Promise<boolean>;
}

function error(status: number, message: string): AnswerResult {
  return { status, body: { error: message } };
}
function threadOf(s: Session) {
  return (s.agentProvider === "codex" ? s.providerSessionId : s.claudeSessionId) || "";
}

function clarification(a: ResolvedAnswer) {
  const options = a.options?.map((o, i) => `Option ${i + 1}: ${o}`).join("\n");
  const answer =
    a.kind === "freeform"
      ? a.text!
      : a.selected.map((label, i) => `Option ${a.indices![i]! + 1}: ${label}`).join(", ") ||
        "(none selected)";
  return {
    blockId: a.blockId,
    questionId: a.questionId,
    question: [a.prompt, options].filter(Boolean).join("\n"),
    answer,
  };
}

export class PlanDeliveries {
  private active = new Set<string>();
  constructor(
    private store: GateStore,
    private transport: PlanDeliveryTransport | undefined,
    private reply: (id: string, text: string) => Promise<boolean>,
    private notify: (id: string, gate: PlanGate) => void,
    private now: () => number = Date.now,
    private waitForCapacity?: (session: Session, gate: PlanGate) => Promise<boolean>,
    private onReworkReceived?: (session: Session) => void,
  ) {}

  async answerQuestions(s: Session, raw: RawAnswer[]): Promise<AnswerResult> {
    const db = this.store.planDecisions;
    if (!db) return error(409, "Plan form is no longer active");
    const recorded = db.transaction(() => this.recordAnswers(s.id, raw, db));
    if ("status" in recorded) return recorded;
    this.changed(s.id);
    const { message, job } = recorded;
    if (!job)
      return { status: 200, body: { ok: true, delivered: await this.reply(s.id, message) } };
    await this.drive(job);
    const updated = db.forRun(job.runId);
    const delivered = updated?.state === "received";
    if (!delivered && !this.deliveryPending(updated))
      return error(409, "This delivery is no longer active. Review the plan again.");
    return {
      status: 200,
      body: { ok: true, delivered, deliveryPending: !delivered },
    };
  }

  /** Read the displayed question version and resolve its answers inside the writer transaction. */
  private currentForm(id: string, raw: RawAnswer[]) {
    const session = this.store.get(id);
    const gate = this.store.getPlanGate(id);
    const window = this.store.getPlanWindow?.(id);
    const blocks = gate?.blocks ?? [];
    const ids = new Set(blocks.filter((b) => b.type === "question-form").map((b) => b.id));
    if (!gate || !ids.size) return error(409, "no plan questions");
    if (
      session?.planPhase !== "planning" ||
      session.status === "archived" ||
      !window ||
      window.endedAt !== null ||
      gate.reviewIdentity?.windowId !== window.id
    )
      return error(409, "Plan form is no longer active");
    if (raw.some((a) => !ids.has(a.blockId))) return error(409, "Plan form changed; reopen it");
    const answers = resolvePlanAnswers(blocks, raw, true);
    const keys = answers.map((a) => a.blockId + " " + a.questionId);
    if (!keys.length || new Set(keys).size !== keys.length)
      return error(400, "No unambiguous answers resolved");
    return { session, gate, windowId: window.id, answers, keys };
  }

  private recordAnswers(id: string, raw: RawAnswer[], db: PlanDecisionStore) {
    const form = this.currentForm(id, raw);
    if ("status" in form) return form;
    const { session, gate, windowId, answers, keys } = form;
    const reviewQuestion = gate.reviewIdentity?.questionBlockId;
    const combined = !!reviewQuestion && answers.some((a) => a.blockId === reviewQuestion);
    const pairs = answers.map(clarification);
    const answerKey = createHash("sha256").update(JSON.stringify(pairs)).digest("hex");
    const runId = gate.reviewIdentity?.runId;
    const existing = combined && runId ? db.forRun(runId) : null;
    if (existing) {
      if (existing.answerKey !== answerKey) return error(409, "This decision was already answered");
      if (existing.state === "received")
        return { status: 200, body: { ok: true, delivered: true } };
      return { message: existing.text, job: existing };
    }

    const ts = this.now();
    const message = planAnswerSteerText(answers);
    let job: PlanDecisionDelivery | null = null;
    if (combined) {
      if (!runId || !this.transport || !threadOf(session))
        return error(409, "Planner thread unavailable");
      const deliveryId = randomUUID();
      job = {
        id: deliveryId,
        sessionId: id,
        threadId: threadOf(session),
        provider: session.agentProvider ?? "claude",
        windowId,
        runId,
        planHash: gate.planHash,
        round: gate.round,
        answerKey,
        state: "pending",
        since: ts,
        nextAttempt: 0,
        text: this.transport.prepareText(
          id,
          message + "\n\nDelivery ID: " + deliveryId + "\n\n" + planSteerText(gate.findings),
        ),
      };
      db.insert(job);
    }
    db.saveAnswers(id, windowId, pairs, ts);
    gate.answeredQuestionKeys = [...new Set([...(gate.answeredQuestionKeys ?? []), ...keys])];
    this.store.putPlanGate(gate);
    return { message, job };
  }

  private changed(id: string) {
    const gate = this.store.getPlanGate(id);
    if (gate) this.notify(id, gate);
  }

  waitingForDecision(s: Session, gate: PlanGate | null): boolean {
    const identity = gate?.reviewIdentity;
    if (
      !gate ||
      !identity?.questionBlockId ||
      identity.reworkDelivered ||
      gate.dismissed ||
      s.planPhase !== "planning"
    )
      return false;
    const job = identity.runId && this.store.planDecisions?.forRun(identity.runId);
    if (job) return this.deliveryPending(job, gate);
    // The operator has not submitted this window's question yet.
    return this.store.getPlanWindow?.(s.id)?.id === identity.windowId;
  }

  private deliveryPending(job: PlanDecisionDelivery | null, gate?: PlanGate) {
    return (
      !!job &&
      job.state !== "superseded" &&
      job.state !== "received" &&
      !!this.currentSession(job, gate)
    );
  }

  private currentSession(
    d: PlanDecisionDelivery,
    g = this.store.getPlanGate(d.sessionId),
  ): Session | null {
    const s = this.store.get(d.sessionId);
    const w = this.store.getPlanWindow?.(d.sessionId);
    const matches =
      s?.planPhase === "planning" &&
      s.status !== "archived" &&
      (s.agentProvider ?? "claude") === d.provider &&
      threadOf(s) === d.threadId &&
      w?.id === d.windowId &&
      w.endedAt === null &&
      g?.reviewIdentity?.runId === d.runId &&
      g.reviewIdentity.windowId === d.windowId &&
      !!g.reviewIdentity.questionBlockId &&
      !g.dismissed &&
      !g.approved &&
      g.planHash === d.planHash &&
      g.round === d.round &&
      !g.reviewIdentity.reworkDelivered;
    return matches ? s : null;
  }

  private receive(d: PlanDecisionDelivery, db: PlanDecisionStore, requireCurrent = false) {
    const accepted = db.transaction(() => {
      const current = this.currentSession(d);
      if (requireCurrent && !current) return false;
      if (!db.change(d, "received", this.now())) return false;
      if (current) {
        const g = this.store.getPlanGate(d.sessionId)!;
        g.round++;
        g.finalRoundPending = g.round >= g.cap;
        g.reviewIdentity!.reworkDelivered = true;
        this.store.putPlanGate(g);
      }
      return { current };
    });
    if (!accepted) return false;
    this.changed(d.sessionId);
    if (accepted.current) this.onReworkReceived?.(accepted.current);
    return true;
  }

  async drive(d: PlanDecisionDelivery, capacityWake = false) {
    if (
      this.active.has(d.id) ||
      (d.nextAttempt > this.now() && !(capacityWake && d.state === "pending"))
    )
      return;
    this.active.add(d.id);
    try {
      await this.driveNow(d);
    } finally {
      this.active.delete(d.id);
    }
  }

  private async driveNow(d: PlanDecisionDelivery) {
    const db = this.store.planDecisions;
    const transport = this.transport;
    if (!db || !transport) return;
    const live = db.forRun(d.runId);
    if (
      !live ||
      live.state !== d.state ||
      live.since !== d.since ||
      live.nextAttempt !== d.nextAttempt
    )
      return;
    if (d.state === "received" || d.state === "superseded") return;
    const session = this.currentSession(d);
    if (!session) {
      db.change(d, "superseded", this.now());
    } else if (d.state === "pending") {
      await this.deliverPending(d, db, transport);
    } else {
      await this.checkReceipt(session, d, db, transport);
    }
  }

  private async checkReceipt(
    session: Session,
    d: PlanDecisionDelivery,
    db: PlanDecisionStore,
    transport: PlanDeliveryTransport,
  ) {
    const now = this.now();
    const delay = Math.min(300_000, Math.max(5_000, Math.floor((now - d.since) / 2)));
    if (!db.change(d, d.state, d.since, now + delay)) return;
    if (await transport.received(session, d.threadId, d.text, d.since)) this.receive(d, db);
  }

  private async deliverPending(
    d: PlanDecisionDelivery,
    db: PlanDecisionStore,
    transport: PlanDeliveryTransport,
  ) {
    let claimed: PlanDecisionDelivery | null = null;
    const begin = () =>
      db.transaction(() => {
        const now = this.now();
        if (!this.currentSession(d) || !db.change(d, "started", now)) return false;
        claimed = { ...d, state: "started", since: now };
        return true;
      });
    let result: Awaited<ReturnType<PlanDeliveryTransport["deliver"]>>;
    try {
      result = await transport.deliver(d.sessionId, d.threadId, d.text, {
        isCurrent: () => !!this.currentSession(d),
        begin,
      });
    } catch (err) {
      if (!isArgvTooLarge(err)) {
        console.warn(
          "[plan-gate] decision delivery failed before acknowledgement",
          d.id,
          err instanceof Error ? err.name : "error",
        );
        result = claimed ? "uncertain" : "manual";
      } else result = "manual";
    }
    await this.settleAttempt(d, db, claimed, result);
    this.changed(d.sessionId);
  }

  private async settleAttempt(
    d: PlanDecisionDelivery,
    db: PlanDecisionStore,
    claimed: PlanDecisionDelivery | null,
    result: Awaited<ReturnType<PlanDeliveryTransport["deliver"]>>,
  ) {
    const attempt = claimed ?? d;
    if (result === "manual")
      db.change(attempt, this.currentSession(d) ? "manual" : "superseded", this.now());
    if (result === "stale" && !claimed) db.change(d, "superseded", this.now());
    if (result === "retry" && !claimed && db.change(d, "pending", d.since, this.now() + 5000)) {
      const session = this.store.get(d.sessionId);
      const gate = this.store.getPlanGate(d.sessionId);
      if (session && gate && this.currentSession(d)) await this.waitForCapacity?.(session, gate);
    }
  }

  async tick() {
    for (const d of this.store.planDecisions?.due(this.now()) ?? []) await this.drive(d);
  }

  async resolveDelivery(s: Session, id: string, action: "confirm" | "retry") {
    const db = this.store.planDecisions;
    const runId = this.store.getPlanGate(s.id)?.reviewIdentity?.runId;
    const d = runId && db?.forRun(runId);
    if (!d || d.id !== id || !db || !this.currentSession(d)) return false;
    if (action === "confirm" && (d.state === "manual" || d.state === "started"))
      return this.receive(d, db, true);
    if (d.state !== "started" || this.active.has(d.id)) return false;
    if (!this.transport || !(await this.transport.ended(s.id, d.threadId))) return false;
    if (await this.transport.received(s, d.threadId, d.text, d.since))
      return this.receive(d, db, true);
    if (!this.currentSession(d) || !db.change(d, "pending", this.now())) return false;
    await this.drive(db.forRun(runId)!);
    return true;
  }
}
