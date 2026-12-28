import { GithubForge } from "../../src/forge/github";

/** A real GithubForge on a fake `gh` where another repository's PR #99 is already open from
 *  `branch`. `gh pr create` opens #41 from the repo itself, listed behind it. */
export function foreignPrForge(branch: string) {
  let created = 0;
  const row = (number: number, isCrossRepository: boolean) => ({
    number,
    url: `https://host/pr/${number}`,
    title: "t",
    state: "OPEN",
    headRefName: branch,
    isCrossRepository,
  });
  const forge = new GithubForge("acme/project", {}, async (args) => {
    if (args[0] === "pr" && args[1] === "create") created++;
    if (args[0] === "pr" && args[1] === "list")
      return JSON.stringify([row(99, true), ...(created ? [row(41, false)] : [])]);
    if (args[0] === "repo") return JSON.stringify({ defaultBranchRef: { name: "main" } });
    return "{}";
  });
  return { forge, created: () => created };
}
