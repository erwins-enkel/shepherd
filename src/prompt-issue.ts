/**
 * #4697: a free-text prompt that says "work issue #N" names the issue it works, but carries no
 * `issueRef`, so the issue looked free and a second session started on it. This module reads that
 * intent: {@link linkPromptIssue} attaches the issue at create, {@link sessionWorksIssue} lets
 * bulk-start and the drain see sessions that stayed unlinked.
 *
 * Only a work phrase counts. Most `#N` in real prompts are PRs, code-scanning alerts, epic parents
 * or context ("see #N"), and linking one of those would close it on merge.
 */
import { withTimeout } from "./async";
import { ACTIVE_LABEL } from "./drain-core";
import { parseEpicBody } from "./epic-parse";
import type { GitForge, Issue } from "./forge/types";
import { sessionIssue, targetsOtherRepo } from "./target-repo";
import type { Session, StandardCreateInput } from "./types";
import { stripUntrustedFences } from "./untrusted";

/** `#N` or `owner/repo#N`; {@link shortenIssueUrls} brings issue URLs into this form first. It
 *  matches a given text in one way only, so lists of it can be repeated without backtracking. */
const ANY_REF = String.raw`(?:[\w.-]{1,100}/[\w.-]{1,100})?#\d{1,9}(?![\w-])`;
const REF_RE = /(?:([\w.-]{1,100}\/[\w.-]{1,100}))?#(\d{1,9})(?![\w-])/g;

