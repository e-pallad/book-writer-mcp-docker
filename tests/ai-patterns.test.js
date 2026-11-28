const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { collectTools, callJson } = require("./helpers/tools");
const { useTempProject, cleanup } = require("./helpers/project");
const { analyzeAiPatterns } = require("../dist-tsc/prose/ai-patterns");
const { analyzeProse } = require("../dist-tsc/prose/analyze");
const { de } = require("../dist-tsc/lang/de");
const { en } = require("../dist-tsc/lang/en");

function tools() {
  const m = (n) => require(`../dist-tsc/tools/${n}`);
  return collectTools(
    m("manuscript").registerManuscriptTools,
    m("revision").registerRevisionTools,
    m("styleguide").registerStyleGuideTools
  );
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

async function newProject(t, language, guide = GUIDE) {
  const dir = useTempProject();
  t.after(() => cleanup(dir));
  const api = tools();
  await callJson(api, "book_init", { title: "T", author: "A", genre: "G", language });
  if (guide) await callJson(api, "book_style_set", guide);
  return { dir, api };
}

const EN_TEXT = [
  "There was an unspoken agreement between them. He felt the weight of it settle on his shoulders, a sense of dread and a mix of fear and hope.",
  "A hint of rain hung in the air. The crate had a weight of forty pounds. She seemed tired, and the door appeared to open on its own.",
  "His realisation came slowly: the movement of the boats, the darkness, the stillness of the harbour. At that moment the station clock struck nine.",
].join("\n\n");

const DE_TEXT = [
  "Zwischen ihnen lag eine unausgesprochene Abmachung. Das Gewicht der Worte drückte auf ihre Schultern, eine Mischung aus Angst und Hoffnung.",
  "Ein Hauch von Regen lag in der Luft. Sie hatte ein Gefühl von Leere. Er schien müde, und die Stadt wirkte verlassen. Die Lichter schienen hell.",
  "Die Bedeutung der Begegnung, die Dunkelheit und die Einsamkeit blieben. Beim Warten las sie die Zeitung. Das Mädchen kam zum Essen.",
].join("\n\n");

// ---------------------------------------------------------------------------
// The patterns, language by language

test("English: LAMP phrases are counted, each hit with its paragraph and context", () => {
  const report = analyzeAiPatterns(EN_TEXT, en);
  const counts = Object.fromEntries(report.phrases.map((p) => [p.phrase, p.count]));
  assert.deepEqual(counts, { "weight of": 2, unspoken: 1, "sense of": 1, "a mix of": 1, "a hint of": 1 });
  assert.equal(report.phraseTotal, 6);
  // Literal and figurative "weight of" are both reported; the author judges.
  const weight = report.phrases.find((p) => p.phrase === "weight of");
  assert.deepEqual(weight.hits.map((h) => h.paragraph), [1, 2]);
  assert.match(weight.hits[1].context, /forty pounds/);
  assert.match(report.note, /sometimes exactly right/);
});

test("English: nominalisations per thousand words, concrete nouns left out", () => {
  const report = analyzeAiPatterns(EN_TEXT, en);
  const words = report.nominalisations.top.map((n) => n.word.toLowerCase());
  for (const w of ["agreement", "realisation", "movement", "darkness", "stillness"]) assert.ok(words.includes(w), w);
  assert.ok(!words.includes("moment") && !words.includes("station"), JSON.stringify(words));
  assert.equal(report.nominalisations.count, 5);
  assert.ok(report.nominalisations.perThousand > 0);
});

test("English: hedging verbs are counted with excerpts", () => {
  const report = analyzeAiPatterns(EN_TEXT, en);
  assert.equal(report.hedges.count, 2);
  assert.deepEqual(report.hedges.hits.map((h) => h.match), ["seemed", "appeared to"]);
  assert.match(report.hedges.hits[0].context, /She seemed tired/);
});

test("German: transferred phrases, inflected forms included", () => {
  const report = analyzeAiPatterns(DE_TEXT, de);
  const counts = Object.fromEntries(report.phrases.map((p) => [p.phrase, p.count]));
  assert.deepEqual(counts, {
    unausgesprochen: 1,
    Gewicht: 1,
    "Mischung aus": 1,
    "ein Hauch": 1,
    "ein Gefühl von": 1,
  });
});

test("German: -ung/-heit/-keit and nominalised infinitives, not diminutives or concrete nouns", () => {
  const report = analyzeAiPatterns(DE_TEXT, de);
  const words = report.nominalisations.top.map((n) => n.word);
  for (const w of ["Bedeutung", "Begegnung", "Dunkelheit", "Einsamkeit", "Warten", "Essen", "Hoffnung"]) {
    assert.ok(words.includes(w), `${w} in ${JSON.stringify(words)}`);
  }
  assert.ok(!words.includes("Zeitung"), "a newspaper is a thing");
  assert.ok(!words.includes("Mädchen"), "-chen is a diminutive, not an infinitive");
  // Lowercase is never a noun in German.
  assert.equal(analyzeAiPatterns("Sie ging zum gehen.", de).nominalisations.count, 0);
});

test("German: schien/schienen/wirkte/wirkten, but not light that shines", () => {
  const report = analyzeAiPatterns(DE_TEXT, de);
  // "Die Lichter schienen hell" is shining, not seeming.
  assert.deepEqual(report.hedges.hits.map((h) => h.match), ["schien", "wirkte"]);

  const count = (s) => analyzeAiPatterns(s, de).hedges.count;
  for (const literal of ["Die Sonne schien.", "Draußen schien die Sonne hell.", "Der Mond schien durch das Fenster.", "Das Licht der Laterne schien."]) {
    assert.equal(count(literal), 0, literal);
  }
  for (const hedge of ["Er schien zu zögern.", "Sie schienen sich zu kennen.", "Die Stadt wirkte leer."]) {
    assert.equal(count(hedge), 1, hedge);
  }
});

test("German: compounds of a concrete head are excepted, derivations with verbal prefixes are not", () => {
  const counted = (noun) => analyzeAiPatterns(`Die ${noun} war da.`, de).nominalisations.count;
  const compounds = [
    "Tageszeitung", "Tageszeitungen", "Mietwohnung", "Fußbodenheizung", "Arbeitskleidung", "Waldlichtung",
    "Straßenkreuzung", "Stromrechnung", "Wasserleitung", "Abwasserleitung", "Hochspannungsleitung",
    "Schiffsladung", "Ritterrüstung", "Fernbedienung",
  ];
  for (const noun of compounds) assert.equal(counted(noun), 0, noun);
  // A head with nothing but verbal prefixes before it is a derivation of a
  // verb and still a nominalisation, as is "Be-g-leitung".
  const derived = [
    "Einladung", "Vorladung", "Entrüstung", "Aufrüstung", "Auszeichnung", "Abrechnung", "Berechnung",
    "Hochrechnung", "Bezeichnung", "Einleitung", "Anleitung", "Begleitung", "Weiterleitung",
  ];
  for (const noun of derived) assert.equal(counted(noun), 1, noun);

  const after = (phrase) => analyzeAiPatterns(`Sie war ${phrase} da.`, de).nominalisations.count;
  for (const phrase of ["zum Gemüsegarten", "zum Fischerhafen", "zum Vorgarten", "das Sofakissen"]) {
    assert.equal(after(phrase), 0, phrase);
  }
  for (const phrase of ["beim Ausgraben", "beim Abladen", "das Reisen", "das Kreisen"]) {
    assert.equal(after(phrase), 1, phrase);
  }
});

test("German: masculine and concrete nouns in -en after zum/beim/das are not infinitives", () => {
  const report = analyzeAiPatterns("Sie ging zum Hafen und zum Garten, das Kissen lag da. Beim Warten und zum Essen.", de);
  assert.deepEqual(report.nominalisations.top.map((n) => n.word), ["Warten", "Essen"]);
});

test("a language without AI pattern rules gets no section", () => {
  const { aiPatterns, ...rest } = en;
  assert.equal(analyzeAiPatterns(EN_TEXT, rest), null);
  assert.equal(analyzeProse(EN_TEXT, rest).aiPatterns, undefined);
});

test("paragraph numbers are those of the chapter file, headings and scene breaks counted", () => {
  // As book_chapter_read numbers them: 1 heading, 2 first, 3 scene break, 4 second.
  const chapter = "# One\n\nFirst paragraph.\n\n***\n\nSecond paragraph. She seemed tired, with a sense of loss.";
  const report = analyzeProse(chapter, en);
  assert.equal(report.aiPatterns.hedges.hits[0].paragraph, 4);
  assert.equal(report.aiPatterns.phrases[0].hits[0].paragraph, 4);

  const echo = analyzeProse("# One\n\nIntro.\n\n***\n\nThe harbour was grey. The harbour was cold. The harbour slept.", en);
  assert.equal(echo.repetitions.find((r) => r.word === "harbour").example.paragraph, 4);
});

// ---------------------------------------------------------------------------
// Limits

test("without limits only counts are reported, and no hint", () => {
  const report = analyzeAiPatterns(EN_TEXT, en, { wholeChapter: true });
  assert.deepEqual(report.hints, []);
  assert.equal(report.limits, undefined);
  const prose = analyzeProse(EN_TEXT, en);
  assert.ok(prose.aiPatterns);
  assert.ok(!prose.hints.some((h) => /limit/.test(h)), JSON.stringify(prose.hints));
});

test("limits turn into hints only when exceeded; the phrase limit only for a whole chapter", () => {
  const limits = { phrasesPerChapter: 3, nominalisationsPer1000: 1, hedgesPer1000: 1 };
  const chapter = analyzeAiPatterns(EN_TEXT, en, { limits, wholeChapter: true });
  assert.equal(chapter.hints.length, 3, JSON.stringify(chapter.hints));
  assert.match(chapter.hints[0], /6 stock phrases in this chapter \(limit 3\)/);
  assert.deepEqual(chapter.limits, limits);

  const passage = analyzeAiPatterns(EN_TEXT, en, { limits, wholeChapter: false });
  assert.ok(!passage.hints.some((h) => /stock phrases/.test(h)));
  assert.equal(passage.hints.length, 2);

  const generous = analyzeAiPatterns(EN_TEXT, en, {
    limits: { phrasesPerChapter: 50, nominalisationsPer1000: 500, hedgesPer1000: 500 },
    wholeChapter: true,
  });
  assert.deepEqual(generous.hints, []);

  // The hints reach the report's main list as well.
  const prose = analyzeProse(EN_TEXT, en, [], { limits, wholeChapter: true });
  assert.ok(prose.hints.some((h) => /Hedging verbs/.test(h)));
});

// ---------------------------------------------------------------------------
// Through the tools

test("book_prose_check reports aiPatterns and applies the style guide's limits to a chapter", async (t) => {
  const { api } = await newProject(t, "en", { ...GUIDE, aiPatternLimits: { phrasesPerChapter: 2 } });
  await callJson(api, "book_chapter_create", { title: "One", synopsis: "s", content: `# One\n\n${EN_TEXT}` });
  const chapter = await callJson(api, "book_prose_check", { chapterId: "One" });
  assert.equal(chapter.aiPatterns.phraseTotal, 6);
  assert.ok(chapter.hints.some((h) => /stock phrases in this chapter \(limit 2\)/.test(h)), JSON.stringify(chapter.hints));

  const passage = await callJson(api, "book_prose_check", { passage: EN_TEXT });
  assert.ok(!passage.hints.some((h) => /stock phrases/.test(h)), "the per-chapter limit is not applied to a passage");
});

test("a German book: book_prose_check counts the German patterns", async (t) => {
  const { api } = await newProject(t, "de");
  await callJson(api, "book_chapter_create", { title: "Eins", synopsis: "s", content: `# Eins\n\n${DE_TEXT}` });
  const checked = await callJson(api, "book_prose_check", { chapterId: "Eins" });
  assert.equal(checked.aiPatterns.phraseTotal, 5);
  assert.equal(checked.aiPatterns.hedges.count, 2);
  assert.ok(!checked.hints.some((h) => /limit/.test(h)));
});

test("book_style_check reports aiPatterns as hints, never as violations", async (t) => {
  const { api } = await newProject(t, "en", { ...GUIDE, aiPatternLimits: { hedgesPer1000: 1, phrasesPerChapter: 0 } });
  const checked = await callJson(api, "book_style_check", { passage: "She seemed tired. A sense of loss stayed with her." });
  assert.deepEqual(checked.violations, []);
  assert.equal(checked.score, "clean");
  assert.equal(checked.aiPatterns.hedges.count, 1);
  assert.equal(checked.aiPatterns.phraseTotal, 1);
  assert.ok(checked.aiPatterns.hints.some((h) => /Hedging verbs/.test(h)));
  assert.ok(!checked.aiPatterns.hints.some((h) => /stock phrases/.test(h)), "a passage is not a chapter");
});

test("an old book without aiPatternLimits loads unchanged and is only counted", async (t) => {
  const { dir, api } = await newProject(t, "en", null);
  // A style guide as 1.0.0 wrote it: no aiPatternLimits.
  const file = path.join(dir, ".book-mcp", "style-guide.json");
  fs.writeFileSync(file, JSON.stringify(GUIDE, null, 2));

  const stored = await callJson(api, "book_style_get", {});
  assert.deepEqual(stored, GUIDE);

  const checked = await callJson(api, "book_style_check", { passage: "She seemed tired. A sense of loss stayed with her." });
  assert.equal(checked.score, "clean");
  assert.equal(checked.aiPatterns.hedges.count, 1);
  assert.deepEqual(checked.aiPatterns.hints, []);

  await callJson(api, "book_chapter_create", { title: "One", synopsis: "s", content: `# One\n\n${EN_TEXT}` });
  const prose = await callJson(api, "book_prose_check", { chapterId: "One" });
  assert.equal(prose.aiPatterns.limits, undefined);
  assert.ok(!prose.hints.some((h) => /limit/.test(h)));

  // Reading checks did not write anything back.
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), GUIDE);
});

test("book_style_set keeps stored limits when the call leaves them out, and replaces them when given", async (t) => {
  const { api } = await newProject(t, "en", { ...GUIDE, aiPatternLimits: { hedgesPer1000: 2 } });
  await callJson(api, "book_style_set", { ...GUIDE, tone: "warm" });
  let stored = await callJson(api, "book_style_get", {});
  assert.equal(stored.tone, "warm");
  assert.deepEqual(stored.aiPatternLimits, { hedgesPer1000: 2 });

  await callJson(api, "book_style_set", { ...GUIDE, aiPatternLimits: { nominalisationsPer1000: 30 } });
  stored = await callJson(api, "book_style_get", {});
  assert.deepEqual(stored.aiPatternLimits, { nominalisationsPer1000: 30 });

  await assert.rejects(callJson(api, "book_style_set", { ...GUIDE, aiPatternLimits: { hedgesPer1000: -1 } }));

  // {} removes them instead of storing an empty object.
  await callJson(api, "book_style_set", { ...GUIDE, aiPatternLimits: {} });
  stored = await callJson(api, "book_style_get", {});
  assert.equal(stored.aiPatternLimits, undefined);
});
