// The story-bible half of book_continuity_check, apart from the tool so it can
// be type-checked and tested on its own.

import { ChapterMeta, Character, PlotThread, SceneMeta, StoryBible } from "../storage/schema";
import { LanguageRules } from "../lang/types";
import { escapeRegExp, normalizeForCompare, wholeWordRegExp } from "../utils/text";
import { snippetAt } from "../utils/match";
import { speakerTagMatches } from "./voice";
import { FlagDetail } from "./continuity-flag";

export interface CharacterFlag extends FlagDetail {
  type: "character";
  severity: "error" | "warning";
  description: string;
  suggestion: string;
}

// Context either side of a passage quoted as evidence.
const EVIDENCE_CONTEXT = 60;

export const LANGUAGE_DEPENDENT_CONTINUITY_CHECKS = [
  "traitContradictions",
  "unregisteredCharacters",
];

// How close an opposite has to be to the character's name to count as
// describing them.
const NEARBY = 200;

/** Every name a character answers to, and the parts of a full name. */
export function namesOf(character: Character, rules?: LanguageRules | null): string[] {
  // Parts that name nobody on their own: a title ("Frau Berger", "Mrs.
  // Hale") or a function word ("der Alte" would otherwise make every "der"
  // in the chapter a mention of the character).
  const notParts = new Set(
    [...(rules?.honorifics ?? []), ...(rules?.stopWords ?? []), ...(rules?.determiners ?? [])].map((w) => w.toLowerCase())
  );
  const names = new Set<string>();
  for (const name of [character.name, ...character.aliases]) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    names.add(trimmed);
    // "Mara Vance" is tagged "Mara said" as often as "Mara Vance said".
    for (const raw of trimmed.split(/\s+/)) {
      const part = raw.replace(/[.,;:]+$/, "");
      if (part.length > 1 && !notParts.has(part.toLowerCase())) names.add(part);
    }
  }
  return [...names];
}

function positions(text: string, pattern: RegExp): number[] {
  const global = pattern.global ? pattern : new RegExp(pattern.source, `${pattern.flags}g`);
  return [...text.matchAll(global)].map((m) => m.index ?? 0);
}

// An opposite as a whole word, with any of the language's adjective endings:
// "klein" also finds "kleine" and "kleinen", but never "Kleinigkeit".
function oppositePattern(word: string, rules: LanguageRules): RegExp {
  const endings = rules.adjectiveEndings.length
    ? `(?:${rules.adjectiveEndings.map(escapeRegExp).join("|")})?`
    : "";
  // A hyphen joins words: "short" is not in "short-tempered", "alt" not in
  // "alt-modisch".
  return new RegExp(
    `(?<![\\p{L}\\p{N}_-])${escapeRegExp(word.normalize("NFC"))}${endings}(?![\\p{L}\\p{N}_-])`,
    rules.adjectivesLowercase ? "gu" : "giu"
  );
}

// "not tall", "nicht groß": a negated key says the opposite of the key.
const NEGATION = /(?:^|[\s,])(?:not|never|nicht|nie|kein|keine|keiner|keinesfalls)\s+(?:\p{L}+\s+)?$/iu;

// The trait keys a free-text trait mentions: "very tall" is about "tall".
function traitKeys(trait: string, rules: LanguageRules): string[] {
  const normalized = normalizeForCompare(trait);
  return Object.keys(rules.traitOpposites).filter((key) => {
    const match = oppositePattern(key, rules).exec(normalized);
    return !!match && !NEGATION.test(normalized.slice(0, match.index));
  });
}

// Words after an adjective that keep it about the character: "old and
// tired", "alt und müde".
const CONJUNCTIONS = new Set(["and", "or", "but", "as", "like", "und", "oder", "aber", "wie", "doch", "sondern"]);

/**
 * An adjective straight before another word describes that word: "das alte
 * Haus", "the old house". Before the character's own name ("die alte Anna"),
 * a conjunction or punctuation ("Anna war alt.") it may describe the
 * character.
 */
