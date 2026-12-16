import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrowserCommandContext } from "vitest/node";
import type { PlanGate, Session } from "../src/lib/types";

declare module "vitest/browser" {
  interface BrowserCommands {
    startPlanFormServer(session: Session, gate: PlanGate): Promise<string>;
  }
}

/** A loopback old/current-server fixture for the planning form browser regression. Keep the
 * approval, phase and queue on the server so rereading them observes actual HTTP side effects. */
export async function startPlanFormServer(
  { page }: BrowserCommandContext,
  session: Session,
  gate: PlanGate,
): Promise<string> {
  const path = `/api/sessions/${session.id}`;
  const queue = {
    sessionId: session.id,
    approved: false,
    steps: [{ id: "step", title: "Build", status: "pending" }],
  };
  const writes: { url: string; body: unknown }[] = [];
  const server = createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", new URL(page.url()).origin);
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    const url = req.url ?? "";
    if (req.method === "GET") {
      const reads: Record<string, unknown> = {
        "/api/sessions": [session],
        "/api/plan-gates": { [session.id]: gate },
        [path + "/queue"]: queue,
        "/fixture/writes": writes,
      };
      res.writeHead(url in reads ? 200 : 404).end(JSON.stringify(reads[url]));
      return;
    }
    if (url === "/fixture/stop") {
      res.end("{}");
      server.close();
      return;
    }
    if (url === "/fixture/approve") {
      gate.approved = true;
      gate.decision = "approved";
    } else {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      writes.push({ url, body: body ? JSON.parse(body) : undefined });
      // handleSessionReply on an approved interactive code task releases execution and
      // approves its pending build queue when buildQueueEnabled is set.
      if (gate.approved && [path + "/go", path + "/reply", path + "/queue/approve"].includes(url)) {
        session.planPhase = "executing";
        queue.approved = true;
      }
    }
    res.end(JSON.stringify({ ok: true, delivered: true }));
  });
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", ready);
  });
  server.unref();
  page.once("close", () => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
