import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execGit, type GitPin } from "./safe-git";

export interface ResearchCommitProof {
  repoPath: string;
  worktreePath: string;
  startHead: string;
  headSha: string;
  /** Inclusive lower bound in milliseconds, already adjusted for timestamp precision. */
  since: number;
  path: string;
  signal?: AbortSignal;
}

type ReadGit = (args: string[]) => Promise<string>;
type ReadBlob = (oid: string) => Promise<Buffer>;
type ReflogEntry = { sha: string; at: number; action: string };
type TreeEntry = { mode: string; oid: string };
type Change = { path: string; before: TreeEntry; after: TreeEntry };

function parseReflog(out: string): ReflogEntry[] {
  const values = out.split("\0");
  if (values.pop() !== "" || values.length % 3 !== 0) throw new Error("invalid HEAD reflog");
  const entries: ReflogEntry[] = [];
  for (let i = 0; i < values.length; i += 3) {
    const [sha, selector, action] = values.slice(i, i + 3) as [string, string, string];
    const ts = /^HEAD@\{(\d+)\}$/.exec(selector)?.[1];
    if (!ts) throw new Error("invalid HEAD reflog selector");
    entries.push({ sha, at: Number(ts) * 1000, action });
  }
  return entries;
}

function localCommit(entry: ReflogEntry): boolean {
  return /^commit(?: \(amend\))?: /.test(entry.action);
}

const subject = (body: string) => body.trimStart().split("\n", 1)[0]!.trimEnd();

function completedPick(entries: ReflogEntry[], sha: string, since: number) {
  let finished = false;
  let pick: ReflogEntry | undefined;
  for (const [index, entry] of entries.entries()) {
    if (entry.action.startsWith("rebase (finish): ")) {
      finished = true;
      pick = undefined;
    } else if (finished && entry.action.startsWith("rebase (pick): ")) {
      if (entry.sha === sha && entry.at >= since) pick = entry;
    } else if (
      finished &&
      entry.action.startsWith("rebase (start): ") &&
      pick &&
      entry.at >= since
    ) {
      const previous = entries[index + 1];
      if (!previous) return null;
      return { pick, onto: entry.sha, previous: previous.sha, before: entries.slice(index + 1) };
    } else {
      finished = false;
      pick = undefined;
    }
  }
  return null;
}

function matchingSourceCommits(history: string, headSha: string, reflogAction: string): string[] {
  const fields = history.split("\0");
  if (fields.pop() !== "" || fields.length % 4 !== 0) throw new Error("incomplete commit history");
  const commits = [];
  for (let i = 0; i < fields.length; i += 4) {
    const [sha, author, email, body] = fields.slice(i, i + 4) as [string, string, string, string];
    commits.push({ sha, author, email, subject: subject(body) });
  }
  const picked = commits[0];
  if (
    picked?.sha !== headSha ||
    !picked.subject ||
    reflogAction !== `rebase (pick): ${picked.subject}`
  )
    return [];
  return commits
    .slice(1)
    .filter(
      (commit) =>
        commit.author === picked.author &&
        commit.email === picked.email &&
        commit.subject === picked.subject,
    )
    .map(({ sha }) => sha);
}

async function commitChanges(git: ReadGit, sha: string, path?: string): Promise<Change[]> {
  const args = [
    "--literal-pathspecs",
    "diff-tree",
    "--raw",
    "--no-commit-id",
    "--no-abbrev",
    "--no-renames",
    "-r",
    "-z",
    "--root",
    sha,
    "--",
  ];
  if (path !== undefined) args.push(path);
  const fields = (await git(args)).split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) throw new Error("incomplete tree diff");
  const changes = [];
  for (let i = 0; i < fields.length; i += 2) {
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]$/.exec(fields[i]!);
    if (!match) throw new Error("invalid tree diff entry");
    changes.push({
      path: fields[i + 1]!,
      before: { mode: match[1]!, oid: match[3]! },
      after: { mode: match[2]!, oid: match[4]! },
    });
  }
  return changes;
}

async function alreadyApplied(git: ReadGit, source: string, onto: string, parent: string) {
  const baseCommits = await git(["merge-base", "--all", source, onto]);
  if (baseCommits.trim() !== source) return false;
  const changes = await commitChanges(git, source);
  if (!changes.length) return true;
  const entries = await git([
    "--literal-pathspecs",
    "ls-tree",
    "-r",
    "-t",
    "-z",
    parent,
    "--",
    ...changes.map(({ path }) => path),
  ]);
  const tree = new Map<string, string>();
  for (const line of entries.split("\0")) {
    if (!line) continue;
    const match = /^(\d{6}) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
    if (!match) throw new Error("invalid tree entry");
    tree.set(match[3]!, `${match[1]} ${match[2]}`);
  }
  return changes.every(
    ({ path, after }) =>
      tree.get(path) === (after.mode === "000000" ? undefined : `${after.mode} ${after.oid}`),
  );
}