/** A URL up to whitespace, a list separator, a bracket or a quote. */
const URL_TOKEN = /https?:\/\/[^\s,&+()[\]<>"“”`]{1,500}/gi;
const ISSUE_PATH = /\/([\w.-]{1,100}\/[\w.-]{1,100})\/issues\/(\d{1,9})(?=[/?#.!:;]|$)/;

/** Each issue URL as `owner/repo#N`, keeping the punctuation after it. */
function shortenIssueUrls(text: string): string {
  return text.replace(URL_TOKEN, (url) => {
    const issue = ISSUE_PATH.exec(url);
    return issue ? `${issue[1]}#${issue[2]}${/[.!?:;]?$/.exec(url)![0]}` : url;
  });
}

const ARTICLES = "the|this|our|das|dem|den|die|dieses|diesem|diesen";
const NOUNS = "issues?|tickets?|bugs?|tasks?|feature requests?|features?";
/** What may stand between the verb and the reference. Not "PR", "epic" or "alert": those numbers are
 *  not an issue to work. */
const OBJECT = `(?:(?:${ARTICLES})\\s)?(?:(?:open|following|offene[sn]?|folgendes)\\s)?(?:(?:github|gitea)\\s)?(?:(?:${NOUNS})\\s?:?\\s)?[(\\[]?`;
const SEP = `(?:\\s?[,&+]\\s?(?:(?:and|und)\\s)?|\\s(?:and|und|sowie)\\s)(?:(?:${NOUNS})\\s)?`;
/** Bounded, so a long reference list costs no quadratic backtracking. */
const REFS = `${ANY_REF}(?:${SEP}${ANY_REF}){0,20}`;

/** Bounded, and each word listed once: a repeated group that matches one word in two ways backtracks
 *  exponentially. */
const ADVERBS =
  "(?:(?:please|ok|okay|now|then|also|first|next|finally|just|bitte|jetzt|nun|dann|zuerst|danach),?\\s){0,5}";
/** First or second person only: "TASK-5 will", "the PR should" describe someone else's work. */
const REQUESTS =
  "(?:can|could|would|will) you|(?:i|we|you) (?:should|must|need to|have to|want to)" +
  "|(?:i|we) (?:would|want|need|would like) you to|(?:i|we)(?: would|['’]d) like (?:you )?to" +
  "|let['’]?s|help me|go ahead and" +
  "|(?:kannst|könntest|würdest) du|lass uns" +
  "|(?:ich|wir) (?:möchten?|will|wollen|muss|müssen|sollten?)";
const VERBS =
  "(?:(?:start|continue) )?work(?: on)?|(?:start|continue) working on" +
  "|fix|implement|resolve|solve|tackle|address|handle|do|complete|finish|start" +
  "|pick up|take on|take care of" +
  "|arbeite a[nm]|bearbeite|behebe|löse|fixe|implementiere|erledige|übernimm|kümmere dich um";
const INFINITIVES = "bearbeiten|beheben|lösen|fixen|implementieren|umsetzen|erledigen|übernehmen";
const WORD_END = String.raw`(?![\p{L}\p{N}_])`;

/**
 * A sentence that orders work on issues, from its first word through the references. Everything
 * before the reference must be on these lists, so a negation, a question, a condition, another
 * subject or a noun ("the fix #1") can never precede it.
 *
 * "please work on issue #1", "can you fix #1 and #2", "setze #1 um", "Issue #1 bitte bearbeiten"
 */
const ORDER = new RegExp(
  `^${ADVERBS}(?:(?:${REQUESTS})\\s${ADVERBS})?(?:try to\\s)?(?:` +
    `(?:${VERBS}):?\\s${OBJECT}${REFS}` +
    `|setze\\s${OBJECT}${REFS}\\sum${WORD_END}` +
    `|${OBJECT}${REFS}\\s${ADVERBS}(?:${INFINITIVES})${WORD_END})`,
  "iu",
);
/** The prompt is nothing but the reference. */
const ONLY_REFS = new RegExp(`^${OBJECT}${REFS}\\s?[.!]?$`, "iu");

/** Verbs that make the references the subject of a statement: "fix #1 broke CI". */
const STATEMENT_VERBS =
  "(?:is|was|were|has|had|did|does)(?:n['’]t)?" +
  "|needs|must|should|could|would|might|seems|looks|got|made|went|took|takes|began|begins" +
  "|works|worked|starts|started|continues|continued|stalled|remains|remained|added (?:an?|the)" +
  "|broke|breaks|fails|failed|causes|landed|shipped|regressed" +
  // Not as participles: "fix #1 caused by the parser".
  "|(?:caused|introduced|needed)(?!\\s(?:by|in|for|on|with|from|during|since|after|as)(?![\\p{L}\\p{N}_]))" +
  "|hat|hatte|ist|war|wurden?|wird|werden|soll|sollte|muss|müsste|kann|könnte|brach|schlug|braucht";
/** The same, but these also open an order on the next line ("fix #1\ndo not touch the API"). */
const OTHER_VERBS = "\\p{L}+n['’]t|are|have|need|can|cannot|will|may|seem|look|fail|cause";
/** Verbs and adverbs that make a statement only directly after the references ("work on #1 blocks the
 *  release", "work on #1 still in progress"). Later in the clause they may be nouns. Listed, because
 *  an ending alone also fits participles and titles ("#1 reported by", "#1 Settings dialog"). */
const NEXT_WORDS =
  "blocks|stops|stopped|ends|ended|finishes|finished|paused|resumes|resumed|depends|requires|goes|gets" +
  "|gives|makes|creates|adds|removes|introduces|includes|touches|keeps|kept|runs|ran|waits|proceeds" +
  "|progresses|progressed|happens|happened|leads|led|slowed|turned|becomes|became|conflicts|overlaps" +
  "|already|still|currently|recently|apparently|probably";
/** A negated order: German puts the negation last ("bearbeite #1 heute noch nicht"). */
const NEGATIONS = "never|not (?:now|yet|today|here|anymore)|nicht|nie|niemals|kein(?:e[nmrs]?)?";
/** The clause ends at punctuation (not the dot in "2.0"), a line break or one of these. */
const CLAUSE_ENDS =
  "and|or|then|but|so|to|because|as|since|before|after|until|unless|once|while|when|where|if|that" +
  "|which|who|whose|how|what|why|und|oder|dann|aber|weil|damit|wenn|wo|bis|bevor|nachdem|[–—-]";
/** What follows the references turns the order into something else: a possessive ("fix #1's typo"), a
 *  statement about them, a negation, or someone else doing it ("#1 beheben wir morgen"). A literal
 *  space keeps it off the next line, which {@link WRAPPED_STATEMENT} reads. */
const NOT_AN_ORDER = new RegExp(
  `^(?:['’]s${WORD_END}| (?:wir|ich|${NEXT_WORDS})${WORD_END}` +
    `|(?:(?!\\s(?:${CLAUSE_ENDS})\\s)(?:[^,.:;!?(\\n]|[,.:](?=\\S)))*? ` +
    `(?:${STATEMENT_VERBS}|${OTHER_VERBS}|${NEGATIONS}|myself|ourselves|selbst|selber)${WORD_END})`,
  "iu",
);
/** A statement wrapped after the references: "work on #1\nisn't done". Case-sensitive, since a new
 *  line that starts with a capital is a sentence of its own ("Must not break the API"). */
const WRAPPED_STATEMENT = new RegExp(`^\\n(?:${STATEMENT_VERBS})${WORD_END}`, "u");
/** Text after a match the checks above read. */
const NEAR_CHARS = 300;

/** Punctuation followed by space, except after an abbreviation or a list number. */
const SENTENCE_END = /(?<!(?:\b(?:e\.g|i\.e|z\.b|d\.h|etc|vs)|(?:^|\s)\d{1,3})\.)(?<=[.!?])\s/iu;

const HAS_REF = /#\d|\/issues\/\d/i;
const CODE_FENCE = /```[\s\S]*?(?:```|$)/g;
/** Someone else's words: quoted lines, quoted spans, inline code. Bounded, so unclosed quotes cost
 *  no quadratic scan. */
const QUOTED = /^ ?>.*$|"[^"\n]{0,500}"|[„“][^“”\n]{0,500}[“”]|`[^`\n]{0,500}`/gm;

/** The prompt text scanned for an order. The scan runs on the server's one event loop, and the drain
 *  repeats it, so a huge prompt is cut and whitespace runs are collapsed. */
const MAX_SCAN_CHARS = 20_000;

function scanText(prompt: string): string {
  const full = stripUntrustedFences(prompt)
    .replace(CODE_FENCE, " ")
    .replace(/\s+/g, (run) => (run.includes("\n") ? "\n" : " "));
  let text = full;
  if (full.length > MAX_SCAN_CHARS) {
    // Cut between words: half a reference would name another issue.
    const cut = full.slice(0, MAX_SCAN_CHARS + 1);
    text = cut.slice(0, cut.search(/\s\S*$/) + 1);
  }
  return shortenIssueUrls(text.replace(QUOTED, "…")).trim();
}

/** The part of a sentence that orders work on the issues it names, or null. */
function orderIn(sentence: string): string | null {
  const order = ORDER.exec(sentence)?.[0];
  if (!order) return null;
  const after = sentence
    .slice(order.length, order.length + NEAR_CHARS)
    .replace(/^\](?:\([^)\s]*\))?/, ""); // the rest of a Markdown link
  return NOT_AN_ORDER.test(after) || WRAPPED_STATEMENT.test(after) ? null : order;
}

