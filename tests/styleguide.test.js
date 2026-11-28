const test = require("node:test");
const assert = require("node:assert/strict");

const { collectTools, callJson } = require("./helpers/tools");
const { useTempProject, cleanup } = require("./helpers/project");

function tools() {
  const m = (n) => require(`../dist-tsc/tools/${n}`);
  return collectTools(m("manuscript").registerManuscriptTools, m("styleguide").registerStyleGuideTools);
}

const GUIDE = {
  voice: "close",
  pov: "third person",
  tense: "past",
  tone: "cool",
  targetAudience: "adults",
  sentenceStyle: "lean",
  thingsToAvoid: [],
  recurringMotifs: [],
  samplePassage: "The water was grey.",
};

const INFLUENCE = { author: "Author One", works: ["Book"], elementsToEmulate: ["short scenes"], notes: "n" };

async function newProject(t) {
  const dir = useTempProject();
  t.after(() => cleanup(dir));
  const api = tools();
  await callJson(api, "book_init", { title: "T", author: "A", genre: "G", language: "en" });
  return api;
}

test("book_style_set keeps the author influences already stored", async (t) => {
  const api = await newProject(t);
  await callJson(api, "book_style_set", GUIDE);
  await callJson(api, "book_style_add_influence", INFLUENCE);

  await callJson(api, "book_style_set", { ...GUIDE, tone: "warm" });
  const stored = await callJson(api, "book_style_get", {});
  assert.equal(stored.tone, "warm");
  assert.deepEqual(stored.influences, [INFLUENCE]);

  const listed = await callJson(api, "book_style_list_influences", {});
  assert.equal(listed.influences.length, 1);
});

test("a first book_style_set writes no influences field, and a removed influence stays removed", async (t) => {
  const api = await newProject(t);
  await callJson(api, "book_style_set", GUIDE);
  assert.equal((await callJson(api, "book_style_get", {})).influences, undefined);

  await callJson(api, "book_style_add_influence", INFLUENCE);
  await callJson(api, "book_style_remove_influence", { author: INFLUENCE.author });
  await callJson(api, "book_style_set", GUIDE);
  const stored = await callJson(api, "book_style_get", {});
  assert.ok(!stored.influences?.length, JSON.stringify(stored.influences));
});

test("an influence added while book_style_set runs is not lost", async (t) => {
  const api = await newProject(t);
  await callJson(api, "book_style_set", GUIDE);
  // Both writes are in flight at once; the set must read the guide only once
  // the add has written it.
  await Promise.all([
    callJson(api, "book_style_add_influence", INFLUENCE),
    callJson(api, "book_style_set", { ...GUIDE, tone: "warm" }),
  ]);
  const stored = await callJson(api, "book_style_get", {});
  assert.equal(stored.tone, "warm");
  assert.deepEqual(stored.influences, [INFLUENCE]);
});
