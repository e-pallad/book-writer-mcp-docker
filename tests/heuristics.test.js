// Dialogue, continuity and timeline heuristics from the full-codebase review
// (batch C). Every case is ordinary prose that a check used to read wrong.

const test = require("node:test");
const assert = require("node:assert/strict");

const { collectTools, callJson } = require("./helpers/tools");
const { useTempProject, cleanup } = require("./helpers/project");
const voice = require("../dist-tsc/tools/voice");
const { checkCharacters, checkScenePov, namesOf } = require("../dist-tsc/tools/continuity-rules");
const { checkTimeline } = require("../dist-tsc/tools/timeline-continuity");
const { findCharacter } = require("../dist-tsc/storage/bible");
const { findSubstituteSpellings } = require("../dist-tsc/prose/substitute-spelling");
const { de } = require("../dist-tsc/lang/de");
const { en } = require("../dist-tsc/lang/en");

const character = (name, extra = {}) => ({
  id: extra.id ?? `c-${name}`,
  name,
  aliases: [],
  traits: [],
  role: "protagonist",
  description: "",
  backstory: "",
  relationships: [],
  notes: "",
  ...extra,
});
const bibleOf = (...characters) => ({ characters, settings: [], themes: [], plotThreads: [] });

// ---------------------------------------------------------------------------
// Quotes and speakers

test("German inner quotes and apostrophes do not swallow the dialogue", () => {
  const lines = voice.extractDialogue(
    "„Er hat ‚nein‘ gesagt“, sagte Anna. „Na, dann geht’s eben nicht“, antwortete Tom.",
    de
  );
  assert.deepEqual(lines.map((l) => [l.text, l.speaker]), [
    ["Er hat ‚nein‘ gesagt", "Anna"],
    ["Na, dann geht’s eben nicht", "Tom"],
  ]);
});

test("an apostrophe inside British single-quoted speech does not end it", () => {
  const passage = "‘I can’t believe it, I thought you were dead,’ she said.";
  assert.deepEqual(voice.extractDialogue(passage, en).map((l) => l.text), ["I can’t believe it, I thought you were dead,"]);
  assert.doesNotMatch(voice.narrationOnly(passage), /thought/);
});

test("speakers: German word order, titles, determiners, the cast's own names", () => {
  const tags = (text, rules, cast = []) => voice.speakerTagsIn(text, rules, cast);
  assert.deepEqual(tags("Kopfschüttelnd sagte Anna: »Nein.«", de), ["Anna"]);
  assert.deepEqual(tags("Lächelnd rief Anna: »Ja.«", de), ["Anna"]);
  assert.equal(voice.speakerTagIn("Anna fragte Tom: »Wo?«", de, ["Anna", "Tom"]), "Anna");
  assert.deepEqual(tags("»Gut«, sagte Frau Berger.", de), ["Berger"]);
  assert.deepEqual(tags('"Fine," said Mrs. Hale.', en), ["Hale"]);
  assert.deepEqual(tags("the Captain said no.", en), []);
  assert.deepEqual(tags("Nobody answered. Someone called. Everyone said yes.", en), []);
  // "will" and "ernst" are ordinary words — unless the cast has a Will or an Ernst.
  assert.deepEqual(tags("“Come on,” Will said.", en), []);
  assert.deepEqual(tags("“Come on,” Will said.", en, ["Will"]), ["Will"]);
  assert.deepEqual(tags("»Komm«, sagte Ernst.", de, ["Ernst Mahler"]), ["Ernst"]);
  assert.deepEqual(tags("Dann sagte er nichts.", de), []);
});

test("an opening adverb is no unregistered speaker", () => {
  const flags = checkCharacters("Kopfschüttelnd sagte Anna: »Nein.«", bibleOf(character("Anna")), de, "ch-001").flags;
  assert.deepEqual(flags.filter((f) => f.code === "unregistered_speaker"), []);
});

