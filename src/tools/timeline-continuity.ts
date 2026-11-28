import { Registry, StoryBible, TimelineEvent } from "../storage/schema";
import { escapeRegExp, normalizeForCompare, wholeWordRegExp } from "../utils/text";
import { LanguageRules } from "../lang/types";
import { namesOf } from "./continuity-rules";
import { narrationOnly } from "./voice";
import { FlagDetail } from "./continuity-flag";
import { snippetAt } from "../utils/match";

export interface TimelineFlag extends FlagDetail {
  type: "timeline";
  severity: "error" | "warning";
  description: string;
  suggestion: string;
}

// Weekday names carry most of the in-story time an author writes down
// ("Saturday night, ~23:30"), and they are unambiguous enough to compare
// without parsing a date out of prose. "the morning after" and "that night"
// describe the same day differently, so only coarse parts of the day are
// compared — enough to catch a scene logged at night and drafted at dawn.
// Both come from the book's language rules.

export const LANGUAGE_DEPENDENT_TIMELINE_CHECKS = ["timelineWeekdays", "timelineTimeOfDay"];

function mentionedTerms(text: string, terms: string[]): string[] {
  return terms.filter((term) => wholeWordRegExp(term).test(text));
}

// Where a text first uses any of these terms, as a quotable passage.
function firstMention(text: string, terms: string[]) {
  let best: { at: number; length: number } | null = null;
  for (const term of terms) {
    const match = wholeWordRegExp(term).exec(text);
    if (match && (!best || match.index < best.at)) best = { at: match.index, length: match[0].length };
  }
  return best ? snippetAt(text, best.at, best.length, 60) : null;
}