/** The distinct issue numbers of the repo `slug` that `prompt` orders work on. A reference that names
 *  another repo is skipped; one that names a repo while `slug` is unknown is too. Only a sentence
 *  that is clearly an order counts: a missed link costs little, a wrong one closes an unrelated
 *  issue. */
export function workIssueNumbers(prompt: string, slug: string | null): number[] {
  if (!HAS_REF.test(prompt)) return [];
  const text = scanText(prompt);
  const orders = ONLY_REFS.test(text) ? [text] : text.split(SENTENCE_END).map(orderIn);
  const found = new Set<number>();
  for (const order of orders) {
    for (const ref of order?.matchAll(REF_RE) ?? []) {
      const repo = ref[1];
      if (repo && repo.toLowerCase() !== slug?.toLowerCase()) continue;
      found.add(Number(ref[2]));
    }
  }
  return [...found];
}

type TaskKindFlags = Pick<
  Session,
  "terminal" | "research" | "epicAuthoring" | "bootstrap" | "landingRepair" | "probe"
> & { operatorAssistant?: boolean; mergeTrainPrs?: number[] | null };

/** A task that may build an issue. The other kinds name issues as subject matter. */
function buildsIssues(t: Partial<TaskKindFlags>): boolean {
  return !(
    t.terminal ||
    t.operatorAssistant ||
    t.research ||
    t.epicAuthoring ||
    t.bootstrap ||
    t.landingRepair ||
    t.probe ||
    t.mergeTrainPrs?.length
  );
}

