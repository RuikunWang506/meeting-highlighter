// Text from a meeting is untrusted: anyone who speaks, or joins with the share
// link, can put words in the transcript, and the AI's reply can repeat them.
// These helpers stop that text from doing more than being read:
// - in Markdown that GitHub or a Markdown viewer renders, images and embedded
//   HTML would load a URL the speaker chose (and could carry data in it), and
//   @-mentions would notify people;
// - in the prompt, a fake closing tag could pretend a section had ended.

/** HTML tags that load something or run something when rendered. */
const ACTIVE_TAG =
  /<(\/?)(img|picture|source|video|audio|iframe|object|embed|svg|script|style|link|meta|form|input|base)\b/gi;

/** Applies `change` to the text outside ``` / ~~~ code fences (code is shown as is, so it is left alone). */
function outsideCodeFences(text: string, change: (prose: string) => string): string {
  const parts = text.split(/(^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)[ \t]*$)/m);
  return parts.map((part, i) => (i % 2 === 1 ? part : change(part))).join("");
}

/**
 * Markdown that stays readable but can't load images or HTML, and (with
 * `mentions`) can't notify anyone on GitHub.
 */
export function neutralizeMarkdown(text: string, { mentions = true } = {}): string {
  return outsideCodeFences(text, (prose) => {
    let out = prose
      // ![alt](url) and ![alt][ref] become plain links: shown, never fetched.
      .replace(/!\[/g, "\\![")
      // <img …>, <iframe …> and the like are shown as text.
      .replace(ACTIVE_TAG, "&lt;$1$2");
    if (mentions) {
      // @name and @org/team in code spans don't notify anyone. Email addresses
      // (a word character before the @) are left alone.
      out = out.replace(
        /(^|[^\w`/])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9_-]+)?)/g,
        "$1`@$2`",
      );
    }
    return out;
  });
}

/** Untrusted text for inside a prompt section: angle brackets can't open or close a section. */
export function escapeForPrompt(text: string): string {
  return text.replace(/</g, "‹").replace(/>/g, "›");
}
