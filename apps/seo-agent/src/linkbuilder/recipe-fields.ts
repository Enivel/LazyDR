/**
 * Replayable recipes: the successful path of one publish job, stored in terms of what an element *is*
 * (tag / type / label) instead of its snapshot ref, with project-specific values replaced by slots.
 * A later job for another project on the same site runs the steps itself and only asks the model to write the text.
 */
export type Target = { tag: string; type?: string; role?: string; name: string; placeholder?: string; fieldKey?: string; nth: number };
export type ContentFormat = "anchor" | "html" | "bbcode" | "markdown" | "plain";
export type Slot = "email" | "displayName" | "contactEmail" | "landingUrl" | "projectName" | "username" | "content" | "dynamic";

export type RecipeStep = {
  op: "click" | "type" | "paste_link" | "fill_password" | "check_email" | "select" | "check" | "upload_image" | "press" | "scroll" | "wait" | "navigate" | "google_login";
  target?: Target;
  /** click: this click sends the content */
  submit?: boolean;
  slot?: Slot;
  /** content slots are numbered so one model call can write all of them */
  contentKey?: string;
  format?: ContentFormat;
  /** 本地样例或公共库重建的占位符样例，仅供新内容参考篇幅与写法。 */
  example?: string;
  value?: string;
  checked?: boolean;
  imageKind?: "logo" | "screenshot" | "auto";
  imageIndex?: number;
  key?: string;
  direction?: "down" | "up" | "bottom" | "top";
  seconds?: number;
  url?: string;
  /** login-phase step: skipped when its element is not on the page (already logged in) */
  optional?: boolean;
};

/** Final text for a content slot, in the link format the site accepted. "anchor" is handled by paste_link instead. */
export function composeContent(format: ContentFormat, text: string, anchor: string, url: string) {
  const body = text.trim();
  if (format === "html") return `${body} <a href="${url}">${anchor}</a>`;
  if (format === "bbcode") return `${body} [url=${url}]${anchor}[/url]`;
  if (format === "markdown") return `${body} [${anchor}](${url})`;
  return `${body} ${url}`;
}
