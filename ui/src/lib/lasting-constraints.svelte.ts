import type { LastingConstraint } from "./types";
import { getLastingConstraints, removeLastingConstraint } from "./api";
import { setKey } from "./safe-keys";

/** Client cache of each session's lasting steers (#4590), keyed by session id. Loaded when a
 *  session's Chat opens and reloaded after this client's own lasting send or removal; there is no
 *  live event, so another tab's change shows on the next load. */
class LastingConstraintsStore {
  map = $state<Record<string, LastingConstraint[]>>({});

  forSession(id: string): LastingConstraint[] {
    return this.map[id] ?? [];
  }

  async load(id: string): Promise<void> {
    try {
      // Fetch first: reading `map` before the await would make a caller's $effect track it and
      // re-run on every load.
      const list = await getLastingConstraints(id);
      this.map = setKey(this.map, id, list);
    } catch {
      /* best-effort: the list stays as it was */
    }
  }

  /** Remove one; throws when the server refused, leaving the list untouched. */
  async remove(id: string, constraintId: string): Promise<void> {
    await removeLastingConstraint(id, constraintId);
    this.map = setKey(
      this.map,
      id,
      this.forSession(id).filter((c) => c.id !== constraintId),
    );
  }
}
export const lastingConstraints = new LastingConstraintsStore();
