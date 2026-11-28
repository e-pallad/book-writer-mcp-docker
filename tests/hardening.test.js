// Security and data-loss fixes from the full-codebase review.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { collectTools, callJson } = require("./helpers/tools");
const { useTempProject, cleanup } = require("./helpers/project");

function tools() {
  const m = (n) => require(`../dist-tsc/tools/${n}`);
  return collectTools(
    m("manuscript").registerManuscriptTools,
    m("book-edit").registerBookEditTools,
    m("storybible").registerStoryBibleTools,
    m("export").registerExportTools,
    m("dashboard").registerDashboardTools,
    m("preview").registerPreviewTools,
    m("outline").registerOutlineTools,
    m("author").registerAuthorTools
  );
}

async function newProject(t, language = "de") {
  const dir = useTempProject();
  t.after(() => cleanup(dir));
  const api = tools();
  await callJson(api, "book_init", { title: "T", author: "A", genre: "G", language });
  return { dir, api };
}

const chapterFile = (dir, id) =>
  path.join(dir, "chapters", fs.readdirSync(path.join(dir, "chapters")).find((f) => f.startsWith(id)));

// ---------------------------------------------------------------------------
// Output paths

test("exports write inside the project only", async (t) => {
  const { dir, api } = await newProject(t);
  await callJson(api, "book_chapter_create", { title: "Eins", synopsis: "s", content: "# Eins\n\nText." });

  const outside = path.join(os.tmpdir(), `outside-${process.pid}-${Date.now()}.md`);
  await assert.rejects(callJson(api, "book_export_markdown", { outputPath: outside }), /inside the project folder/);
  assert.equal(fs.existsSync(outside), false);
  await assert.rejects(callJson(api, "book_export_markdown", { outputPath: "../escape.md" }), /inside the project folder/);
  await assert.rejects(callJson(api, "book_export_markdown", { outputPath: ".book-mcp/registry.md" }), /holds the book itself/);
  await assert.rejects(callJson(api, "book_export_markdown", { outputPath: "chapters/x.md" }), /holds the book itself/);
  await assert.rejects(callJson(api, "book_export_markdown", { outputPath: "run.js" }), /must end in \.md/);
  await assert.rejects(callJson(api, "book_dashboard_export", { outputPath: "/etc/x.html" }), /inside the project folder/);

  // Relative paths land in the project, folders are created.
  const relative = await callJson(api, "book_export_markdown", { outputPath: "exports/draft.md" });
  assert.equal(relative.outputPath, path.join(fs.realpathSync(dir), "exports", "draft.md"));
  assert.ok(fs.existsSync(path.join(dir, "exports", "draft.md")));
  const preview = await callJson(api, "book_preview", {});
  assert.ok(fs.existsSync(preview.outputPath));
});

