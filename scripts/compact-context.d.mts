// Types for the node-run compact-context hook (scripts/compact-context.mjs, #4590). The hook stays
// plain .mjs so it runs under the node binary the sandbox membrane already binds; this declaration
// only exists so the TypeScript test (test/compact-context-hook.test.ts) can import it.

export function hookOutput(additionalContext: unknown): string;

export function main(
  env?: Record<string, string | undefined>,
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean },
): Promise<string>;
