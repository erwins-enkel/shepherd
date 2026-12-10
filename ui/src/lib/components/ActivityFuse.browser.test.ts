import { describe, it, expect, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import "../../app.css";
import ActivityFuse from "./ActivityFuse.svelte";
import { SWEEP_BASE_MS, type FuseState } from "#lib/fuse.js";

const state = (p: Partial<FuseState> = {}): FuseState => ({
  tone: "active",
  level: 0.8,
  intensity: 0.85,
  recent: 2,
  sweepMs: 1_400,
  ...p,
});
const beam = (root: HTMLElement) => root.querySelector<HTMLElement>(".beam")!;

describe("ActivityFuse scanner", () => {
  afterEach(() => document.documentElement.removeAttribute("data-motion"));

  it("sweeps at the tempo of recent tool calls via the playback rate", async () => {
    document.documentElement.dataset.motion = "full";
    const { container } = await render(ActivityFuse, { fuse: state() });
    const [anim] = beam(container).getAnimations();
    expect(anim).toBeDefined();
    await anim.ready;
    expect(anim.playbackRate).toBeCloseTo(SWEEP_BASE_MS / 1_400);
  });

  it("rests at the burning end when motion-settle cancels the sweep", async () => {
    document.documentElement.dataset.motion = "full";
    const host = document.createElement("div");
    host.style.cssText = "width: 40px; height: 3px";
    document.body.append(host);
    const { container } = await render(ActivityFuse, {
      target: host,
      props: { fuse: state({ level: 0.8 }) },
    });
    const el = beam(container);
    el.getAnimations().forEach((a) => a.cancel());
    // 40px track × 0.8 = 32px fill; the 14px band's start sits 18px in, at the tip
    expect(new DOMMatrix(getComputedStyle(el).transform).m41).toBeCloseTo(18);
    host.remove();
  });

  it("stands still once the fuse is empty", async () => {
    document.documentElement.dataset.motion = "full";
    const { container } = await render(ActivityFuse, {
      fuse: state({ tone: "empty", level: 0, sweepMs: 0 }),
    });
    expect(beam(container).getAnimations()).toHaveLength(0);
  });

  it("does not run under reduced motion", async () => {
    document.documentElement.dataset.motion = "reduced";
    const { container } = await render(ActivityFuse, { fuse: state() });
    expect(beam(container).getAnimations()).toHaveLength(0);
    expect(getComputedStyle(container.querySelector(".scan")!).display).toBe("none");
  });
});
