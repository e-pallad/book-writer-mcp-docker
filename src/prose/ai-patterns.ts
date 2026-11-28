// Patterns that professional writers mark again and again when they edit
// LLM-written fiction: stock phrases ("a sense of", "unspoken"), a heavy load
// of nominalisations, and narration that hedges ("seemed", "schien") instead
// of committing. Sources: Chakrabarty, Laban, Wu, "Can AI writing be
// salvaged?" (CHI 2025, arXiv 2409.14509, the LAMP corpus); Zou et al.,
// PLoS One 2026, e0343163, on lexical density and word length.
//
// Hints, not errors: every one of these is sometimes exactly right, and a
// human writer uses them too. Figurative use ("the weight of it") cannot be
// told from literal use ("the weight of the crate") by a pattern, so every hit
// comes with its context and the author judges.
//
// Fillers, word echoes, adverbs, passive voice and tense are checked
// elsewhere (analyze.ts, style-rules.ts) and deliberately not repeated here.
//
// Stacked adjectives ("the cold, wet air") are not checked: without a
// part-of-speech tagger a pattern catches clause boundaries ("the whale,
// merely grazed") about as often as adjective pairs.

import { LanguageRules } from "../lang/types";
import { AiPatternLimits } from "../storage/schema";
import { condense, safeSlice } from "../utils/match";
import { paragraphNumbersAt } from "../utils/text";
import { countWords } from "../utils/wordcount";

export interface AiPatternHit {
  paragraph: number;
  match: string;
  context: string;
}

export interface AiPatternReport {
  note: string;
  phrases: { phrase: string; count: number; hits: AiPatternHit[] }[];
  phraseTotal: number;
  nominalisations: { count: number; perThousand: number; top: { word: string; count: number }[] };
  hedges: { count: number; perThousand: number; hits: AiPatternHit[] };
  /** The limits the hints were judged against; absent when none are set. */
  limits?: AiPatternLimits;
  hints: string[];
}

export interface AiPatternOptions {
  limits?: AiPatternLimits;
  /**
   * The text is a whole chapter. The phrase limit is per chapter, so it is
   * only applied then — a passage is a slice of unknown size.
   */
  wholeChapter?: boolean;
}

// Hits listed per pattern; the count is always the full one.
const MAX_HITS = 20;
const CONTEXT = 60;
const NOTE =
  "Patterns editors flag often in LLM-written fiction. Every one is sometimes exactly right: read each hit in context and keep the ones that earn their place.";

function globalOf(pattern: RegExp): RegExp {
  return pattern.global ? new RegExp(pattern.source, pattern.flags) : new RegExp(pattern.source, `${pattern.flags}g`);
}

function findAll(prose: string, pattern: RegExp): { index: number; match: string }[] {
  return [...prose.matchAll(globalOf(pattern))].map((m) => ({ index: m.index ?? 0, match: m[0] }));
}

// What comes before a compound's head is at least this long once leading
// verbal prefixes are taken off. "Tages-zeitung" is a compound; "Ein-ladung"
// (nothing left) and "Be-g-leitung" (one letter left) are derivations.
const MIN_COMPOUND_PREFIX = 3;

/** The fewest letters left of `word` once leading verbal prefixes are taken off, any way they split. */
function leftAfterPrefixes(word: string, prefixes: string[]): number {
  let fewest = word.length;
  for (const p of prefixes) {
    if (p && word.startsWith(p)) fewest = Math.min(fewest, leftAfterPrefixes(word.slice(p.length), prefixes));
  }
  return fewest;
}

function hitsOf(prose: string, found: { index: number; match: string }[]): AiPatternHit[] {
  const listed = found.slice(0, MAX_HITS);
  const paragraphs = paragraphNumbersAt(prose, listed.map((f) => f.index));
  return listed.map((f, i) => ({
    paragraph: paragraphs[i],
    match: f.match,
    context: condense(
      safeSlice(prose, f.index - CONTEXT, f.index + f.match.length + CONTEXT)
    ).trim(),
  }));
}