const equalEntry = (a: TreeEntry, b: TreeEntry) => a.mode === b.mode && a.oid === b.oid;
const regular = (entry: TreeEntry) => entry.mode === "100644" || entry.mode === "100755";

function mergeMode(current: string, base: string, source: string): string | null {
  if (current === base) return source;
  if (source === base || current === source) return current;
  return null;
}

async function matchesReplay(
  gitBytes: (args: string[]) => Promise<Buffer>,
  readBlob: ReadBlob,
  source: Change,
  pick: Change,
) {
  if (!regular(source.after) || !regular(pick.after)) return false;
  const current = pick.before;
  const base = source.before;
  const incoming = source.after;
  if (equalEntry(current, base)) return equalEntry(incoming, pick.after);
  if (equalEntry(current, incoming) || equalEntry(incoming, base)) return false;
  if (!regular(current) || (!regular(base) && base.mode !== "000000")) return false;
  if (mergeMode(current.mode, base.mode, incoming.mode) !== pick.after.mode) return false;

  const dir = await mkdtemp(join(tmpdir(), "shepherd-report-merge-"));
  try {
    const ours = join(dir, "current");
    const original = join(dir, "base");
    const theirs = join(dir, "source");
    const [currentBlob, sourceBlob, baseBlob, pickedBlob] = await Promise.all([
      readBlob(current.oid),
      readBlob(incoming.oid),
      base.mode === "000000" ? Buffer.alloc(0) : readBlob(base.oid),
      readBlob(pick.after.oid),
    ]);
    await Promise.all([
      writeFile(ours, currentBlob, { mode: 0o600 }),
      writeFile(original, baseBlob, { mode: 0o600 }),
      writeFile(theirs, sourceBlob, { mode: 0o600 }),
    ]);
    const result = await gitBytes(["merge-file", "-p", ours, original, theirs]);
    return result.equals(pickedBlob);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function provesRebasedCommit(
  git: ReadGit,
  gitBytes: (args: string[]) => Promise<Buffer>,
  proof: ResearchCommitProof,
  entries: ReflogEntry[],
) {
  const { headSha, since, path } = proof;
  const episode = completedPick(entries, headSha, since);
  if (!episode || (await git(["rev-parse", "--is-shallow-repository"])).trim() !== "false")
    return false;
  const format = "--format=%H%x00%an%x00%ae%x00%B";
  const pickSubject = episode.pick.action.slice("rebase (pick): ".length).trimEnd();
  if (!pickSubject) return false;
  const [picked, previous] = await Promise.all([
    git(["log", "-1", "-z", "--encoding=UTF-8", format, headSha, "--"]),
    git([
      "log",
      "-z",
      "--encoding=UTF-8",
      "--fixed-strings",
      `--grep=${pickSubject}`,
      format,
      episode.previous,
      "--",
    ]),
  ]);
  const sources = matchingSourceCommits(picked + previous, headSha, episode.pick.action);
  let source: string | undefined;
  for (const candidate of sources) {
    if (await alreadyApplied(git, candidate, episode.onto, `${headSha}^1`)) continue;
    if (source) return false;
    source = candidate;
  }
  if (
    !source ||
    !episode.before.some((entry) => entry.sha === source && entry.at >= since && localCommit(entry))
  )
    return false;

  const [[original], [pick]] = await Promise.all([
    commitChanges(git, source, path),
    commitChanges(git, headSha, path),
  ]);
  return (
    !!original &&
    !!pick &&
    (await matchesReplay(gitBytes, (oid) => gitBytes(["cat-file", "blob", oid]), original, pick))
  );
}

/** Match a publication to work recorded in this worktree, including clean replays of a unique source. */
export async function provesResearchCommit(
  proof: ResearchCommitProof,
  pin: GitPin,
): Promise<boolean> {
  const { headSha, startHead, since, worktreePath } = proof;
  const opts = { pin, cwd: worktreePath, signal: proof.signal ?? AbortSignal.timeout(7_000) };
  const git = async (args: string[]) =>
    (await execGit(["--no-replace-objects", ...args], opts)).stdout;
  const gitBytes = async (args: string[]) =>
    (await execGit(["--no-replace-objects", ...args], { ...opts, encoding: "buffer" })).stdout;
  await git(["merge-base", "--is-ancestor", startHead, headSha]);
  await git(["merge-base", "--is-ancestor", headSha, "HEAD"]);
  const entries = parseReflog(
    await git(["reflog", "show", "-z", "--date=unix", "--format=%H%x00%gD%x00%gs", "HEAD"]),
  );
  if (entries.some((entry) => entry.sha === headSha && entry.at >= since && localCommit(entry)))
    return true;
  return provesRebasedCommit(git, gitBytes, proof, entries);
}
