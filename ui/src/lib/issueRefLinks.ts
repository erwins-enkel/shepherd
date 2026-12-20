import { linkifyText } from "./markdownSessionLinks";
import { firstSafeHttpUrl } from "./url";

// Link forge issue references (`#123`, `owner/repo#123`) in a rendered issue or PR body to the
// forge's issue page, like GitHub does. Pure finder + DOM pass, like desigLinks.ts and
// markdownSessionLinks.ts.

export interface IssueRefBase {
  /** The item's repo, e.g. `https://github.com/acme/app`. */
  repo: string;
  /** The forge root other repos hang off, e.g. `https://github.com` (keeps a Gitea sub-path). */
  root: string;
}

export interface IssueRefLink {
  start: number;
  end: number;
  href: string;
}

const ITEM_URL = /^(.*?)\/(?:issues|pulls?)\/\d+(?:[/?#].*)?$/;

/** The repo + forge root behind an item's own issue/PR URL; null without an http(s) forge URL. */
export function issueRefBase(itemUrl: string | null | undefined): IssueRefBase | null {
  const url = firstSafeHttpUrl(itemUrl);
  const repo = url ? ITEM_URL.exec(url)?.[1] : undefined;
  if (!repo) return null;
  const { origin, pathname } = new URL(repo);
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  const prefix = segments.slice(0, -2).map((s) => `/${s}`);
  return { repo, root: origin + prefix.join("") };
}

// The boundaries keep the token out of words (`abc#1`), paths (`x/#1`), entities (`&#1`), anchors
// (`page.html#3`) and longer tokens (`#12abc`).
const TOKEN = /(?<![\w/#&.-])(?:([\w.-]+)\/([\w.-]+))?#(\d+)(?![\w-])/g;

/** Every issue reference in `text`, with its char range and forge URL. */
export function findIssueRefs(text: string, base: IssueRefBase): IssueRefLink[] {
  const links: IssueRefLink[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const [token, owner, name, number] = m;
    const repo = owner ? `${base.root}/${owner}/${name}` : base.repo;
    links.push({ start: m.index, end: m.index + token.length, href: `${repo}/issues/${number}` });
  }
  return links;
}

/** Link issue references in sanitized Markdown, preserving code and existing links. */
export function linkifyIssueRefs(root: HTMLElement, base: IssueRefBase) {
  linkifyText(
    root,
    (text) => findIssueRefs(text, base),
    (a, link) => {
      a.href = link.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    },
  );
}
