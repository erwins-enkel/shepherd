// Answers an open terminal prompt (a menu or a (y/n) line) by typing one of its options (#4782).
//
// The caller names the prompt and the option, never keys. Right before the write the pane must still
// show that very prompt, waiting for its answer; otherwise nothing is typed. Afterwards the pane is
// watched until the prompt is gone. There is no automatic retry.

import type { BlockPrompt, BlockReason } from "./blocked";

export interface PromptAnswerDeps {
  /** The prompt the session's announced block asks (poller.currentPrompt). */
  currentPrompt: (id: string) => (BlockPrompt & Pick<BlockReason, "shape" | "options">) | null;
  /** A fresh read still shows it, waiting (poller.promptOpen). Rejects when the pane is unreadable. */
  promptOpen: (id: string, promptId: string) => Promise<boolean>;
  /** A fresh read still shows its question (poller.promptAsked). Rejects like `promptOpen`. */
  promptAsked: (id: string, text: string[]) => Promise<boolean>;
  /** The id is used up (poller.settlePrompt). */
  settlePrompt: (id: string, promptId: string, gone: boolean) => void;
  /** SessionService.typeKeys — resolves to how many writes were sent. */
  typeKeys: (
    id: string,
    writes: string[],
    gapMs: number,
    stillValid: () => Promise<boolean>,
  ) => Promise<number>;
  /** How often, and how long, the pane is read for the prompt to go away. */
  checkMs?: number;
  goneTimeoutMs?: number;
}

/** `answered`: the prompt went away. `unverified`: the option was typed, but the pane still asks. */
export type PromptAnswerResult = "answered" | "unverified";

/** `terminal_unreachable`: the pane couldn't be read, or the write failed. Nothing was typed on any
 *  other refusal. */
export type PromptAnswerOutcome =
  | { ok: true; result: PromptAnswerResult }
  | { ok: false; status: 400; error: "option_not_offered" }
  | {
      ok: false;
      status: 409;
      error: "prompt_not_open" | "prompt_in_flight" | "terminal_unreachable";
    };

const refused = (
  error: "prompt_not_open" | "prompt_in_flight" | "terminal_unreachable",
): PromptAnswerOutcome => ({ ok: false, status: 409, error });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class PromptAnswerService {
  #inflight = new Set<string>();

  constructor(private deps: PromptAnswerDeps) {}

  async answer(id: string, promptId: string, optionIndex: number): Promise<PromptAnswerOutcome> {
    if (this.#inflight.has(id)) return logged(id, refused("prompt_in_flight"));
    this.#inflight.add(id);
    try {
      return logged(id, await this.#answer(id, promptId, optionIndex));
    } finally {
      this.#inflight.delete(id);
    }
  }

  async #answer(id: string, promptId: string, optionIndex: number): Promise<PromptAnswerOutcome> {
    const prompt = this.deps.currentPrompt(id);
    if (prompt?.id !== promptId) return refused("prompt_not_open");
    const option = prompt.answerable ? prompt.options[optionIndex] : undefined;
    if (!option) return { ok: false, status: 400, error: "option_not_offered" };

    let changed = false;
    // Measured on Claude Code: a menu selects on the digit alone, and an Enter would confirm
    // whatever comes next. A (y/n) prompt reads a line.
    const keys = prompt.shape === "menu" ? option.send : `${option.send}\r`;
    let checked = false;
    const sent = await this.deps.typeKeys(id, [keys], 0, async () => {
      checked = await this.deps.promptOpen(id, promptId);
      changed = !checked;
      return checked;
    });
    if (sent === 0) {
      if (changed) return refused("prompt_not_open");
      // A failed write may have reached the pane, so its prompt id must not be good for another.
      if (checked) this.deps.settlePrompt(id, promptId, false);
      return refused("terminal_unreachable");
    }
    const gone = await this.#gone(id, prompt.text);
    this.deps.settlePrompt(id, promptId, gone);
    return { ok: true, result: gone ? "answered" : "unverified" };
  }

  /** Two reads in a row without the question: a single one may have caught the pane mid-repaint. */
  async #gone(id: string, text: string[]): Promise<boolean> {
    const deadline = Date.now() + (this.deps.goneTimeoutMs ?? 3000);
    let missing = 0;
    while (Date.now() < deadline) {
      await sleep(this.deps.checkMs ?? 250);
      // An unreadable pane proves nothing.
      const asked = await this.deps.promptAsked(id, text).catch(() => true);
      missing = asked ? 0 : missing + 1;
      if (missing === 2) return true;
    }
    return false;
  }
}

/** Ids and the outcome only: what a prompt asks and offers never reaches the log. */
function logged(id: string, out: PromptAnswerOutcome): PromptAnswerOutcome {
  const line = `[prompt] answer session=${id} outcome=${out.ok ? out.result : out.error}`;
  if (out.ok && out.result === "answered") console.info(line);
  else console.warn(line);
  return out;
}
