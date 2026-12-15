import { getContext } from "svelte";
import {
  getBuildQueue,
  getPlanGates,
  getPlanGatesInflight,
  getRepoConfigProject,
  type PlanOwner,
} from "./api";
import { PlanGateStore, SpawnNoticeStore } from "./reviews.svelte";
import type { BuildQueue, WsEvent } from "./types";

/** Lifetime is one selection on one connection. Local components have no such context. */
export function remotePlanContext() {
  return getContext<() => RemotePlan | undefined>(RemotePlan)?.();
}

export class RemotePlan implements PlanOwner {
  readonly gates = new PlanGateStore();
  readonly notices = new SpawnNoticeStore();
  queue = $state.raw<BuildQueue | null>(null);
  queueEnabled = $state(false);
  planState = $state<"loading" | "ready" | "failed">("loading");
  queueFailed = $state(false);
  invalid = $state<"owner" | "unavailable" | null>(null);
  private pending: WsEvent[] = [];

  constructor(
    readonly host: string,
    readonly id: string,
  ) {}

  invalidate = (reason: "owner" | "unavailable") => {
    this.invalid = reason;
  };

  acceptQueue = (queue: BuildQueue) => {
    if (queue.sessionId === this.id) {
      this.queue = queue;
      this.queueFailed = false;
    }
  };

  async load(slug?: string) {
    void getBuildQueue(this.id, this)
      .then((queue) => {
        if (queue.sessionId !== this.id) throw new Error("queue session mismatch");
        if (this.queue) return;
        this.queue = queue;
        if (!queue.steps.length && slug) {
          void getRepoConfigProject(slug)
            .then((project) => {
              this.queueEnabled = !!project.machines.find((m) => m.instanceId === this.host)?.config
                ?.buildQueueEnabled;
            })
            .catch(() => {});
        }
      })
      .catch(() => {
        this.queueFailed = !this.queue;
      });
    try {
      const [map, runs] = await Promise.all([
        getPlanGates(this.host),
        getPlanGatesInflight(this.host),
      ]);
      const gate = map[this.id];
      if (gate && gate.sessionId !== this.id) throw new Error("plan session mismatch");
      this.gates.bootstrap(
        gate ? { [this.id]: gate } : {},
        runs.filter((r) => r.id === this.id),
      );
      this.planState = "ready";
      for (const event of this.pending) this.apply(event);
    } catch {
      this.planState = "failed";
    } finally {
      this.pending = [];
    }
  }

  apply(event: WsEvent) {
    const data = event.data as { host?: { instanceId?: string }; id?: string };
    if (data?.host?.instanceId !== this.host || data.id !== this.id) return;
    if (event.event === "queue:update") {
      return this.acceptQueue(event.data);
    }
    if (this.planState === "loading") {
      this.pending.push(event);
      return;
    }
    switch (event.event) {
      case "session:plangate":
        if (event.data.gate?.sessionId === this.id) this.gates.apply(this.id, event.data.gate);
        break;
      case "session:plangate-reviewing":
        this.gates.applyReviewing(this.id, event.data.reviewing, event.data.env);
        if (!event.data.reviewing) this.gates.held.set(this.id, false);
        break;
      case "session:review-held":
        if (event.data.kind === "plangate") this.gates.held.set(this.id, event.data.held);
        break;
      case "session:plangate-activity":
        this.gates.setActivity(this.id, event.data.summary);
        break;
      case "session:spawn-notices":
        this.notices.apply(this.id, event.data.notices ?? []);
    }
  }
}