/** The issues of its own repo a live session without a linked issue works, going by its prompt. */
export function promptIssues(s: Session, slug: string | null): number[] {
  if (s.status === "archived" || sessionIssue(s) || !buildsIssues(s)) return [];
  return workIssueNumbers(s.prompt, slug);
}

/** A live session works issue `number` of `repoPath`: linked to it, or its prompt says so. */
export function sessionWorksIssue(
  s: Session,
  issue: { repoPath: string; number: number },
  slug: string | null,
): boolean {
  if (s.status === "archived") return false;
  const linked = sessionIssue(s);
  if (linked) return linked.repoPath === issue.repoPath && linked.number === issue.number;
  return s.repoPath === issue.repoPath && promptIssues(s, slug).includes(issue.number);
}

/** Longest a create waits for the forge before it starts the task unlinked. */
const LINK_TIMEOUT_MS = 8_000;

export interface PromptIssueDeps {
  resolveForge?: (repoPath: string) => GitForge | null;
  store: { list(): Session[] };
}

/** Why `issue` must not be linked from a prompt, or null when it may be. */
async function linkRefusal(issue: Issue, forge: GitForge): Promise<string | null> {
  // Gitea's issue endpoint answers for PR numbers too.
  if (/\/pulls?\/\d+/.test(issue.url)) return "it is a pull request";
  if (issue.state !== "open") return "it is not open";
  // Archiving this session would release the other holder's claim.
  if (issue.labels.includes(ACTIVE_LABEL)) return "it is already claimed";
  // A phrase in a prompt must not move the task to another repo.
  if (targetsOtherRepo(issue.body, forge.slug)) return "it targets another repo";
  if (parseEpicBody(issue.body).members.length > 0) return "it is an epic";
  // Throws when the sub-issues cannot be read, which leaves the task unlinked.
  if (await forge.hasSubIssues?.(issue.number)) return "it is an epic";
  return null;
}

async function readLinkable(forge: GitForge, number: number): Promise<Issue | string> {
  try {
    const issue = (await forge.getIssue?.(number)) ?? null;
    if (!issue) return "it could not be read as an issue";
    return (await linkRefusal(issue, forge)) ?? issue;
  } catch (err) {
    return `reading it failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Attach the one open issue a prompt says to work on, as if the operator had picked it. Anything
 *  short of certain starts the task unlinked, as before, and logs why. */
export async function linkPromptIssue<T extends StandardCreateInput>(
  value: T,
  deps: PromptIssueDeps,
): Promise<T> {
  if (value.issueRef || !buildsIssues(value)) return value;
  const forge = deps.resolveForge?.(value.repoPath) ?? null;
  if (!forge) return value;
  const numbers = workIssueNumbers(value.prompt, forge.slug);
  if (numbers.length === 0) return value;
  const unlinked = (reason: string): T => {
    const named = numbers.map((n) => `#${n}`).join(", ");
    console.warn(`[create] prompt names issue ${named}, not linked: ${reason}`);
    return value;
  };
  if (numbers.length > 1) return unlinked("a session links one issue");
  const number = numbers[0]!;
  const target = { repoPath: value.repoPath, number };
  const holder = deps.store.list().find((s) => sessionWorksIssue(s, target, forge.slug));
  if (holder) return unlinked(`${holder.desig} already works on it`);
  const issue = await withTimeout(
    readLinkable(forge, number),
    LINK_TIMEOUT_MS,
    () => "the forge did not answer in time",
  );
  if (typeof issue === "string") return unlinked(issue);
  const { title, url, body } = issue;
  return { ...value, issueRef: { number, title, url, body } };
}
