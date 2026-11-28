// Export, cover and editing fixes from the full-codebase review (batch B).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const JSZip = require("jszip");

const { collectTools, callJson } = require("./helpers/tools");
const { useTempProject, cleanup } = require("./helpers/project");

function tools() {
  const m = (n) => require(`../dist-tsc/tools/${n}`);
  return collectTools(
    m("manuscript").registerManuscriptTools,
    m("book-edit").registerBookEditTools,
    m("storybible").registerStoryBibleTools,
    m("export").registerExportTools,
    m("epub").registerEpubTools,
    m("cover").registerCoverTools,
    m("outline").registerOutlineTools,
    m("chapter-edit").registerChapterEditTools
  );
}

async function newProject(t, language = "de") {
  const dir = useTempProject();
  t.after(() => cleanup(dir));
  const api = tools();
  await callJson(api, "book_init", { title: "T", author: "me", genre: "G", language });
  return { dir, api };
}

const read = (dir, id) => {
  const file = fs.readdirSync(path.join(dir, "chapters")).find((f) => f.startsWith(id));
  return fs.readFileSync(path.join(dir, "chapters", file), "utf8");
};

// ---------------------------------------------------------------------------
// Export validity

test("control characters pasted from a word processor do not break EPUB or DOCX", async (t) => {
  const { dir, api } = await newProject(t);
  await callJson(api, "book_chapter_create", {
    title: "Eins",
    synopsis: "s",
    content: "# Eins\n\nVor dem\fSeitenumbruch und\vTab\u0001.",
  });
  await callJson(api, "book_chapter_update", { chapterId: "Eins", status: "final" });

  const epub = await callJson(api, "book_export_epub", {});
  const zip = await JSZip.loadAsync(fs.readFileSync(epub.outputPath));
  const chapter = await zip.file(Object.keys(zip.files).find((f) => /chapter-001\.xhtml$/.test(f))).async("string");
  assert.doesNotMatch(chapter, /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  assert.match(chapter, /Vor dem Seitenumbruch und Tab\./);

  const docx = await callJson(api, "book_export_docx", {});
  const doc = await (await JSZip.loadAsync(fs.readFileSync(docx.outputPath))).file("word/document.xml").async("string");
  assert.doesNotMatch(doc, /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  assert.match(doc, /Seitenumbruch/);
});

test("the reader's contents show chapter titles as text, not markup", async (t) => {
  const { api } = await newProject(t);
  await callJson(api, "book_chapter_create", { title: "Eins", synopsis: "s", content: "# *Eins* & mehr\n\nText." });
  await callJson(api, "book_chapter_update", { chapterId: "Eins", status: "final" });
  const epub = await callJson(api, "book_export_epub", {});
  const zip = await JSZip.loadAsync(fs.readFileSync(epub.outputPath));
  const nav = await zip.file(Object.keys(zip.files).find((f) => /nav\.xhtml$/.test(f))).async("string");
  assert.match(nav, />Eins &amp; mehr</);
  assert.doesNotMatch(nav, /\*Eins\*/);
});

test("the Normseite extent counts the words of quoted passages", () => {
  const { measureExtent } = require("../dist-tsc/export/normseite");
  const letter = "> " + "Wort ".repeat(600).trim();
  const book = { body: [{ kind: "chapter", heading: "Eins", label: null, body: `Kurz.\n\n${letter}` }] };
  assert.equal(measureExtent(book).words, 602);
});

test("every export names the author the profile names", async (t) => {
  const { dir, api } = await newProject(t);
  fs.writeFileSync(path.join(dir, ".book-mcp", "author-profile.json"), JSON.stringify({ name: "Anna Muster" }));
  await callJson(api, "book_chapter_create", { title: "Eins", synopsis: "s", content: "# Eins\n\nText." });
  await callJson(api, "book_chapter_update", { chapterId: "Eins", status: "final" });
  const md = await callJson(api, "book_export_markdown", {});
  const text = fs.readFileSync(md.outputPath, "utf8");
  assert.match(text, /Anna Muster/);
  assert.doesNotMatch(text, /\bme\b/);
  const { rightsStatement } = require("../dist-tsc/publishing/metadata");
  assert.equal(rightsStatement(null, { author: "me" }, new Date("2026-01-01"), "Anna Muster"), "© 2026 Anna Muster");
});

test("parts are numbered across the whole book, like the chapters", async (t) => {
  const { dir, api } = await newProject(t);
  for (const [title, part, status] of [
    ["A", "Das Land", "draft"],
    ["B", "Das Land", "draft"],
    ["C", "Das Meer", "final"],
  ]) {
    await callJson(api, "book_chapter_create", { title, synopsis: "s", content: `# ${title}\n\nText.`, part });
    await callJson(api, "book_chapter_update", { chapterId: title, status });
  }
  const md = await callJson(api, "book_export_markdown", {});
  const text = fs.readFileSync(md.outputPath, "utf8");
  assert.match(text, /Zweiter Teil/);
  assert.doesNotMatch(text, /Erster Teil/);
});

test("an ISBN-13 needs the 978 or 979 prefix", () => {
  const { checkIsbn } = require("../dist-tsc/publishing/metadata");
  assert.equal(checkIsbn("978-3-16-148410-0").valid, true);
  assert.equal(checkIsbn("0000000000000").valid, false);
});

// ---------------------------------------------------------------------------
// Cover

test("trim sizes are read in the usual spellings, and nonsense is refused", async (t) => {
  const { api } = await newProject(t);
  const specs = await callJson(api, "book_cover_kdp_specs", { format: "paperback", trimSize: "6x9", pageCount: 200 });
  assert.equal(specs.paperback.trimSize, "6 x 9");
  assert.ok(specs.paperback.fullCoverWidthPixels > 3600);
  const odd = await callJson(api, "book_cover_kdp_specs", { format: "paperback", trimSize: "6.1 × 9", pageCount: 200 });
  assert.match(odd.paperback.trimSizeWarning, /not one of KDP's standard trim sizes/);
  await assert.rejects(callJson(api, "book_cover_kdp_specs", { format: "paperback", trimSize: "A5" }), /not a trim size/);
});

test("the spine never goes below KDP's minimum, and the Kindle ratio is 1.6", async (t) => {
  const { api } = await newProject(t);
  const specs = await callJson(api, "book_cover_kdp_specs", { format: "all", pageCount: 2 });
  assert.equal(specs.paperback.spineWidthInches, Math.round(24 * 0.002252 * 1000) / 1000);
  assert.equal(specs.kindle.heightPixels / specs.kindle.widthPixels, 1.6);
});

test("a hardcover's full wrap in the prompt matches the KDP specs", async (t) => {
  const { api } = await newProject(t);
  await callJson(api, "book_chapter_create", { title: "Eins", synopsis: "s", content: "# Eins\n\n" + "Wort ".repeat(50000) });
  await callJson(api, "book_cover_create_spec", {
    targetPlatform: "hardcover",
    mood: "m",
    colorPalette: ["c"],
    typography: { titleFont: "f", authorFont: "f" },
    imagery: "i",
    style: "s",
  });
  const prompt = await callJson(api, "book_cover_generate_prompt", { variant: "full-wrap" });
  const specs = await callJson(api, "book_cover_kdp_specs", { format: "hardcover" });
  assert.equal(prompt.dimensions.totalWidth, specs.hardcover.fullCoverWidthInches);
  assert.equal(prompt.dimensions.totalHeight, specs.hardcover.fullCoverHeightInches);
});

// ---------------------------------------------------------------------------
// Chapter order, titles, outline

test("creating at a position and reordering keep orders 1..n", async (t) => {
  const { api } = await newProject(t);
  for (const title of ["A", "B", "C"]) await callJson(api, "book_chapter_create", { title, synopsis: "s" });
  await callJson(api, "book_chapter_create", { title: "Neu", synopsis: "s", order: 2 });
  let list = (await callJson(api, "book_chapter_list", {})).chapters;
  assert.deepEqual(list.map((c) => [c.title, c.order]), [["A", 1], ["Neu", 2], ["B", 3], ["C", 4]]);

  const moved = await callJson(api, "book_chapter_reorder", { chapterId: "A", newOrder: 10 });
  assert.match(moved.message, /position 4 \(the last/);
  list = (await callJson(api, "book_chapter_list", {})).chapters;
  assert.deepEqual(list.map((c) => c.order), [1, 2, 3, 4]);
  assert.equal(list[3].title, "A");
  await assert.rejects(callJson(api, "book_chapter_reorder", { chapterId: "A", newOrder: 0 }), /whole number from 1/);
  await assert.rejects(callJson(api, "book_chapter_create", { title: "X", synopsis: "s", order: 1.5 }), /whole number from 1/);
});

test("a new title and new content in one update give the file the new heading", async (t) => {
  const { dir, api } = await newProject(t);
  await callJson(api, "book_chapter_create", { title: "Alt", synopsis: "s", content: "# Alt\n\nText." });
  const updated = await callJson(api, "book_chapter_update", {
    chapterId: "Alt",
    title: "Neu",
    content: "# Alt\n\nNeuer Text, ganz anders.",
  });
  assert.equal(read(dir, "ch-001"), "# Neu\n\nNeuer Text, ganz anders.");
  assert.ok(!(updated.warnings ?? []).some((w) => /heading/.test(w)), JSON.stringify(updated.warnings));
});

test("renaming one of two same-titled chapters renames only its outline entry", async (t) => {
  const { api } = await newProject(t);
  await callJson(api, "book_outline_set", {
    outline: [{ chapters: [
      { title: "Nacht", synopsis: "erste" },
      { title: "Tag", synopsis: "t" },
      { title: "Nacht", synopsis: "zweite" },
    ] }],
  });
  // Created and linked to the first "Nacht" entry.
  await callJson(api, "book_chapter_create", { title: "Nacht", synopsis: "s" });
  const stored = () =>
    JSON.parse(fs.readFileSync(path.join(process.env.BOOK_PROJECT_DIR, ".book-mcp", "outline.json"), "utf8")).acts[0].chapters;
  assert.deepEqual(stored().map((e) => e.chapterId ?? null), ["ch-001", null, null]);

  await callJson(api, "book_chapter_rename", { chapterId: "ch-001", title: "Mondnacht" });
  assert.deepEqual(
    stored().map((e) => [e.title, e.chapterId ?? null]),
    [["Mondnacht", "ch-001"], ["Tag", null], ["Nacht", null]],
    "the other Nacht entry keeps its title and stays unlinked"
  );
});

test("an outline title that is a number is found as a title", async (t) => {
  const { api } = await newProject(t);
  await callJson(api, "book_outline_set", {
    outline: [{ chapters: [{ title: "Anfang", synopsis: "a" }, { title: "1989", synopsis: "b" }] }],
  });
  const page = await callJson(api, "book_outline_get", { fromChapter: "1989", limit: 1 });
  assert.match(JSON.stringify(page), /"title":"1989"/);
  assert.doesNotMatch(JSON.stringify(page), /"title":"Anfang"/);
});

test("an outline update refuses to guess between two entries of the same title", () => {
  const { entryByTitle } = require("../dist-tsc/outline/link");
  const entries = [{ entry: { title: "Nacht" } }, { entry: { title: "Nacht" } }];
  assert.throws(() => entryByTitle(entries, "Nacht"), /2 outline entries are titled "Nacht"/);
});

// ---------------------------------------------------------------------------
// Story bible

test("a partial voice profile and a new milestone merge into what is stored", async (t) => {
  const { api } = await newProject(t);
  await callJson(api, "book_chapter_create", { title: "Eins", synopsis: "s" });
  await callJson(api, "book_chapter_create", { title: "Zwei", synopsis: "s" });
  await callJson(api, "book_character_add", {
    name: "Mara",
    role: "protagonist",
    description: "d",
    voiceProfile: { vocabulary: "knapp", sentenceLength: "clipped", verbalTics: ["Na"] },
    arc: { want: "Ruhe", lie: "Allein ist sicher", milestones: [{ chapterId: "ch-001", note: "flieht" }] },
  });
  const updated = await callJson(api, "book_character_update", {
    characterId: "Mara",
    updates: {
      voiceProfile: { neverSays: ["okay"] },
      arc: { lie: "", milestones: [{ chapterId: "ch-002", note: "bleibt" }] },
    },
  });
  const c = updated.character;
  assert.deepEqual(
    [c.voiceProfile.vocabulary, c.voiceProfile.sentenceLength, c.voiceProfile.verbalTics, c.voiceProfile.neverSays],
    ["knapp", "clipped", ["Na"], ["okay"]]
  );
  assert.equal(c.arc.want, "Ruhe");
  assert.equal(c.arc.lie, undefined);
  assert.deepEqual(c.arc.milestones.map((m) => m.chapterId), ["ch-001", "ch-002"]);
});

test("relationships are stored by character id", async (t) => {
  const { api } = await newProject(t);
  const mara = await callJson(api, "book_character_add", { name: "Mara", role: "protagonist", description: "d" });
  const kell = await callJson(api, "book_character_add", {
    name: "Kell",
    role: "supporting",
    description: "d",
    relationships: [{ characterId: "Mara", nature: "Schwester" }, { characterId: "Niemand", nature: "?" }],
  });
  assert.deepEqual(kell.character.relationships.map((r) => r.characterId), [mara.character.id, "Niemand"]);
  assert.ok(kell.warnings.some((w) => /Niemand/.test(w)));
});

test("a character rename reaches its own description, arc and the thread keywords", async (t) => {
  const { api } = await newProject(t, "en");
  await callJson(api, "book_character_add", {
    name: "Mara",
    role: "protagonist",
    description: "Mara is tall.",
    arc: { want: "Mara wants out" },
  });
  await callJson(api, "book_chapter_create", { title: "Eins", synopsis: "s" });
  await callJson(api, "book_plot_thread_add", { title: "Escape", openedIn: "Eins", summary: "s", keywords: ["Mara"] });
  await callJson(api, "book_character_rename", { characterId: "Mara", newName: "Lisa" });
  const bible = JSON.parse(fs.readFileSync(path.join(process.env.BOOK_PROJECT_DIR, ".book-mcp", "story-bible.json"), "utf8"));
  const lisa = bible.characters.find((c) => c.name === "Lisa");
  assert.equal(lisa.description, "Lisa is tall.");
  assert.equal(lisa.arc.want, "Lisa wants out");
  assert.deepEqual(bible.plotThreads.map((t) => t.keywords), [["Lisa"]]);
});

// ---------------------------------------------------------------------------
// Text utilities

test("an insert into a CRLF chapter keeps CRLF", () => {
  const { insertParagraphs } = require("../dist-tsc/utils/splice-paragraphs");
  assert.equal(
    insertParagraphs("# T\r\n\r\nEins.\r\n\r\nZwei.\r\n", "Neu.", { afterParagraph: 2 }).next,
    "# T\r\n\r\nEins.\r\n\r\nNeu.\r\n\r\nZwei.\r\n"
  );
});

test("private-use characters the author typed survive the Markdown renderer", () => {
  const { markdownToHtml } = require("../dist-tsc/utils/markdown");
  assert.equal(markdownToHtml("a\\*b  *c*"), "<p>a*b  <em>c</em></p>");
});

test("snippets never cut an emoji in half", () => {
  const { safeSlice, condense } = require("../dist-tsc/utils/match");
  const text = "ab😀cd";
  assert.equal(safeSlice(text, 3, 6), "cd");
  assert.equal(safeSlice(text, 0, 3), "ab");
  assert.equal(condense("x😀y", 2), "x…");
});