test("titles and function words are not name parts", () => {
  const english = namesOf(character("Mrs. Hale"), en);
  assert.ok(english.includes("Hale"));
  assert.ok(!english.some((n) => /^Mrs\.?$/.test(n)), JSON.stringify(english));
  const german = namesOf(character("Kurt Brenner", { aliases: ["der Alte", "Herr Brenner"] }), de);
  assert.ok(german.includes("Alte") && german.includes("Brenner"));
  assert.ok(!german.some((n) => /^(?:der|Herr)$/i.test(n)), JSON.stringify(german));
});

// ---------------------------------------------------------------------------
// Traits

test("a trait contradiction needs the opposite to describe the character", () => {
  const flagged = (text, rules, name, traits) =>
    checkCharacters(text, bibleOf(character(name, { traits })), rules, "ch-001").flags.filter(
      (f) => f.code === "trait_contradiction"
    );
  assert.equal(flagged("Anna betrat das alte Haus.", de, "Anna", ["jung"]).length, 0);
  assert.equal(flagged("Mara stood by the tall window.", en, "Mara", ["short-tempered"]).length, 0);
  assert.equal(flagged("Mara was tall.", en, "Mara", ["not tall"]).length, 0);
  assert.equal(flagged("I will not wait for the short bus.", en, "Will", ["tall"]).length, 0);
  assert.equal(flagged("Er sah ihn ernst an. Der kleine Hund bellte.", de, "Ernst Mahler", ["groß"]).length, 0);

  const real = flagged("Anna war alt und müde.", de, "Anna", ["jung"]);
  assert.equal(real.length, 1);
  assert.equal(real[0].severity, "warning");
  assert.equal(flagged("Die alte Anna lachte.", de, "Anna", ["jung"]).length, 1);
  assert.equal(flagged("Will was short and angry.", en, "Will", ["tall"]).length, 1);
  assert.equal(flagged("Mara, die kleine Frau vom Kai, wartete.", de, "Mara", ["groß"]).length, 1);
});

test("names are matched case-sensitively: the rose garden does not name Rose", () => {
  const rose = character("Rose", { id: "c1" });
  const flags = checkScenePov(
    [{ scene: { index: 1, text: "She walked through the rose garden." }, meta: { pov: "c1" } }],
    bibleOf(rose),
    "ch-001"
  );
  assert.equal(flags[0]?.code, "scene_pov_not_named");
});

// ---------------------------------------------------------------------------
// Timeline

function timeline(content, events, rules = de) {
  const registry = {
    chapters: [
      { id: "ch-001", title: "Eins", order: 1, filename: "a", status: "draft", wordCount: 1, synopsis: "", updatedAt: "" },
      { id: "ch-002", title: "Zwei", order: 2, filename: "b", status: "draft", wordCount: 1, synopsis: "", updatedAt: "" },
    ],
  };
  const full = events.map((e, i) => ({ id: `e${i}`, characterIds: [], notes: "", event: `E${i}`, ...e }));
  return checkTimeline(full[0]?.chapterId ?? "ch-002", content, registry, bibleOf(), full, rules).flags;
}

test("two logged days in one chapter do not contradict each other", () => {
  const flags = timeline("Am Freitag spät. Am Samstag früh.", [
    { chapterId: "ch-002", inStoryTime: "Freitagnacht" },
    { chapterId: "ch-002", inStoryTime: "Samstagmorgen" },
  ]);
  assert.deepEqual(flags.filter((f) => f.code === "timeline_weekday"), []);
});

test("a day named in dialogue is not a contradiction", () => {
  const flags = timeline("Es war Samstag. »Wir sehen uns am Montag«, sagte sie.", [
    { chapterId: "ch-002", inStoryTime: "Samstag, 23 Uhr" },
  ]);
  assert.deepEqual(flags.filter((f) => f.code === "timeline_weekday"), []);
});

