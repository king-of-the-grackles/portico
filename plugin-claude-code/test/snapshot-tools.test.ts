import { expect, test } from "bun:test";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { CODEX_INSTRUCTIONS } from "../src/codex/server";
import { INSTRUCTIONS } from "../src/instructions";
import { PORTICO_TOOLS } from "../src/portico-tools";
import { TOOLS } from "../src/tools";

// What the plugin's MCP server tells the model, pinned in __snapshots__/snapshot-tools.test.ts.snap: every tool's
// name, description and input schema, and the standing instructions. Portico's /mcp offers the same tools
// (tools.test.ts checks), so a change here changes how every connected agent uses Portico.

/**
 * A tool as text, losing nothing: its name and description, each input property on a line of its own as JSON, and the
 * rest of the schema (and of the tool) as JSON. One line per property keeps a changed word easy to find in the diff.
 */
function toolText(tool: Tool): string {
  const { name, description, inputSchema, ...rest } = tool;
  const { properties = {}, ...schema } = inputSchema;
  return [
    `${name}: ${description}`,
    ...Object.entries(properties).map(
      ([property, spec]) => `  ${property}: ${JSON.stringify(spec)}`,
    ),
    `  ${JSON.stringify(schema)}`,
    ...(Object.keys(rest).length ? [`  ${JSON.stringify(rest)}`] : []),
  ].join("\n");
}

test("the tools, in the order the plugin lists them", () => {
  expect([...TOOLS, ...PORTICO_TOOLS].map(toolText).join("\n\n")).toMatchSnapshot();
});

test("the standing instructions, for Claude Code and for Codex", () => {
  expect(INSTRUCTIONS).toMatchSnapshot("claude code");
  expect(CODEX_INSTRUCTIONS).toMatchSnapshot("codex");
});
