// Kind-shaped asks ("small libraries", "components", "blogs") over the real
// catalog and enrichment.ts. Run with
// node --import ./tests/alias-hooks.mjs --test tests/inspiration-type-intent.test.mjs
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { localDatabase, migrate } from "../src/lib/inspiration/db.ts";
import { typeIntent } from "../src/lib/inspiration/query.ts";
import { retrieve } from "../src/lib/inspiration/retrieve.ts";
import { importCatalog } from "../src/lib/inspiration/store.ts";

test("type words become filters and leave the topic", () => {
  assert.deepEqual(typeIntent("small react hooks library"), {
    types: ["library"],
    small: true,
    rest: "react hooks",
  });
  assert.deepEqual(typeIntent("component library for dashboards").types, [
    "component-library",
  ]);
  assert.deepEqual(typeIntent("toast component").types, [
    "component",
    "component-library",
  ]);
  assert.deepEqual(typeIntent("blog post about css").types, ["article", "blog"]);
  // Size only applies to things that have one, and code blocks are a topic.
  assert.equal(typeIntent("small studio blog").small, false);
  assert.deepEqual(typeIntent("code blocks with syntax highlighting").types, []);
});

let db;
before(async () => {
  db = await localDatabase();
  await migrate(db);
  await importCatalog(db);
});
after(async () => {
  await db?.close();
});
const top = async (query) =>
  (await retrieve({ query, mode: "recommend", limit: 5 }, { owner: false }, { db }))
    .hits;

for (const [query, fits] of [
  ["small libraries", (r) => r.type.includes("library") && r.size === "small"],
  ["components", (r) => r.type.some((t) => t.startsWith("component"))],
  ["blogs", (r) => r.type.includes("blog")],
]) {
  test(`"${query}" returns only that type in the top 5`, async () => {
    const hits = await top(query);
    assert.equal(hits.length, 5);
    for (const hit of hits) assert.ok(fits(hit.resource), hit.resource.title);
  });
}

test("a topic plus a type keeps both: modal dialog component", async () => {
  const hits = await top("modal dialog component");
  assert.ok(hits.length >= 3);
  for (const hit of hits.slice(0, 3))
    assert.ok(hit.resource.type.some((t) => t.startsWith("component")), hit.resource.title);
});
