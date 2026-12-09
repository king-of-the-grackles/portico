import { expect, test } from "bun:test";
import { fakeAccounts, makePortico } from "./helpers";

// What scripts and crawlers read word for word, pinned in __snapshots__/snapshot-documents.test.ts.snap: /healthz
// (the deploy scripts wait on its commit) and the discovery documents (src/discovery.ts).

/** A response as a reader sees it: status, content type and body. */
async function shown(res: Response): Promise<string> {
  return `${res.status} ${res.headers.get("content-type")}\n\n${await res.text()}`;
}

test("/healthz, with the commit fixed and the schema numbers as placeholders", async () => {
  const p = makePortico({
    config: { commit: "0123456789abcdef0123456789abcdef01234567", startWarnings: ["no_mail"] },
  });
  const res = await p.app.request("/healthz");
  const body = (await res.json()) as Record<string, unknown>;
  // Each migration raises the numbers: the snapshot pins the shape, and these lines that they are numbers.
  expect(body.schema).toBeInteger();
  expect(body.content_schema).toBeInteger();
  const fixed = { ...body, schema: "<number>", content_schema: "<number>" };
  expect(
    `${res.status} ${res.headers.get("content-type")}\n\n${JSON.stringify(fixed, null, 2)}`,
  ).toMatchSnapshot();
});

test("/robots.txt, /sitemap.xml and /llms.txt", async () => {
  const p = makePortico();
  for (const path of ["/robots.txt", "/sitemap.xml", "/llms.txt"])
    expect(await shown(await p.app.request(path))).toMatchSnapshot(path);
  // Where signing in is open to anyone, the sitemap lists the sign-in page too.
  const open = makePortico({ accountCheck: fakeAccounts });
  expect(await shown(await open.app.request("/sitemap.xml"))).toMatchSnapshot(
    "/sitemap.xml, sign-in open",
  );
});
