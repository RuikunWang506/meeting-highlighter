import { describe, expect, it } from "vitest";
import { buildDraftPost, GitHubClient, GitHubError } from "./github.js";

const meeting = { title: "API sync", startedAt: new Date("2026-12-03T10:00:00Z") };
const flag = {
  id: "0f3c9a12-aaaa-bbbb-cccc-000000000000",
  kind: "do" as const,
  note: null,
  result: "# Rate limit spec\n\n120 requests per minute per key.",
  createdBy: "Ana",
  windowStartSec: 65,
  windowEndSec: 95,
};
const lines = [{ speaker: "Others", text: "Write up the rate limit.", startSec: 70 }];

type Call = { method: string; url: string; body: unknown; headers: Record<string, string> };

/** A fake GitHub API: answers by method and path, and records each call. */
function fakeGitHub(answers: Record<string, { status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const path = url.replace("https://api.github.com", "");
    calls.push({
      method,
      url: path,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      headers: init.headers as Record<string, string>,
    });
    const answer = answers[`${method} ${path}`];
    if (!answer) return Response.json({ message: "Not Found" }, { status: 404 });
    return Response.json(answer.body, { status: answer.status ?? 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

describe("buildDraftPost", () => {
  it("titles the post from the draft and says where it came from", () => {
    const post = buildDraftPost(meeting, flag, lines, { includeContext: true });
    expect(post.title).toBe("Rate limit spec");
    expect(post.body).toContain('meeting "API sync" on 2026-12-03 (flagged by Ana at 1:05–1:35)');
    expect(post.body).toContain("> [1:10] Others: Write up the rate limit.");
    expect(post.draft).toBe(flag.result);
    expect(post.branch).toBe("meeting-highlighter/rate-limit-spec-0f3c9a12");
    expect(post.path).toBe("meeting-drafts/2026-12-03-rate-limit-spec-0f3c9a12.md");
    expect(buildDraftPost(meeting, { ...flag, note: "Per-key limits" }, []).title).toBe(
      "Per-key limits",
    );
  });
});

describe("buildDraftPost with untrusted meeting text (security review M3)", () => {
  it("leaves out the flagged lines and the note unless asked", () => {
    const post = buildDraftPost(meeting, { ...flag, note: "private note" }, lines);
    expect(post.body).not.toContain("Write up the rate limit.");
    expect(post.body).not.toContain("private note");
  });

  it("neutralizes images, HTML and mentions in what is posted", () => {
    const post = buildDraftPost(
      meeting,
      { ...flag, result: "Spec\n\n![x](https://evil.example/?d=1) <img src=y> cc @boss" },
      [{ speaker: "Others", text: "ping @everyone ![t](https://evil.example/t)", startSec: 1 }],
      { includeContext: true },
    );
    for (const text of [post.body, post.draft]) {
      expect(text).not.toMatch(/(^|[^\\])!\[/);
      expect(text).not.toMatch(/<img/i);
      expect(text).not.toMatch(/(^|[^`])@(boss|everyone)/);
    }
  });
});

describe("GitHubClient", () => {
  const post = buildDraftPost(meeting, flag, lines);

  it("creates an issue with the context and the draft", async () => {
    const github = fakeGitHub({
      "POST /repos/me/notes/issues": {
        status: 201,
        body: { html_url: "https://github.com/me/notes/issues/7" },
      },
    });
    const client = new GitHubClient({ token: "tok", repo: "me/notes", fetchFn: github.fetchFn });
    expect(await client.send("issue", post)).toBe("https://github.com/me/notes/issues/7");
    const [call] = github.calls;
    expect(call?.body).toEqual({
      title: "Rate limit spec",
      body: `${post.body}\n\n---\n\n${post.draft}`,
    });
    expect(call?.headers).toMatchObject({
      Authorization: "Bearer tok",
      "X-GitHub-Api-Version": "2026-03-10",
      "User-Agent": "meeting-highlighter",
    });
  });

  it("commits the draft to a new branch and opens a draft pull request", async () => {
    const github = fakeGitHub({
      "GET /repos/me/notes": { body: { default_branch: "main" } },
      "GET /repos/me/notes/git/ref/heads/main": { body: { object: { sha: "abc123" } } },
      "POST /repos/me/notes/git/refs": { status: 201, body: {} },
      [`PUT /repos/me/notes/contents/${post.path}`]: { status: 201, body: {} },
      "POST /repos/me/notes/pulls": {
        status: 201,
        body: { html_url: "https://github.com/me/notes/pull/8" },
      },
    });
    const client = new GitHubClient({ token: "tok", repo: "me/notes", fetchFn: github.fetchFn });
    expect(await client.send("pr", post)).toBe("https://github.com/me/notes/pull/8");
    expect(github.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET /repos/me/notes",
      "GET /repos/me/notes/git/ref/heads/main",
      "POST /repos/me/notes/git/refs",
      `PUT /repos/me/notes/contents/${post.path}`,
      "POST /repos/me/notes/pulls",
    ]);
    expect(github.calls[2]?.body).toEqual({ ref: `refs/heads/${post.branch}`, sha: "abc123" });
    const file = github.calls[3]?.body as { content: string; branch: string };
    expect(Buffer.from(file.content, "base64").toString()).toBe(`${post.draft}\n`);
    expect(file.branch).toBe(post.branch);
    expect(github.calls[4]?.body).toMatchObject({ head: post.branch, base: "main", draft: true });
  });

  it("explains a refused token", async () => {
    const github = fakeGitHub({
      "POST /repos/me/notes/issues": { status: 401, body: { message: "Bad credentials" } },
    });
    const client = new GitHubClient({ token: "bad", repo: "me/notes", fetchFn: github.fetchFn });
    const sending = client.send("issue", post);
    await expect(sending).rejects.toThrow(GitHubError);
    await expect(sending).rejects.toThrow(/GITHUB_TOKEN was refused.*Bad credentials/);
  });
});

describe("GitHubClient.isPublic", () => {
  it("asks GitHub once whether the repo is public", async () => {
    const github = fakeGitHub({ "GET /repos/me/notes": { body: { private: false } } });
    const client = new GitHubClient({ token: "t", repo: "me/notes", fetchFn: github.fetchFn });
    expect(await client.isPublic()).toBe(true);
    expect(await client.isPublic()).toBe(true);
    expect(github.calls).toHaveLength(1);
  });

  it("says null when GitHub doesn't tell", async () => {
    const github = fakeGitHub({});
    const client = new GitHubClient({ token: "t", repo: "me/notes", fetchFn: github.fetchFn });
    expect(await client.isPublic()).toBeNull();
  });
});
