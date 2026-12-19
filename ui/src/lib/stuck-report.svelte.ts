import type { StuckReport } from "./types";
import { getStuckReport, runStuckReport } from "./api";

/** Client state of the stuck report (#4600): the latest stored report and whether a run is in
 *  flight. The Usage → Needs you lens loads it on open; the `stuck:report` WS event (applied in
 *  store.svelte.ts) keeps it live — a finished run re-GETs the report on every client. */
class StuckReportStore {
  running = $state(false);
  report = $state<StuckReport | null>(null);
  /** A GET has succeeded at least once. */
  loaded = $state(false);
  loadError = $state(false);
  runError = $state(false);

  async load() {
    this.loadError = false;
    try {
      const snap = await getStuckReport();
      this.running = snap.running;
      this.report = snap.report;
      this.loaded = true;
    } catch {
      this.loadError = true;
    }
  }

  async run() {
    this.runError = false;
    this.running = true;
    try {
      await runStuckReport();
    } catch {
      this.running = false;
      this.runError = true;
    }
  }

  /** The WS frame is a status signal (the report body is full-scope, the stream is not): a finished
   *  run re-fetches the stored report. */
  apply(d: { running: true } | { running: false; id: string; status: StuckReport["status"] }) {
    this.running = d.running;
    if (!d.running) void this.load();
  }
}

export const stuckReport = new StuckReportStore();