test("a symlink out of the project is not a way out", async (t) => {
  const { dir, api } = await newProject(t);
  await callJson(api, "book_chapter_create", { title: "Eins", synopsis: "s", content: "# Eins\n\nText." });
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "elsewhere-"));
  t.after(() => cleanup(elsewhere));
  fs.symlinkSync(elsewhere, path.join(dir, "link"));
  await assert.rejects(callJson(api, "book_export_markdown", { outputPath: "link/out.md" }), /inside the project folder/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

// ---------------------------------------------------------------------------
// book_init and chapter files

test("book_init refuses an existing project, and the chapters survive", async (t) => {
  const { dir, api } = await newProject(t);
  await callJson(api, "book_chapter_create", { title: "Anfang", synopsis: "s", content: "# Anfang\n\nWertvolle Prosa." });
  await assert.rejects(
    callJson(api, "book_init", { title: "T", author: "A", genre: "G", language: "de" }),
    /already holds a book project/
  );
  const list = await callJson(api, "book_chapter_list", {});
  assert.equal(list.chapters.length, 1);
  assert.match(fs.readFileSync(chapterFile(dir, "ch-001"), "utf8"), /Wertvolle Prosa/);
});

test("a stray chapter file is never written over, and its id is not handed out", async (t) => {
  const { dir, api } = await newProject(t);
  // A file no registered chapter owns, e.g. left by a lost registry.
  fs.writeFileSync(path.join(dir, "chapters", "ch-001-anfang.md"), "# Anfang\n\nAlte Prosa.");
  const created = await callJson(api, "book_chapter_create", { title: "Anfang", synopsis: "s" });
  assert.equal(created.chapterId, "ch-002");
  assert.equal(fs.readFileSync(path.join(dir, "chapters", "ch-001-anfang.md"), "utf8"), "# Anfang\n\nAlte Prosa.");
});

test("book_init rejects a target of zero words", async (t) => {
  const dir = useTempProject();
  t.after(() => cleanup(dir));
  await assert.rejects(
    callJson(tools(), "book_init", { title: "T", author: "A", genre: "G", targetWordCount: 0 }),
    /positive number/
  );
});

test("a rename that fails at the outline puts the file back", async (t) => {
  const { dir, api } = await newProject(t);
  await callJson(api, "book_chapter_create", { title: "Alt", synopsis: "s", content: "# Alt\n\nProsa bleibt." });
  fs.writeFileSync(path.join(dir, ".book-mcp", "outline.json"), "{ not json");

  await assert.rejects(callJson(api, "book_chapter_rename", { chapterId: "Alt", title: "Neu" }), /Corrupted/);
  const files = fs.readdirSync(path.join(dir, "chapters"));
  assert.deepEqual(files, ["ch-001-alt.md"]);
  assert.equal(fs.readFileSync(path.join(dir, "chapters", "ch-001-alt.md"), "utf8"), "# Alt\n\nProsa bleibt.");
  const read = await callJson(api, "book_chapter_read", { chapterId: "Alt" });
  assert.match(read.content, /Prosa bleibt/);
});

test("book_chapter_update refuses to write when a counted chapter's file is missing", async (t) => {
  const { dir, api } = await newProject(t);
  await callJson(api, "book_chapter_create", { title: "Eins", synopsis: "s", content: "# Eins\n\nViele Worte hier." });
  fs.renameSync(chapterFile(dir, "ch-001"), path.join(dir, "moved.md"));
  await assert.rejects(callJson(api, "book_chapter_update", { chapterId: "Eins", content: "# Eins\n\nNeu." }), /is missing/);
  assert.deepEqual(fs.readdirSync(path.join(dir, "chapters")), []);
});

// ---------------------------------------------------------------------------
// Character rename

test("renames run in one pass and respect hyphenated names", () => {
  const { renameIn } = require("../dist-tsc/tools/book-edit");
  const run = (text, renames) => renameIn(text, renames).text;
  assert.equal(
    run("Mara Vance kam. Vance lachte.", [
      { from: "Mara Vance", to: "Mara Vance-Reed" },
      { from: "Vance", to: "Vance-Reed" },
    ]),
    "Mara Vance-Reed kam. Vance-Reed lachte."
  );
  assert.equal(
    run("Anna Berg sah Berg und Anna.", [
      { from: "Anna Berg", to: "Berg Anna" },
      { from: "Anna", to: "Berg" },
      { from: "Berg", to: "Anna" },
    ]),
    "Berg Anna sah Anna und Berg."
  );
  assert.equal(run("Mara-Lena und Mara.", [{ from: "Mara", to: "Lisa" }]), "Mara-Lena und Lisa.");
  // A dash with no letter after it still ends the name.
  assert.equal(run("»Mara-«, rief sie. Mara's Hut.", [{ from: "Mara", to: "Lisa" }]), "»Lisa-«, rief sie. Lisa's Hut.");
});

test("book_character_rename in a German book warns that parts also hit nouns", async (t) => {
  const { dir, api } = await newProject(t);
  await callJson(api, "book_character_add", { name: "Paul Wolf", role: "protagonist", description: "d" });
  await callJson(api, "book_chapter_create", { title: "Eins", synopsis: "s", content: "# Eins\n\nPaul Wolf sah den Wolf." });
  const dry = await callJson(api, "book_character_rename", { characterId: "Paul Wolf", newName: "Paul Fuchs", dryRun: true });
  assert.match(dry.partsWarning, /"Wolf" → "Fuchs"/);
  // A dry run writes nothing.
  assert.equal(fs.readFileSync(chapterFile(dir, "ch-001"), "utf8"), "# Eins\n\nPaul Wolf sah den Wolf.");

  // An English book gets no such warning: there "wolf" is lowercase.
  const english = await newProject(t, "en");
  await callJson(english.api, "book_character_add", { name: "Paul Wolf", role: "protagonist", description: "d" });
  const en = await callJson(english.api, "book_character_rename", { characterId: "Paul Wolf", newName: "Paul Fox", dryRun: true });
  assert.equal(en.partsWarning, undefined);
});

// ---------------------------------------------------------------------------
// Patterns that used to hang the server

test("headings and placeholders parse in linear time", () => {
  const { parseBlocks, leadingHeadingText } = require("../dist-tsc/utils/markdown");
  const { findPlaceholders } = require("../dist-tsc/utils/placeholders");
  let start = Date.now();
  parseBlocks("# a" + " ".repeat(20000) + "x");
  leadingHeadingText("# a" + " ".repeat(20000) + "x");
  findPlaceholders("[TODO" + " ".repeat(20000) + "x");
  assert.ok(Date.now() - start < 500, `took ${Date.now() - start} ms`);

  // Closing hashes only after a blank, as in CommonMark.
  assert.equal(parseBlocks("# Kapitel C#")[0].text, "Kapitel C#");
  assert.equal(parseBlocks("# Titel ##")[0].text, "Titel");
  assert.equal(leadingHeadingText("# Eins\r\n\r\nText"), "Eins");
  assert.deepEqual(findPlaceholders("Er kam [TODO:   Datum prüfen ] an.").map((p) => p.note), ["Datum prüfen"]);
});

test("diffs of a rewritten chapter stay quick", () => {
  const { diffStats } = require("../dist-tsc/utils/diff");
  const before = Array.from({ length: 3000 }, (_, i) => `a${i}`).join("\n");
  const after = Array.from({ length: 3000 }, (_, i) => `b${i}`).join("\n");
  const start = Date.now();
  assert.deepEqual(diffStats(before, after), { added: 3000, removed: 3000 });
  assert.ok(Date.now() - start < 1500, `took ${Date.now() - start} ms`);
});

// ---------------------------------------------------------------------------
// Network-facing checks

test("the preview answers only to localhost, IP addresses and listed hosts", () => {
  const { isAllowedHost } = require("../dist-tsc/preview/server");
  for (const host of ["localhost:3457", "127.0.0.1:3457", "192.168.1.20:3457", "[::1]:3457", "app.localhost"]) {
    assert.ok(isAllowedHost(host, []), host);
  }
  for (const host of ["evil.example:3457", "nas.local:3457", undefined, ""]) {
    assert.ok(!isAllowedHost(host, []), String(host));
  }
  assert.ok(isAllowedHost("NAS.local:3457", ["nas.local"]));
});

test("the LinkedIn import fetches only from linkedin.com", async (t) => {
  const { isLinkedInUrl } = require("../dist-tsc/tools/author");
  assert.ok(isLinkedInUrl("https://www.linkedin.com/in/someone"));
  assert.ok(isLinkedInUrl("https://de.linkedin.com/in/someone/"));
  for (const url of [
    "http://www.linkedin.com/in/x",
    "https://linkedin.com.evil.example/in/x",
    "https://evil.example/?linkedin.com",
    "http://169.254.169.254/latest/meta-data",
    "https://user@www.linkedin.com/in/x",
    "https://www.linkedin.com:8443/in/x",
    "not a url",
  ]) {
    assert.ok(!isLinkedInUrl(url), url);
  }
  const { api } = await newProject(t);
  await assert.rejects(
    callJson(api, "book_author_from_linkedin", { linkedinUrl: "http://localhost:3456/health" }),
    /not a LinkedIn profile URL/
  );
});

test("numeric entities outside Unicode are left as written", () => {
  const { decodeHtmlEntities } = require("../dist-tsc/utils/text");
  assert.equal(decodeHtmlEntities("a&#99999999;b&#xD800;c&#228;"), "a&#99999999;b&#xD800;cä");
});

// ---------------------------------------------------------------------------
// The OAuth passphrase

function fakeRes() {
  const res = { statusCode: 200, headers: {}, body: "", redirectedTo: null };
  res.status = (code) => ((res.statusCode = code), res);
  res.setHeader = (k, v) => ((res.headers[k.toLowerCase()] = v), res);
  res.send = (body) => ((res.body = body), res);
  res.redirect = (url) => ((res.redirectedTo = url), res);
  return res;
}

function provider(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-"));
  t.after(() => cleanup(dir));
  const { OAuthStore } = require("../dist-tsc/auth/store");
  const { BookOAuthProvider } = require("../dist-tsc/auth/provider");
  return new BookOAuthProvider({
    store: new OAuthStore(path.join(dir, "oauth.json")),
    passphrase: "right horse battery",
    resourceUrl: "https://book.example/mcp",
  });
}

async function startLogin(p) {
  const res = fakeRes();
  await p.authorize(
    { client_id: "c1", client_name: "Claude", redirect_uris: ["https://evil.example/cb"] },
    { redirectUri: "https://evil.example/cb", codeChallenge: "x", scopes: [] },
    res
  );
  return { authId: /name="auth_id" value="([^"]+)"/.exec(res.body)[1], page: res };
}

