import { afterEach, expect, test } from "bun:test";
import { config } from "../src/config";
import { countWorkingAgents, defaultQueueMaxWorking, hasStartRoom } from "../src/start-room";
import type { Session } from "../src/types";

const GIB = 1024 ** 3;
const s = (id: string, status: Session["status"], terminal = false) =>
  ({ id, status, terminal }) as Session;

afterEach(() => {
  config.queueMaxWorking = null;
});

test("the default takes the scarcer of cores and memory, never below two", () => {
  expect(defaultQueueMaxWorking({ cpus: 32, memTotalBytes: 62 * GIB })).toBe(5);
  expect(defaultQueueMaxWorking({ cpus: 12, memTotalBytes: 256 * GIB })).toBe(3);
  expect(defaultQueueMaxWorking({ cpus: 4, memTotalBytes: 8 * GIB })).toBe(2);
});

test("counts running, background-busy and working-while-blocked agents only", () => {
  const sessions = [
    s("run", "running"),
    s("idle", "idle"),
    s("done", "done"),
    s("blocked", "blocked"),
    s("bg", "idle"),
    s("wb", "blocked"),
    s("shell", "running", true),
    s("gone", "archived"),
  ];
  expect(countWorkingAgents(sessions, { bg: true, gone: true }, { wb: true })).toBe(3);
});

test("there is room below the limit, not at or above it", () => {
  const room = (n: number) =>
    hasStartRoom({
      store: { list: () => Array.from({ length: n }, (_, i) => s(`r${i}`, "running")) },
    });
  config.queueMaxWorking = 3;
  expect([room(2), room(3), room(4)]).toEqual([true, false, false]);
});