/**
 * Counts the AI-typical patterns in a stretch of plain prose. Returns null
 * when the language has no rules for them.
 */
export function analyzeAiPatterns(
  prose: string,
  rules: LanguageRules,
  options: AiPatternOptions = {}
): AiPatternReport | null {
  const ai = rules.aiPatterns;
  if (!ai) return null;
  const text = prose.normalize("NFC");
  const words = countWords(text);
  const perThousand = (n: number) => (words ? Math.round((n / words) * 10000) / 10 : 0);
  const hints: string[] = [];
  const limits = options.limits;

  // Stock phrases.
  const phrases = ai.phrases
    .map(({ phrase, pattern }) => {
      const found = findAll(text, pattern);
      return { phrase, count: found.length, hits: hitsOf(text, found) };
    })
    .filter((p) => p.count > 0)
    .sort((a, b) => b.count - a.count);
  const phraseTotal = phrases.reduce((sum, p) => sum + p.count, 0);
  if (options.wholeChapter && limits?.phrasesPerChapter !== undefined && phraseTotal > limits.phrasesPerChapter) {
    hints.push(
      `${phraseTotal} stock phrases in this chapter (limit ${limits.phrasesPerChapter}) — most often ${phrases
        .slice(0, 3)
        .map((p) => `"${p.phrase}"`)
        .join(", ")}. Name the feeling or the thing itself rather than "a sense of" it.`
    );
  }

  // Nominalisations.
  const exceptions = new Set((ai.nominalisationExceptions ?? []).map((w) => w.toLowerCase()));
  const heads = (ai.nominalisationCompoundHeads ?? []).map((w) => w.toLowerCase());
  const prefixes = (ai.verbalPrefixes ?? []).map((w) => w.toLowerCase());
  const excepted = (form: string) =>
    exceptions.has(form) ||
    heads.some((head) => {
      if (!form.endsWith(head)) return false;
      return leftAfterPrefixes(form.slice(0, -head.length), prefixes) >= MIN_COMPOUND_PREFIX;
    });
  const nominal = new Map<string, number>();
  let nominalCount = 0;
  for (const pattern of ai.nominalisations) {
    for (const { match } of findAll(text, pattern)) {
      // The noun itself, without the article of "das Warten".
      const noun = match.split(/\s+/).pop()!;
      const lower = noun.toLowerCase();
      // Exceptions are listed in the singular; "Zeitungen", "stations" and
      // "businesses" are the same nouns.
      if ([lower, lower.replace(/(?:en|es|s)$/u, ""), lower.replace(/s$/u, "")].some(excepted)) continue;
      nominalCount++;
      nominal.set(noun, (nominal.get(noun) ?? 0) + 1);
    }
  }
  const nominalisations = {
    count: nominalCount,
    perThousand: perThousand(nominalCount),
    top: [...nominal]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([word, count]) => ({ word, count })),
  };
  if (limits?.nominalisationsPer1000 !== undefined && nominalisations.perThousand > limits.nominalisationsPer1000) {
    hints.push(
      `Nominalisations: ${nominalisations.perThousand} per thousand words (limit ${limits.nominalisationsPer1000}), e.g. ${nominalisations.top
        .slice(0, 3)
        .map((n) => `"${n.word}"`)
        .join(", ")}. A verb usually says it more directly than a noun made from one.`
    );
  }

  // Hedging.
  const hedgeFound = findAll(text, ai.hedges);
  const hedges = { count: hedgeFound.length, perThousand: perThousand(hedgeFound.length), hits: hitsOf(text, hedgeFound) };
  if (limits?.hedgesPer1000 !== undefined && hedges.perThousand > limits.hedgesPer1000) {
    hints.push(
      `Hedging verbs: ${hedges.perThousand} per thousand words (limit ${limits.hedgesPer1000}). Where the narrator knows, let them say it; keep "seemed" for real doubt.`
    );
  }

  return {
    note: NOTE,
    phrases,
    phraseTotal,
    nominalisations,
    hedges,
    ...(limits && Object.keys(limits).length ? { limits } : {}),
    hints,
  };
}