function describesSomethingElse(text: string, end: number, nameParts: Set<string>): boolean {
  const next = /^[ \t]+(\p{L}[\p{L}'’-]*)/u.exec(text.slice(end));
  if (!next) return false;
  const word = next[1].toLowerCase();
  return !nameParts.has(word) && !CONJUNCTIONS.has(word);
}

/** The sentence around `at`: from after the last end mark before it to the next one. */
function sentenceAround(text: string, at: number): [number, number] {
  const before = text.slice(0, at);
  const start = Math.max(
    ...[".", "!", "?", "…", "\n\n"].map((mark) => {
      const i = before.lastIndexOf(mark);
      return i === -1 ? 0 : i + mark.length;
    })
  );
  const rest = text.slice(at).search(/[.!?…]|\n\n/);
  return [start, rest === -1 ? text.length : at + rest];
}

export function checkCharacters(
  content: string,
  bible: StoryBible,
  rules: LanguageRules | null,
  chapterId: string
): { flags: CharacterFlag[]; skipped: string[] } {
  if (!rules) return { flags: [], skipped: [...LANGUAGE_DEPENDENT_CONTINUITY_CHECKS] };

  const flags: CharacterFlag[] = [];
  const text = content.normalize("NFC");

  // A trait in the story bible contradicted near the character's name.
  for (const character of bible.characters) {
    // Names are matched case-sensitively: "I will wait" does not mention
    // Will, nor "sah ihn ernst an" Ernst.
    const namePositions = namesOf(character, rules).flatMap((name) =>
      positions(text, wholeWordRegExp(name, "gu"))
    );
    if (namePositions.length === 0) continue;
    const nameParts = new Set(namesOf(character, rules).flatMap((n) => n.toLowerCase().split(/\s+/)));

    for (const trait of character.traits) {
      for (const key of traitKeys(trait, rules)) {
        for (const opposite of rules.traitOpposites[key]) {
          // In the same sentence as a mention of the character: "Anna betrat
          // das alte Haus" two hundred characters from "jung" said nothing
          // about Anna. Still only a warning — the sentence may describe
          // someone or something else.
          const pattern = oppositePattern(opposite, rules);
          const hit = [...text.matchAll(pattern)].find((m) => {
            const at = m.index ?? 0;
            // "Mara, die kleine Frau vom Kai": a phrase set off after the name
            // is about the character, whatever noun follows the adjective.
            const apposition = namePositions.some((nameAt) =>
              /^[\p{L}'’-]*,\s*(?:\p{L}+\s+)?$/u.test(text.slice(nameAt, at))
            );
            if (!apposition && describesSomethingElse(text, at + m[0].length, nameParts)) return false;
            const [from, to] = sentenceAround(text, at);
            return namePositions.some((nameAt) => nameAt >= from && nameAt < to && Math.abs(nameAt - at) < NEARBY);
          })?.index;
          if (hit !== undefined) {
            flags.push({
              type: "character",
              severity: "warning",
              code: "trait_contradiction",
              chapterId,
              entities: { characterId: character.id },
              evidence: [snippetAt(text, hit, opposite.length, EVIDENCE_CONTEXT)],
              description: `Character "${character.name}" is described as "${trait}" in story bible but "${opposite}" appears near their name in this chapter.`,
              suggestion: `Verify the description of ${character.name} matches the story bible trait "${trait}".`,
            });
          }
        }
      }
    }
  }

  // Someone speaking in a dialogue tag who is not in the story bible.
  const known = new Set(
    bible.characters.flatMap((c) => namesOf(c, rules).map((n) => normalizeForCompare(n)))
  );
  const reported = new Set<string>();
  const cast = bible.characters.flatMap((c) => [c.name, ...c.aliases]);
  for (const { at, name } of speakerTagMatches(text, rules, cast)) {
    const key = normalizeForCompare(name);
    if (known.has(key) || reported.has(key) || name.length <= 2) continue;
    reported.add(key);
    flags.push({
      type: "character",
      severity: "warning",
      code: "unregistered_speaker",
      chapterId,
      evidence: [snippetAt(text, at, name.length, EVIDENCE_CONTEXT)],
      repair: { tool: "book_character_add", args: { name }, choose: "role" },
      description: `"${name}" appears to be a character (used with dialogue tags) but is not in the story bible.`,
      suggestion: `Add "${name}" to the story bible using book_character_add.`,
    });
  }

  return { flags, skipped: [] };
}

// ---------------------------------------------------------------------------
// Plot threads

/** Whether a chapter's text names a thread by its title or one of its keywords. */
export function threadMentioned(thread: PlotThread, text: string): boolean {
  const normalized = text.normalize("NFC");
  return [thread.title, ...(thread.keywords ?? [])]
    .map((term) => term.trim())
    .filter(Boolean)
    .some((term) => wholeWordRegExp(term).test(normalized));
}

/**
 * The last chapter, up to and including `upTo`, that carries a thread: the one
 * it opens in, one the author touched it in, or one whose prose names it.
 * Null when the chapter it opens in is no longer in the book.
 */
export function lastCarried(
  thread: PlotThread,
  chapters: ChapterMeta[],
  upTo: ChapterMeta,
  textOf: (chapter: ChapterMeta) => string
): ChapterMeta | null {
  const opened = chapters.find((c) => c.id === thread.openedIn);
  if (!opened) return null;

  const touched = new Set((thread.touches ?? []).map((t) => t.chapterId));
  const candidates = chapters
    .filter((c) => c.order >= opened.order && c.order <= upTo.order)
    .sort((a, b) => b.order - a.order);

  for (const chapter of candidates) {
    if (chapter.id === opened.id || touched.has(chapter.id)) return chapter;
    if (threadMentioned(thread, textOf(chapter))) return chapter;
  }
  return opened;
}

// A thread can rest for this many chapters before it is worth a reminder.
export const THREAD_REST_CHAPTERS = 5;

export interface ThreadFlag extends FlagDetail {
  type: "plot_thread";
  severity: "warning";
  description: string;
  suggestion: string;
}

/** Open threads that have gone unmentioned for too long by this chapter. */
export function checkThreads(
  chapter: ChapterMeta,
  chapters: ChapterMeta[],
  bible: StoryBible,
  textOf: (chapter: ChapterMeta) => string
): ThreadFlag[] {
  const flags: ThreadFlag[] = [];
  for (const thread of bible.plotThreads) {
    if (thread.status !== "open") continue;
    const last = lastCarried(thread, chapters, chapter, textOf);
    if (!last || last.id === chapter.id) continue;

    const gap = chapter.order - last.order;
    if (gap > THREAD_REST_CHAPTERS) {
      flags.push({
        type: "plot_thread",
        severity: "warning",
        code: "thread_resting",
        chapterId: chapter.id,
        entities: { threadId: thread.id, otherChapterId: last.id },
        // Only if this chapter does carry it; the alternatives are in the suggestion.
        repair: {
          tool: "book_plot_thread_touch",
          args: { threadId: thread.id, chapterId: chapter.id },
          choose: "note",
        },
        description: `Open plot thread "${thread.title}" (opened in ${thread.openedIn}) was last carried in ${last.id} ("${last.title}"), ${gap} chapters before this one.`,
        suggestion: `Weave "${thread.title}" in, resolve it, or mark it abandoned with book_plot_thread_update. If this chapter carries it without naming it, record that with book_plot_thread_touch, or give the thread keywords the prose does use.`,
      });
    }
  }
  return flags;
}

// ---------------------------------------------------------------------------
// Scenes

/**
 * A scene told from a character's point of view that never names them. In a
 * third-person book the POV character is named in their own scene; when they
 * are not, either the POV noted for the scene is wrong or the scene drifted
 * into someone else's head. Not checked for first person, where the narrator
 * is "ich".
 */
export function checkScenePov(
  scenes: { scene: { index: number; text: string }; meta?: SceneMeta }[],
  bible: StoryBible,
  chapterId: string
): CharacterFlag[] {
  const flags: CharacterFlag[] = [];
  for (const { scene, meta } of scenes) {
    if (!meta?.pov) continue;
    const character = bible.characters.find((c) => c.id === meta.pov);
    if (!character) {
      flags.push({
        type: "character",
        severity: "warning",
        code: "scene_pov_unknown_character",
        chapterId,
        entities: { characterId: meta.pov, sceneIndex: scene.index },
        repair: { tool: "book_scene_set", args: { chapterId, scene: scene.index }, choose: "pov" },
        description: `Scene ${scene.index} is noted as told by "${meta.pov}", who is no longer in the story bible.`,
        suggestion: "Set the scene's point of view again with book_scene_set.",
      });
      continue;
    }
    const text = scene.text.normalize("NFC");
    if (!namesOf(character).some((name) => wholeWordRegExp(name, "gu").test(text))) {
      flags.push({
        type: "character",
        severity: "warning",
        code: "scene_pov_not_named",
        chapterId,
        entities: { characterId: character.id, sceneIndex: scene.index },
        // Either the scene drifted (fix the prose) or the note is wrong (fix the record).
        repair: { tool: "book_scene_set", args: { chapterId, scene: scene.index }, choose: "pov" },
        description: `Scene ${scene.index} is told from ${character.name}'s point of view, but never names them.`,
        suggestion: `Check that the scene stays in ${character.name}'s head — or correct its point of view with book_scene_set.`,
      });
    }
  }
  return flags;
}
