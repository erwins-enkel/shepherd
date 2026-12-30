import { afterEach, expect, it, vi } from "vitest";
import { setPrDraftState } from "./api";
import { m } from "./paraglide/messages";

afterEach(() => vi.unstubAllGlobals());

it("explains a host without draft state in the operator's language", async () => {
  const body = JSON.stringify({ error: "raw server text", code: "drafts_unsupported" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status: 409 })),
  );
  await expect(setPrDraftState("s1", true)).rejects.toThrow(m.prbadge_drafts_need_approvals_gate());
});