// A weekday on its own or, where the language joins them, with a time of day
// attached: "samstag", "samstagabend".
function weekdayPattern(name: string, rules: LanguageRules): RegExp {
  const suffixes = Object.keys(rules.weekdayCompounds ?? {});
  const tail = suffixes.length ? `(?:${suffixes.map(escapeRegExp).join("|")})?s?` : "";
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(name)}${tail}(?![\\p{L}\\p{N}_])`, "iu");
}

// A day by its first name, whichever of its names the text used: "Sonnabend"
// and "Samstag" are the same day and must not contradict each other.
function weekdaysIn(text: string, rules: LanguageRules): string[] {
  return rules.weekdays
    .filter((names) => names.some((name) => weekdayPattern(name, rules).test(text)))
    .map((names) => names[0]);
}

function dayPartsIn(text: string, rules: LanguageRules): string[] {
  const parts = new Set(
    Object.entries(rules.dayParts)
      .filter(([, synonyms]) => mentionedTerms(text, synonyms).length > 0)
      .map(([part]) => part)
  );
  // The time of day inside a compound: "Samstagabend" is an evening.
  const compounds = rules.weekdayCompounds ?? {};
  if (Object.keys(compounds).length) {
    const days = rules.weekdays.flat().map(escapeRegExp).join("|");
    const suffixes = Object.keys(compounds).map(escapeRegExp).join("|");
    const pattern = new RegExp(`(?<![\\p{L}])(?:${days})(${suffixes})s?(?![\\p{L}])`, "giu");
    for (const match of text.matchAll(pattern)) parts.add(compounds[match[1].toLowerCase()]);
  }
  return [...parts];
}

// A flashback is out of chapter order on purpose. An event whose notes say so
// is not reported as a chronology error.
const FLASHBACK = /(?<![\p{L}])(?:flashback|rückblende|analepse)(?![\p{L}])/iu;

/**
 * Cross-references a chapter against the events already logged for it and for
 * the chapters around it.
 *
 * Three things are checked, and each is reported only when the timeline has
 * enough information to be sure something disagrees — a chapter with no logged
 * events produces no flags rather than a pile of guesses.
 */
export function checkTimeline(
  chapterId: string,
  content: string,
  registry: Registry,
  bible: StoryBible,
  events: TimelineEvent[],
  rules: LanguageRules | null
): { flags: TimelineFlag[]; skipped: string[] } {
  const flags: TimelineFlag[] = [];
  const skipped = rules ? [] : [...LANGUAGE_DEPENDENT_TIMELINE_CHECKS];
  const chapter = registry.chapters.find((c) => c.id === chapterId);
  if (!chapter) return { flags, skipped };

  // The chapter as written, for quoting a passage back.
  const text = content.normalize("NFC");
  const ownEvents = events.filter((e) => e.chapterId === chapterId);

  // 1. Chronology against chapter order.
  //
  // An event logged in a later chapter that happens earlier than one logged in
  // an earlier chapter is either a flashback or a mistake. Reported as an
  // error because it is a statement the timeline itself makes, not a reading
  // of the prose.
  const placed = events.filter((e) => e.sortKey?.trim() && e.chapterId);
  for (const own of placed.filter((e) => e.chapterId === chapterId)) {
    if (FLASHBACK.test(own.notes ?? "")) continue;
    for (const other of placed) {
      if (other.id === own.id || other.chapterId === chapterId) continue;
      const otherChapter = registry.chapters.find((c) => c.id === other.chapterId);
      if (!otherChapter) continue;

      const ownKey = own.sortKey!.trim();
      const otherKey = other.sortKey!.trim();

      const chapterIsLater = chapter.order > otherChapter.order;
      // Plain code-unit order, as the schema promises for sortKeys:
      // localeCompare put "B" after "a" and reordered punctuation.
      const eventIsEarlier = ownKey < otherKey;

      if (chapterIsLater && eventIsEarlier) {
        flags.push({
          type: "timeline",
          severity: "error",
          code: "timeline_chronology",
          chapterId,
          entities: { eventId: own.id, otherEventId: other.id, otherChapterId: otherChapter.id },
          // A flashback is fixed in the notes instead; the suggestion says so.
          repair: { tool: "book_timeline_update", args: { eventId: own.id }, choose: "sortKey" },
          description: `"${own.event}" (${own.inStoryTime || ownKey}) is logged in ${chapter.id}, after ${otherChapter.id}, but happens before "${other.event}" (${other.inStoryTime || otherKey}) which is logged there.`,
          suggestion: `Either this chapter is a flashback — write "Flashback" in the event's notes and it is no longer reported — or one of the two sortKeys is wrong. Correct it with book_timeline_update.`,
        });
        // One flag per event: the first earlier event shows the problem.
        break;
      }
    }
  }

  // 2. The prose naming a different weekday or time of day than the events
  //    logged for this very chapter.
  //
  // Compared against every event logged for the chapter together: a chapter
  // with "Friday night" and "Saturday morning" events names both days, and
  // each day used to flag the other event. Only the narration is read — a
  // character saying "see you on Monday" puts nothing on Monday.
  const narrated = normalizeForCompare(narrationOnly(content));
  const timed = rules ? ownEvents.filter((e) => e.inStoryTime) : [];
  const allLoggedDays = rules ? [...new Set(timed.flatMap((e) => weekdaysIn(normalizeForCompare(e.inStoryTime!), rules)))] : [];
  const allLoggedParts = rules ? [...new Set(timed.flatMap((e) => dayPartsIn(normalizeForCompare(e.inStoryTime!), rules)))] : [];
  let dayReported = false;
  let partReported = false;
  for (const event of timed) {
    if (!rules) continue;
    const loggedTime = normalizeForCompare(event.inStoryTime!);

    const loggedDays = weekdaysIn(loggedTime, rules);
    const draftedDays = weekdaysIn(narrated, rules);
    const contradictingDays = draftedDays.filter((d) => !allLoggedDays.includes(d));
    if (!dayReported && loggedDays.length && contradictingDays.length) {
      dayReported = true;
      const evidence = rules.weekdays
        .filter((names) => contradictingDays.includes(names[0]))
        .map((names) => firstMention(text, names))
        .filter((e): e is NonNullable<typeof e> => e !== null);
      flags.push({
        type: "timeline",
        severity: "error",
        code: "timeline_weekday",
        chapterId,
        entities: { eventId: event.id },
        ...(evidence.length ? { evidence } : {}),
        // Either the chapter or the event is wrong; this is the event's side.
        repair: { tool: "book_timeline_update", args: { eventId: event.id }, choose: "inStoryTime" },
        description: `The timeline puts "${event.event}" on ${loggedDays.join("/")} ("${event.inStoryTime}"), but this chapter says ${contradictingDays.join("/")}.`,
        suggestion: `Change the chapter to match, or correct the event with book_timeline_update eventId="${event.id}".`,
      });
    }

    const loggedParts = dayPartsIn(loggedTime, rules);
    const draftedParts = dayPartsIn(narrated, rules);
    const contradictingParts = draftedParts.filter((p) => !allLoggedParts.includes(p));
    // Only when the draft names exactly one time of day: a chapter that spans
    // morning to night legitimately mentions several.
    if (
      !partReported &&
      loggedParts.length &&
      draftedParts.length === 1 &&
      contradictingParts.length === 1
    ) {
      partReported = true;
      const evidence = firstMention(text, (rules.dayParts as Record<string, string[]>)[contradictingParts[0]] ?? []);
      flags.push({
        type: "timeline",
        severity: "warning",
        code: "timeline_day_part",
        chapterId,
        entities: { eventId: event.id },
        ...(evidence ? { evidence: [evidence] } : {}),
        repair: { tool: "book_timeline_update", args: { eventId: event.id }, choose: "inStoryTime" },
        description: `The timeline puts "${event.event}" at ${loggedParts.join("/")} ("${event.inStoryTime}"), but this chapter reads as ${contradictingParts[0]}.`,
        suggestion: `Check which is right and correct the other.`,
      });
    }
  }

  // 3. A character the timeline places in this chapter who never appears in it.
  for (const event of ownEvents) {
    for (const characterId of event.characterIds) {
      const character = bible.characters.find((c) => c.id === characterId);
      if (!character) {
        flags.push({
          type: "timeline",
          severity: "warning",
          code: "timeline_unknown_character",
          chapterId,
          entities: { eventId: event.id, characterId },
          repair: { tool: "book_timeline_update", args: { eventId: event.id }, choose: "characterIds" },
          description: `Timeline event "${event.event}" references character id "${characterId}", which is no longer in the story bible.`,
          suggestion: `Update the event with book_timeline_update, or re-add the character.`,
        });
        continue;
      }

      // Any name the character answers to, as a whole word: "Mara" is named
      // by a chapter that only says "Mara" for "Mara Vance", and an alias like
      // "Al" is not found inside "Almost".
      // Case-sensitive: "the rose garden" does not name Rose.
      const named = namesOf(character, rules).some((name) => wholeWordRegExp(name, "gu").test(text));
      if (!named) {
        flags.push({
          type: "timeline",
          severity: "warning",
          code: "timeline_absent_character",
          chapterId,
          entities: { eventId: event.id, characterId: character.id },
          // Bring them into the scene, or take them off the event: the author's call.
          repair: { tool: "book_timeline_update", args: { eventId: event.id }, choose: "characterIds" },
          description: `The timeline has ${character.name} present for "${event.event}" in this chapter, but they are never named in it.`,
          suggestion: `Either bring ${character.name} into the scene or drop them from the event with book_timeline_update.`,
        });
      }
    }
  }

  return { flags, skipped };
}
