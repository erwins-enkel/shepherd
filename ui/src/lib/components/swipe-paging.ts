import type { Attachment } from "svelte/attachments";
import { lockAxis, paneSwipeOutcome, resistOffset, PANE_SWIPE_THRESHOLD, type Axis } from "./swipe";

/**
 * Phone: a horizontal swipe pages between neighbours (leftward → next, rightward → previous),
 * like the Herd flow's stage columns. The root follows the finger (`onoffset`, rubber-banded,
 * signed px); a direction with nowhere to go follows heavily damped and never commits. A release
 * past the threshold (or a flick) calls `onprev` / `onnext`. Vertical drags and drags from text
 * fields or `[data-swipe-ignore]` stay native; a cancelled touch never commits.
 */
export function swipePaging(opts: {
  canPrev: () => boolean;
  canNext: () => boolean;
  onprev: () => void;
  onnext: () => void;
  onoffset: (px: number) => void;
}): Attachment<HTMLElement> {
  return (root) => {
    let startX = 0;
    let startY = 0;
    let armed = false;
    let axis: Axis = null;
    let locked = false;
    let dx = 0;
    let lastX = 0;
    let lastT = 0;
    let velocity = 0; // px/s, from the last two touchmove samples
    let past = false; // past the commit threshold (haptic tick once on crossing)
    const threshold = () => Math.min(PANE_SWIPE_THRESHOLD, root.clientWidth * 0.33);
    const canGo = (d: number) => (d > 0 ? opts.canPrev() : d < 0 && opts.canNext());

    const onStart = (e: TouchEvent) => {
      armed = false;
      if (e.touches.length !== 1) return;
      const t = e.target as Element | null;
      if (!t || t.closest("input, textarea, select, [contenteditable], [data-swipe-ignore]"))
        return;
      startX = lastX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      lastT = e.timeStamp;
      armed = true;
      axis = null;
      locked = false;
      dx = 0;
      velocity = 0;
      past = false;
    };
    const follow = () => {
      const open = canGo(dx);
      opts.onoffset(open ? resistOffset(dx) : resistOffset(dx, 0));
      const nowPast = open && Math.abs(dx) >= threshold();
      if (nowPast && !past) navigator.vibrate?.(8);
      past = nowPast;
    };
    const onMove = (e: TouchEvent) => {
      if (!armed || e.touches.length !== 1) return;
      const x = e.touches[0].clientX;
      dx = x - startX;
      if (e.timeStamp > lastT) velocity = ((x - lastX) / (e.timeStamp - lastT)) * 1000;
      lastX = x;
      lastT = e.timeStamp;
      if (!locked) {
        if (axis === null) axis = lockAxis(dx, e.touches[0].clientY - startY);
        if (axis === null) return; // still within slop
        if (axis !== "x") {
          armed = false; // vertical scroll: not ours
          return;
        }
        locked = true;
      }
      e.preventDefault();
      follow();
    };
    const settle = (e: TouchEvent) => {
      // a finger that paused before lifting isn't flicking: drop the stale velocity
      if (e.timeStamp - lastT > 100) velocity = 0;
      const outcome = paneSwipeOutcome(dx, velocity, threshold(), opts.canPrev(), opts.canNext());
      opts.onoffset(0);
      if (e.type === "touchcancel") return;
      if (outcome === "back") opts.onprev();
      else if (outcome === "next") opts.onnext();
    };
    const onEnd = (e: TouchEvent) => {
      if (locked) settle(e);
      armed = false;
      locked = false;
    };
    root.addEventListener("touchstart", onStart, { passive: true });
    root.addEventListener("touchmove", onMove, { passive: false, capture: true });
    root.addEventListener("touchend", onEnd);
    root.addEventListener("touchcancel", onEnd);
    return () => {
      root.removeEventListener("touchstart", onStart);
      root.removeEventListener("touchmove", onMove, { capture: true });
      root.removeEventListener("touchend", onEnd);
      root.removeEventListener("touchcancel", onEnd);
      opts.onoffset(0);
    };
  };
}
