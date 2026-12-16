import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { AgentProvider, PlanGate } from "./types";
import type { VisualBlock } from "./visual-blocks";

export interface PlanReviewIdentity {
  runId: string | null;
  windowId: number | null;
  questionBlockId?: string;
  reworkDelivered?: boolean;
}

export interface PlanReviewSnapshot {
  identity: PlanReviewIdentity;
  priorRunId: string | null;
  blocks: VisualBlock[];
}

export function bindPlanForms(
  sessionId: string,
  windowId: number | null,
  planHash: string,
  blocks: VisualBlock[],
  answered: string[] = [],
  reviewerRun?: string,
) {
  const keys = new Map<string, string>();
  const bound = blocks.map((block) => {
    if (block.type !== "question-form") return block;
    const questions = block.questions.map(({ id, kind, prompt, options }) => [
      id,
      kind,
      prompt,
      options ?? [],
    ]);
    const content = JSON.stringify([
      sessionId,
      windowId,
      planHash,
      block.id,
      questions,
      reviewerRun ?? null,
    ]);
    const id = "pq1-" + createHash("sha256").update(content).digest("hex").slice(0, 60);
    for (const q of block.questions) keys.set(`${block.id} ${q.id}`, `${id} ${q.id}`);
    return { ...block, id };
  });
  return { blocks: bound, answeredQuestionKeys: answered.flatMap((k) => keys.get(k) ?? []) };
}

export interface PlanFormClarification {
  blockId: string;
  questionId: string;
  question: string;
  answer: string;
}

export interface PlanDecisionDelivery {
  id: string;
  runId: string;
  sessionId: string;
  windowId: number;
  threadId: string;
  provider: AgentProvider;
  planHash: string;
  round: number;
  text: string;
  answerKey: string;
  state: "pending" | "manual" | "started" | "received" | "superseded";
  since: number;
  nextAttempt: number;
}

export class PlanDecisionStore {
  constructor(private db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS plan_form_clarifications (
        sessionId TEXT NOT NULL, windowId INTEGER NOT NULL REFERENCES plan_windows(id) ON DELETE CASCADE,
        blockId TEXT NOT NULL, questionId TEXT NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL,
        ts INTEGER NOT NULL, PRIMARY KEY (sessionId, windowId, blockId, questionId)
      );
      CREATE TABLE IF NOT EXISTS plan_decision_deliveries (
        id TEXT PRIMARY KEY, runId TEXT NOT NULL UNIQUE, sessionId TEXT NOT NULL,
        windowId INTEGER NOT NULL REFERENCES plan_windows(id) ON DELETE CASCADE, threadId TEXT NOT NULL, provider TEXT NOT NULL,
        planHash TEXT NOT NULL, round INTEGER NOT NULL, text TEXT NOT NULL, answerKey TEXT NOT NULL,state TEXT NOT NULL,
        since INTEGER NOT NULL, nextAttempt INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS plan_delivery_state ON plan_decision_deliveries(state,nextAttempt);
    `);
  }

  transaction<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }

  saveAnswers(sessionId: string, windowId: number, answers: PlanFormClarification[], ts: number) {
    const insert = this.db.query(`INSERT INTO plan_form_clarifications
      (sessionId,windowId,blockId,questionId,question,answer,ts) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(sessionId,windowId,blockId,questionId) DO UPDATE SET
      answer=excluded.answer, question=excluded.question, ts=excluded.ts WHERE answer<>excluded.answer`);
    for (const a of answers)
      insert.run(sessionId, windowId, a.blockId, a.questionId, a.question, a.answer, ts);
  }

  clarifications(sessionId: string, windowId: number, cutoff: number) {
    return this.db
      .query(
        `SELECT question,answer,ts FROM plan_form_clarifications
      WHERE sessionId=? AND windowId=? AND ts<=? ORDER BY ts, rowid`,
      )
      .all(sessionId, windowId, cutoff) as { question: string; answer: string; ts: number }[];
  }

  insert(d: PlanDecisionDelivery) {
    this.db.run(
      `INSERT INTO plan_decision_deliveries
      (id,runId,sessionId,windowId,threadId,provider,planHash,round,text,answerKey,state,since) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        d.id,
        d.runId,
        d.sessionId,
        d.windowId,
        d.threadId,
        d.provider,
        d.planHash,
        d.round,
        d.text,
        d.answerKey,
        d.state,
        d.since,
      ],
    );
  }

  forRun(runId: string) {
    return this.db
      .query("SELECT * FROM plan_decision_deliveries WHERE runId=?")
      .get(runId) as PlanDecisionDelivery | null;
  }

  due(now: number) {
    return this.db
      .query(
        "SELECT * FROM plan_decision_deliveries WHERE state IN ('pending','started','manual') AND nextAttempt<=?",
      )
      .all(now) as PlanDecisionDelivery[];
  }

  change(
    d: PlanDecisionDelivery,
    state: PlanDecisionDelivery["state"],
    since: number,
    nextAttempt = 0,
  ) {
    return (
      this.db
        .query(
          "UPDATE plan_decision_deliveries SET state=?,since=?,nextAttempt=? WHERE id=? AND state=? AND since=?",
        )
        .run(state, since, nextAttempt, d.id, d.state, d.since).changes === 1
    );
  }

  alreadyPublished(runId: string): boolean {
    return !!this.db
      .query("SELECT 1 FROM reviewer_spawns WHERE reviewerSessionId=? AND planQuestionApplied=1")
      .get(runId);
  }

  published(runId: string, putGate: () => void) {
    return this.transaction(() => {
      if (
        !this.db
          .query(
            "UPDATE reviewer_spawns SET planQuestionApplied=1 WHERE reviewerSessionId=? AND planQuestionApplied=0",
          )
          .run(runId).changes
      )
        return false;
      putGate();
      return true;
    });
  }

  view(gate: PlanGate) {
    const identity = gate.reviewIdentity;
    if (
      !identity?.questionBlockId ||
      !identity.runId ||
      gate.approved ||
      gate.dismissed ||
      identity.reworkDelivered
    )
      return;
    const job = this.db
      .query(
        `SELECT d.* FROM plan_decision_deliveries d
      JOIN plan_windows w ON w.id=d.windowId AND w.endedAt IS NULL
      JOIN sessions s ON s.id=d.sessionId AND s.planPhase='planning' AND s.status<>'archived'
      WHERE d.runId=? AND d.provider=COALESCE(s.agentProvider,'claude')
      AND d.threadId=CASE d.provider WHEN 'codex' THEN s.providerSessionId ELSE s.claudeSessionId END`,
      )
      .get(identity.runId) as PlanDecisionDelivery | null;
    if (
      !job ||
      job.round !== gate.round ||
      job.planHash !== gate.planHash ||
      job.windowId !== identity.windowId
    )
      return;
    if (job.state === "manual")
      gate.manualDelivery = { id: job.id, threadId: job.threadId, text: job.text };
    if (job.state === "started")
      gate.decisionDelivery = { id: job.id, threadId: job.threadId, status: "uncertain" };
  }
}
