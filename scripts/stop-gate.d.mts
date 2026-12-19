// Types for the node-run stop-gate hook (scripts/stop-gate.mjs, #4583). The hook stays plain .mjs
// so it runs under the node binary the sandbox membrane already binds; this declaration only
// exists so the TypeScript test (test/stop-gate-script.test.ts) can import it.

export const DEADLINE_MS: number;
export const TAIL_MAX_CHARS: number;
export const TAIL_MAX_LINES: number;

export function tailOf(text: string): string;

export function optionsFrom(argv: readonly string[]): { deadlineMs: number; runner: string };

export function main(
  argv?: string[],
  env?: Record<string, string | undefined>,
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean },
  stderr?: { write(s: string): unknown },
): Promise<number>;
