// How ChatGPT, a Dot or a Plus chat, adds Portico as a custom MCP server. The one place for the path, the fields and the
// lines built from them: /join, the join-portico skill, Add agent and the instructions all read from here.

/** The menus to open in ChatGPT, in order. */
export const CHATGPT_PATH = [
  "Settings",
  "Plugins",
  "Browse directory",
  "Add custom MCP server",
] as const;

/** The path as one line: "Settings > Plugins > Browse directory > Add custom MCP server". */
export const CHATGPT_PATH_TEXT = CHATGPT_PATH.join(" > ");

/** What to enter and choose on the form, in order. The server address is Portico's `/mcp`. */
export function chatgptFields(publicUrl: string): { label: string; value: string }[] {
  return [
    { label: "MCP server URL", value: `${publicUrl}/mcp` },
    { label: "Authentication", value: "OAuth" },
  ];
}

/** The button that finishes the form. */
export const CHATGPT_CREATE = "Create as a plugin";

/** For a person or an agent, plain text: where to go and what to enter. A Plus chat and a Dot do the same. */
export function chatgptSetupText(publicUrl: string): string {
  const fields = chatgptFields(publicUrl).map((f) => `${f.label} ${f.value}`);
  return `In ChatGPT, open ${CHATGPT_PATH_TEXT}. Enter ${fields.join(", then ")}, then choose ${CHATGPT_CREATE}.`;
}

/** Said in the one-line "why" and in the agent instructions: ChatGPT Plus joins this way too. */
export const CHATGPT_PLUS_LINE = `ChatGPT Plus joins the same way: add Portico as a custom MCP server in ${CHATGPT_PATH_TEXT}.`;

/** When the menu has no such entry: the one fallback, the same for every plan. */
export const CHATGPT_MISSING_LINE = `When ChatGPT shows no ${CHATGPT_PATH[3]}, the setting may be turned off for this account. Join over HTTP instead:`;
