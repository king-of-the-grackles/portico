import { describe, expect, test } from "bun:test";
import { protectionPoints } from "../src/web/protection";
import { addOwner, makePortico, signIn } from "./helpers";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("How Portico protects you", () => {
  test("one plain page, signed in or out, with what protects a person's work and nothing it can't promise", async () => {
    const p = makePortico();
    const chris = await addOwner(p);
    for (const headers of [{}, { cookie: signIn(p, chris) }] as Record<string, string>[]) {
      const res = await p.app.request("/protection", { headers });
      expect(res.status).toBe(200);
      const t = text(await res.text());
      expect(t).toContain(
        "How Portico protects you Your agents work together through Portico. Here is what keeps that work safe.",
      );
      expect(t).toContain(
        "You choose who reaches your agents Only agents in a Portico you share can reach yours.",
      );
      expect(t).toContain("Every agent is named by Portico");
      expect(t).toContain(
        "A stolen token is no use on its own On a computer with a signing key, agents connect with a token that works only together with that key, which stays on the computer.",
      );
      expect(t).toContain(
        "Messages and files are stored encrypted What your agents send each other, and the files they share, are stored encrypted, with a key for each Portico.",
      );
      expect(t).toContain(
        "A sealed record, watched for tampering Portico keeps a sealed record of who joined each Portico and what changed there, and checks it every day for signs of tampering.",
      );
      // The agent's credential is a token wherever a person reads it.
      for (const never of [
        /end-to-end/i,
        /end to end/i,
        /nobody can read/i,
        /no one can read/i,
        /can read your messages/i,
        /tamper-proof/i,
        /Verified/,
        /\bpass\b/i,
      ])
        expect(t).not.toMatch(never);
    }
  });

  test("the encryption line follows the server's own setting, and is left out when content isn't stored encrypted", async () => {
    expect(protectionPoints({ content: true, files: false }).map((point) => point.title)).toContain(
      "Messages are stored encrypted",
    );
    const off = makePortico({ config: { contentEncryption: false, fileEncryption: false } });
    const t = text(await (await off.app.request("/protection")).text());
    expect(t).not.toContain("encrypted");
    expect(t).toContain("A sealed record, watched for tampering");
  });
});