test("German weekday compounds are read as day and time", () => {
  const flags = timeline("Am Freitagabend kam sie an.", [{ chapterId: "ch-002", inStoryTime: "Samstagabend, 23 Uhr" }]);
  const weekday = flags.filter((f) => f.code === "timeline_weekday");
  assert.equal(weekday.length, 1);
  assert.match(weekday[0].description, /freitag/i);
});

test("a flashback marked in the notes is no chronology error", () => {
  const events = [
    { chapterId: "ch-002", sortKey: "1990", notes: "Rückblende auf die Kindheit" },
    { chapterId: "ch-001", sortKey: "2020" },
  ];
  assert.deepEqual(timeline("Text.", events).filter((f) => f.code === "timeline_chronology"), []);
  events[0].notes = "";
  assert.equal(timeline("Text.", events).filter((f) => f.code === "timeline_chronology").length, 1);
});

// ---------------------------------------------------------------------------
// Story bible lookups

test("a name wins over an alias, and two characters of one name are not guessed between", () => {
  const tamara = character("Tamara Voss", { id: "c1", aliases: ["Mara"] });
  const mara = character("Mara", { id: "c2" });
  assert.equal(findCharacter(bibleOf(tamara, mara), "Mara").id, "c2");
  assert.throws(
    () => findCharacter(bibleOf(character("Anna", { id: "a1" }), character("Anna", { id: "a2" })), "Anna"),
    /Several characters are named "Anna"/
  );
});

test("adding a second character of the same name warns", async (t) => {
  const dir = useTempProject();
  t.after(() => cleanup(dir));
  const api = collectTools(
    require("../dist-tsc/tools/manuscript").registerManuscriptTools,
    require("../dist-tsc/tools/storybible").registerStoryBibleTools
  );
  await callJson(api, "book_init", { title: "T", author: "A", genre: "G", language: "de" });
  await callJson(api, "book_character_add", { name: "Anna", role: "protagonist", description: "d" });
  const second = await callJson(api, "book_character_add", { name: "Anna", role: "minor", description: "d" });
  assert.ok(second.warnings.some((w) => /already has the name "Anna"/.test(w)), JSON.stringify(second.warnings));
});

// ---------------------------------------------------------------------------
// German passive and spelling

test("German future tense and ge- words are not passive", () => {
  const passive = (text) => text.match(new RegExp(de.passive.source, "gu")) ?? [];
  assert.deepEqual(
    passive("Morgen wird er gehen. Sie werden gewinnen. Was wird geschehen? Sie wurde gegen Mittag wach. Ihm wurden Gedanken klar."),
    []
  );
  assert.equal(passive("Die Tür wurde geöffnet. Sie wurden gerufen. Er wurde von allen gelobt.").length, 3);
});

test("compounds are not umlauts spelled out, and Swiss German keeps its ss", () => {
  const words = (text, options) => findSubstituteSpellings(text, undefined, options).map((h) => h.word);
  assert.deepEqual(words("Kameraeinstellung Mikroelektronik Europaebene Weissagung Eissorte ueber"), ["ueber"]);
  assert.deepEqual(words("Strasse heiss ueber", { eszett: false }), ["ueber"]);
  assert.deepEqual(words("Strasse heiss"), ["Strasse", "heiss"]);
});

test("a style sheet entry that ignores case does not list the preferred form as a variant", async (t) => {
  const dir = useTempProject();
  t.after(() => cleanup(dir));
  const api = collectTools(
    require("../dist-tsc/tools/manuscript").registerManuscriptTools,
    require("../dist-tsc/tools/revision").registerRevisionTools
  );
  await callJson(api, "book_init", { title: "T", author: "A", genre: "G", language: "de" });
  const added = await callJson(api, "book_stylesheet_add", {
    preferred: "E-Mail",
    variants: ["e-mail", "Email"],
    caseSensitive: false,
  });
  assert.deepEqual(added.entries[0].variants, ["Email"]);
});
