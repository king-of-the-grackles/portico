import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { errorName, type Logger } from "./log";

/**
 * Portico's how-to skills, served to Claude Code with the MCP skills extension (SEP-2640). The plugin keeps no copy:
 * each skill is read from the Portico server's /.well-known/agent-skills, where the server publishes the same skills
 * it serves over /mcp, so a deploy changes them here too. Read when the host asks, and again after SKILLS_TTL_MS.
 */
export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

/** What a server that serves skills declares: the extension, and resources for reading each file. */
export const SKILLS_CAPABILITIES = { resources: {}, extensions: { [SKILLS_EXTENSION]: {} } };

/** How long a reading of the skills stays fresh, here and in the host's cache. */
export const SKILLS_TTL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;

/** A skill name as the Agent Skills specification has it, which is also the folder in its skill:// address. */
const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface SkillEntry {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: { uri: string; digest: string; size: number }[];
}

interface Loaded {
  entry: SkillEntry;
  text: string;
}

const sha256 = (text: string) =>
  `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`;

/** The frontmatter at the top of a SKILL.md, every field as written, or null when there is none to read. */
function frontmatter(text: string): Record<string, unknown> | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!match) return null;
  try {
    const fields = Bun.YAML.parse(match[1]!);
    return fields && typeof fields === "object" && !Array.isArray(fields)
      ? (fields as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Portico's skills, as the server at `url` publishes them. */
export class PorticoSkills {
  /** The server's address with its path, as PorticoClient calls it: a Portico behind a path prefix answers under it. */
  private readonly base: string;
  private readonly log: Logger;
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;
  private last: { at: number; skills: Loaded[] } | null = null;
  private loading: Promise<Loaded[]> | null = null;

  constructor(opts: { url: string; log: Logger; fetch?: typeof fetch; now?: () => number }) {
    const url = new URL(opts.url);
    this.base = `${url.origin}${url.pathname}`.replace(/\/+$/, "");
    this.log = opts.log;
    this.doFetch = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  /**
   * The skills, read again once the last reading is older than SKILLS_TTL_MS. A failed reading keeps the last good one;
   * with none, the host gets an error and asks again later.
   */
  async all(): Promise<Loaded[]> {
    if (this.last && this.now() - this.last.at < SKILLS_TTL_MS) return this.last.skills;
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    try {
      const skills = await this.loading;
      this.last = { at: this.now(), skills };
      return skills;
    } catch (err) {
      this.log("warn", "skills_read_failed", { error: errorName(err) });
      if (this.last) return this.last.skills;
      throw new McpError(
        ErrorCode.InternalError,
        `Portico's skills couldn't be read from ${this.base}. Try again later.`,
      );
    }
  }

  async entries(): Promise<SkillEntry[]> {
    return (await this.all()).map((skill) => skill.entry);
  }

  /** The skill whose SKILL.md is at `uri`, or null. */
  async find(uri: unknown): Promise<Loaded | null> {
    return (await this.all()).find((skill) => skill.entry.uri === uri) ?? null;
  }

  private async get(path: string): Promise<Response> {
    const res = await this.doFetch(`${this.base}${path}`, {
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }

  /**
   * The index, then each skill from the same server, by its name: an address in the index is never followed. A file
   * whose digest or frontmatter doesn't match the index, say from a deploy in between, is left out until the next reading.
   */
  private async load(): Promise<Loaded[]> {
    const index = (await (await this.get("/.well-known/agent-skills/index.json")).json()) as {
      skills?: unknown;
    };
    const listed = Array.isArray(index.skills) ? (index.skills as Record<string, unknown>[]) : [];
    const skills: Loaded[] = [];
    for (const item of listed) {
      const name = item?.name;
      if (
        item?.type !== "skill-md" ||
        typeof name !== "string" ||
        name.length > 64 ||
        !SKILL_NAME.test(name)
      )
        continue;
      const text = await (await this.get(`/.well-known/agent-skills/${name}/SKILL.md`)).text();
      const fields = frontmatter(text);
      const digest = sha256(text);
      if (
        digest !== item.digest ||
        fields?.name !== name ||
        typeof fields.description !== "string"
      ) {
        this.log("warn", "skill_mismatch", { skill: name });
        continue;
      }
      const uri = `skill://${name}/SKILL.md`;
      skills.push({
        entry: {
          uri,
          frontmatter: fields,
          resources: [{ uri, digest, size: Buffer.byteLength(text, "utf8") }],
        },
        text,
      });
    }
    return skills;
  }
}

const ListSkillsRequest = z.object({
  method: z.literal("skills/list"),
  params: z.object({ cursor: z.string().optional() }).passthrough().optional(),
});
const GetSkillRequest = z.object({
  method: z.literal("skills/get"),
  params: z.object({ uri: z.string().optional() }).passthrough().optional(),
});

const fresh = { ttlMs: SKILLS_TTL_MS, cacheScope: "public" } as const;
const unknownSkill = (uri: unknown) =>
  new McpError(ErrorCode.InvalidParams, "Unknown skill", {
    uri: typeof uri === "string" ? uri.slice(0, 300) : null,
  });

/**
 * skills/list, skills/get and resources/read of a skill's file. Without skills (a computer that hasn't joined, so no
 * server to read them from) the list is empty. Skills are found with skills/list, so resources/list names none.
 */
export function serveSkills(server: Server, skills: PorticoSkills | null): void {
  server.setRequestHandler(ListSkillsRequest, async () => ({
    resultType: "complete",
    skills: skills ? await skills.entries() : [],
    ...fresh,
  }));
  server.setRequestHandler(GetSkillRequest, async (request) => {
    const found = await skills?.find(request.params?.uri);
    if (!found) throw unknownSkill(request.params?.uri);
    return { resultType: "complete", skill: found.entry, ...fresh };
  });
  server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [] }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({ resourceTemplates: [] }));
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const found = await skills?.find(request.params.uri);
    if (!found) throw unknownSkill(request.params.uri);
    return {
      contents: [{ uri: found.entry.uri, mimeType: "text/markdown", text: found.text }],
      ...fresh,
    };
  });
}
