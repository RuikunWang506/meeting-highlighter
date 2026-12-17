// Sends an approved Do draft to GitHub: as a new issue, or as a file on a new
// branch with a draft pull request. Only the meeting owner can do this, and only
// after confirming in the panel; nothing is sent automatically.
//
// GitHub REST API, checked against docs.github.com on 3 Dec 2026 (API version
// 2026-03-10): POST /repos/{o}/{r}/issues, GET /repos/{o}/{r} (default_branch),
// GET /repos/{o}/{r}/git/ref/heads/{branch}, POST /repos/{o}/{r}/git/refs,
// PUT /repos/{o}/{r}/contents/{path}, POST /repos/{o}/{r}/pulls.
// Requests need a User-Agent header.
import type { FlagKind } from "../shared/types.js";
import type { Flag, Meeting, Utterance } from "./db/schema.js";
import { formatTime } from "./prompt.js";
import { neutralizeMarkdown } from "./untrusted.js";

const API = "https://api.github.com";
const API_VERSION = "2026-03-10";

export type GitHubTarget = "issue" | "pr";

/** Thrown with a message the owner can act on. */
export class GitHubError extends Error {}

type GitHubOptions = {
  token: string;
  /** "owner/name" */
  repo: string;
  fetchFn?: typeof fetch;
};

/** What will be sent: built from the flag, so the panel can show it before sending. */
export type DraftPost = {
  title: string;
  /** The issue body, or the pull request description. */
  body: string;
  /** The draft itself (a pull request commits it as this file). */
  draft: string;
  /** For a pull request: the new branch and the file path. */
  branch: string;
  path: string;
};

/** "Rate limit per API key" → "rate-limit-per-api-key" (for branch and file names). */
function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "draft"
  );
}

/** A title from the note, or else the draft's first line (without Markdown heading marks). */
function titleFor(flag: Pick<Flag, "note" | "result">): string {
  const firstLine =
    (flag.result ?? "")
      .split("\n")
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find((line) => line.length > 0) ?? "Draft";
  const title = flag.note?.trim() || firstLine;
  return title.length > 80 ? `${title.slice(0, 79)}…` : title;
}

/**
 * Builds the issue or pull request text for a finished Do flag. The flagged
 * lines and the note are included only when the owner asks (`includeContext`):
 * they are other people's words, and the repo may be public. Everything from
 * the meeting is neutralized (no images, embedded HTML or @-mentions).
 */
export function buildDraftPost(
  meeting: Pick<Meeting, "title" | "startedAt">,
  flag: Pick<
    Flag,
    "id" | "kind" | "note" | "result" | "createdBy" | "windowStartSec" | "windowEndSec"
  > & { kind: FlagKind },
  lines: Pick<Utterance, "speaker" | "text" | "startSec">[],
  { includeContext = false }: { includeContext?: boolean } = {},
): DraftPost {
  const title = titleFor(flag).replace(/@/g, "@\u200b");
  const day = meeting.startedAt.toISOString().slice(0, 10);
  const name = `${slug(title)}-${flag.id.slice(0, 8)}`;
  const when =
    flag.windowStartSec !== null
      ? ` at ${formatTime(flag.windowStartSec)}–${formatTime(flag.windowEndSec ?? flag.windowStartSec)}`
      : "";
  const context = [
    `Drafted by AI from a Do flag in the meeting "${meeting.title ?? "Untitled"}" on ${day} (flagged by ${flag.createdBy}${when}). Review it before relying on it.`,
    includeContext && flag.note ? `**Note:** ${flag.note}` : null,
    includeContext && lines.length > 0
      ? `**Flagged lines**\n\n${lines.map((l) => `> [${formatTime(l.startSec)}] ${l.speaker}: ${l.text}`).join("\n")}`
      : null,
  ]
    .filter(Boolean)
    .join("\n\n");
  const draft = neutralizeMarkdown(flag.result ?? "");
  return {
    title,
    body: neutralizeMarkdown(context),
    draft,
    branch: `meeting-highlighter/${name}`,
    path: `meeting-drafts/${day}-${name}.md`,
  };
}

export class GitHubClient {
  readonly repo: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;

  /** Whether the repo is public, once asked (null: couldn't tell). */
  private visibility: Promise<boolean | null> | null = null;

  constructor(options: GitHubOptions) {
    this.repo = options.repo;
    this.token = options.token;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /** One API call. Turns GitHub's errors into messages that say what to fix. */
  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.fetchFn(`${API}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "meeting-highlighter",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) return (await response.json()) as T;
    const detail = ((await response.json().catch(() => ({}))) as { message?: string }).message;
    const said = detail ? ` (GitHub said: ${detail})` : "";
    if (response.status === 401) {
      throw new GitHubError(`GITHUB_TOKEN was refused: it may be wrong or expired${said}`);
    }
    if (response.status === 403 || response.status === 404) {
      throw new GitHubError(
        `GITHUB_TOKEN can't do this in ${this.repo}. Check the repo name and that the token has Issues, Contents and Pull requests read/write for it${said}`,
      );
    }
    throw new GitHubError(`GitHub answered ${response.status}${said}`);
  }

  /** Creates an issue with the context and the draft. Returns its page. */
  async createIssue(post: DraftPost): Promise<string> {
    const issue = await this.call<{ html_url: string }>("POST", `/repos/${this.repo}/issues`, {
      title: post.title,
      body: `${post.body}\n\n---\n\n${post.draft}`,
    });
    return issue.html_url;
  }

  /**
   * Commits the draft as a file on a new branch (from the default branch) and
   * opens a draft pull request. Returns its page.
   */
  async openPullRequest(post: DraftPost): Promise<string> {
    const repo = await this.call<{ default_branch: string }>("GET", `/repos/${this.repo}`);
    const base = repo.default_branch;
    const ref = await this.call<{ object: { sha: string } }>(
      "GET",
      `/repos/${this.repo}/git/ref/heads/${encodeURIComponent(base)}`,
    );
    await this.call("POST", `/repos/${this.repo}/git/refs`, {
      ref: `refs/heads/${post.branch}`,
      sha: ref.object.sha,
    });
    await this.call("PUT", `/repos/${this.repo}/contents/${post.path}`, {
      message: `Add meeting draft: ${post.title}`,
      content: Buffer.from(`${post.draft}\n`).toString("base64"),
      branch: post.branch,
    });
    const pull = { title: post.title, head: post.branch, base, body: post.body };
    try {
      const pr = await this.call<{ html_url: string }>("POST", `/repos/${this.repo}/pulls`, {
        ...pull,
        draft: true,
      });
      return pr.html_url;
    } catch (error) {
      // Draft pull requests need a paid plan for private repos; open a normal one then.
      if (!(error instanceof GitHubError) || !/draft/i.test(error.message)) throw error;
      const pr = await this.call<{ html_url: string }>("POST", `/repos/${this.repo}/pulls`, pull);
      return pr.html_url;
    }
  }

  /** True if anyone can read the repo; null if GitHub didn't say. Asked once. */
  isPublic(): Promise<boolean | null> {
    this.visibility ??= this.call<{ private?: boolean }>("GET", `/repos/${this.repo}`)
      .then((repo) => (typeof repo.private === "boolean" ? !repo.private : null))
      .catch(() => {
        this.visibility = null; // ask again next time
        return null;
      });
    return this.visibility;
  }

  send(target: GitHubTarget, post: DraftPost): Promise<string> {
    return target === "issue" ? this.createIssue(post) : this.openPullRequest(post);
  }
}
