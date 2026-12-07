import { m } from "#lib/paraglide/messages.js";
import { importEpic } from "#lib/api.js";
import { toasts } from "#lib/toasts.svelte.js";

/** Import a markdown epic's structure as native sub-issues and links — the epic menu's and a
 *  nested epic's child-menu action. Import answers 200 even when some links couldn't be written:
 *  those land in `unresolved`. A failure is a toast; the menu has closed by then. */
export function importEpicStructure(repoPath: string, parent: number): void {
  const fail = (text: string) => toasts.info(text, { alert: true, key: "epic-import-fail" });
  importEpic(repoPath, parent)
    .then((r) => {
      if (r.unresolved.length > 0)
        fail(m.epic_import_unresolved({ issues: r.unresolved.map((n) => `#${n}`).join(", ") }));
    })
    .catch(() => fail(m.epic_import_failed()));
}