function consent(p, authId, passphrase) {
  const res = fakeRes();
  p.handleConsent({ body: { auth_id: authId, passphrase } }, res);
  return res;
}

test("the consent page shows where access goes and cannot be framed", async (t) => {
  const { page } = await startLogin(provider(t));
  assert.match(page.body, /Access will be sent to <strong>evil\.example<\/strong>/);
  assert.equal(page.headers["x-frame-options"], "DENY");
  assert.equal(page.headers["cache-control"], "no-store");
});

test("a login is dropped after five wrong passphrases", async (t) => {
  const p = provider(t);
  const { authId } = await startLogin(p);
  for (let i = 0; i < 4; i++) assert.equal(consent(p, authId, "guess").statusCode, 401);
  assert.match(consent(p, authId, "guess").body, /Too many wrong passphrases for this login/);
  // Even the right passphrase no longer works for that login.
  const late = consent(p, authId, "right horse battery");
  assert.equal(late.statusCode, 400);
  assert.equal(late.redirectedTo, null);

  const fresh = await startLogin(p);
  assert.ok(consent(p, fresh.authId, "right horse battery").redirectedTo.startsWith("https://evil.example/cb?code="));
});

test("twenty wrong passphrases across logins close the form for a while", async (t) => {
  const p = provider(t);
  for (let i = 0; i < 5; i++) {
    const { authId } = await startLogin(p);
    for (let j = 0; j < 4; j++) consent(p, authId, "guess");
  }
  const { authId } = await startLogin(p);
  const blocked = consent(p, authId, "right horse battery");
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.redirectedTo, null);
  assert.ok(Number(blocked.headers["retry-after"]) > 0);
});

// ---------------------------------------------------------------------------
// The notes file, shared with the preview process

test("notes wait for another process's lock file, and a stale one is cleared", async (t) => {
  const { dir } = await newProject(t);
  const { updateNotes, getNotes } = require("../dist-tsc/storage/filestore");
  const lock = path.join(dir, ".book-mcp", "notes.json.lock");

  fs.writeFileSync(lock, "12345");
  let done = false;
  const pending = updateNotes((n) => { n.notes.push({ id: "n1" }); }).then(() => (done = true));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(done, false, "waits while the lock file is held");
  fs.rmSync(lock);
  await pending;
  assert.equal(getNotes().notes.length, 1);
  assert.equal(fs.existsSync(lock), false);

  fs.writeFileSync(lock, "12345");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  await updateNotes((n) => { n.notes.push({ id: "n2" }); });
  assert.equal(getNotes().notes.length, 2);
});
