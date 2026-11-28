import { z } from "zod";
import { ToolServer } from "./tool-server";
import {
  getRegistry,
  getTimeline,
  updateRegistry,
  updateOutlineIfPresent,
  getStoryBible,
  getOutline,
  getNotes,
  getResearch,
  initProject,
  readChapterFile,
  writeChapterFile,
  renameChapterFile,
  trashChapterFile,
  trashedChapterIds,
  chapterFileIds,
  chapterFileExists,
  projectExists,
  getProjectPaths,
} from "../storage/filestore";
import { ChapterMeta, Registry } from "../storage/schema";
import { countWords, estimateReadingTime } from "../utils/wordcount";
import { BookMCPError } from "../utils/errors";
import { normalizeForCompare, slugify, splitParagraphs } from "../utils/text";
import { snapshotIfChanged, trashHistory } from "../storage/history";
import { recordWords, saveChapterContent } from "../storage/writing-log";
import { findPlaceholders } from "../utils/placeholders";
import { chaptersInOrder, requireProject, resolveChapter } from "../storage/chapters";
import { assembleBook } from "../export/assemble";
import { atxHeadingText, leadingHeadingText } from "../utils/markdown";
import { entries, entryByTitle, entryMatches } from "../outline/link";
import { measureExtent } from "../export/normseite";
import { isValidLanguageTag, rulesFor, supportedLanguages } from "../lang";
import { briefSchema, chapterBrief, writeReply } from "./brief";
import { actSchema, chapterPage, limitSchema } from "./paging";

export { resolveChapter, requireProject } from "../storage/chapters";

// Ids must stay unique, stable and never reused: the story bible, the
// timeline, the outline, plot threads and notes all point at them. Counting
// chapters is not enough once a chapter in the middle has been deleted, and
// neither is the highest id still in the book — delete the last chapter and
// the next one would take its id, quietly inheriting every reference the old
// one left behind. So the registry keeps a counter that only grows; for a
// project from before the counter, the chapters and the trash set its start.
function reserveChapterNumber(registry: Registry): number {
  let highest = Math.max((registry.nextChapterNumber ?? 1) - 1, 0);
  const ids = [
    ...registry.chapters.map((c) => c.id),
    ...trashedChapterIds().map((t) => t.id),
    ...chapterFileIds(),
  ];
  for (const id of ids) {
    const match = /^ch-(\d+)$/.exec(id);
    if (match) highest = Math.max(highest, parseInt(match[1], 10));
  }
  registry.nextChapterNumber = highest + 1;
  return highest + 1;
}

/**
 * Puts a chapter at a position in reading order (1-based, clamped to the
 * book) and renumbers every chapter 1..n. Creating at order=2 used to leave
 * two chapters at 2, and reordering to 10 in a four-chapter book stored 10.
 */
function placeChapter(registry: Registry, chapter: ChapterMeta, position: number): number {
  const others = registry.chapters
    .filter((c) => c.id !== chapter.id)
    .sort((a, b) => a.order - b.order);
  const index = Math.min(Math.max(Math.round(position), 1), others.length + 1) - 1;
  others.splice(index, 0, chapter);
  others.forEach((c, i) => {
    c.order = i + 1;
  });
  registry.chapters = others;
  return index + 1;
}

function requireWholePosition(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
    throw new BookMCPError(`${name} must be a whole number from 1 (the first chapter).`);
  }
}

function nextChapterId(registry: Registry): string {
  const number = reserveChapterNumber(registry);
  registry.nextChapterNumber = number + 1;
  return `ch-${String(number).padStart(3, "0")}`;
}

// A title with no ASCII-representable letters leaves an empty slug, so the id
// alone names the file rather than every such chapter sharing one filename and
// overwriting the previous one.
function chapterFilename(id: string, title: string): string {
  const slug = slugify(title);
  return slug ? `${id}-${slug}.md` : `${id}.md`;
}

// The first ATX heading of a chapter file. "## Scene" does not match: after the
// optional indent the next character must be the only "#".
// The closing hashes are trimmed in code (atxHeadingText); see HEADING in
// utils/markdown.ts for why the pattern does not match them itself.
const H1_PATTERN = /^[ \t]{0,3}#[ \t]+([^\n]*)$/m;

// The exported manuscript is built from the chapter files, not from the
// registry, so a rename that only touched the registry would still export the
// old title. The heading is rewritten when it still spells out the old title;
// a heading the author has customised ("# Kapitel 3 — Der Anfang") is left
// alone and reported instead of being silently overwritten.
function retitleContent(
  content: string,
  oldTitle: string,
  newTitle: string
): { content: string; headingUpdated: boolean } {
  const match = H1_PATTERN.exec(content);
  if (!match) return { content, headingUpdated: false };
  if (normalizeForCompare(atxHeadingText(match[1])) !== normalizeForCompare(oldTitle)) {
    return { content, headingUpdated: false };
  }

  const heading = match[0];
  const start = match.index;
  return {
    content:
      content.slice(0, start) +
      // A function replacement: a title containing "$&" or "$1" would
      // otherwise be read as a replacement pattern.
      // The line's own ending (a "\r" in a CRLF file) is kept.
      heading.replace(/#[ \t]+[^\r\n]*/, () => `# ${newTitle}`) +
      content.slice(start + heading.length),
    headingUpdated: true,
  };
}

// The outline stores chapters by title, so a renamed chapter would otherwise
// lose its outline entry. This is called with registry.json already held; the
// registry -> outline order is the only one used anywhere, so it cannot
// deadlock against an outline tool.
async function renameInOutline(
  chapter: ChapterMeta,
  oldTitle: string,
  newTitle: string
): Promise<boolean> {
  return updateOutlineIfPresent((outline) => {
    // The entry linked to this chapter, if there is one. Otherwise an
    // unlinked entry with the old title — and it is linked now, since the
    // rename has just told us which it is — but only when exactly one fits:
    // with two "Nacht" entries, renaming one chapter used to rename and link
    // both, a state book_outline_set refuses, and the other plan was lost.
    const all = outline.acts.flatMap((act) => act.chapters);
    const linked = all.filter((entry) => entry.chapterId === chapter.id);
    const before = { ...chapter, title: oldTitle };
    const byTitle = all.filter((entry) => !entry.chapterId && entryMatches(entry, before));
    const targets = linked.length ? linked : byTitle.length === 1 ? byTitle : [];
    for (const entry of targets) {
      entry.title = newTitle;
      entry.chapterId = chapter.id;
    }
    // Nothing matched, so leave outline.json untouched.
    return targets.length ? undefined : false;
  });
}

// Everything that points at a chapter by id or by title, so a delete can say
// what it leaves dangling instead of quietly breaking continuity checks.
function findReferences(chapter: ChapterMeta): string[] {
  const references: string[] = [];

  const bible = getStoryBible();
  if (bible) {
    for (const character of bible.characters) {
      if (character.firstAppearance === chapter.id) {
        references.push(
          `Character "${character.name}" has firstAppearance "${chapter.id}".`
        );
      }
    }
    for (const thread of bible.plotThreads) {
      if (thread.openedIn === chapter.id) {
        references.push(`Plot thread "${thread.title}" opens in "${chapter.id}".`);
      }
      if (thread.resolvedIn === chapter.id) {
        references.push(
          `Plot thread "${thread.title}" resolves in "${chapter.id}".`
        );
      }
    }
  }

  // The timeline moved out of the story bible into timeline.json, but a
  // deleted chapter still leaves its events pointing at nothing.
  const timeline = getTimeline();
  if (timeline) {
    for (const event of timeline.events) {
      if (event.chapterId === chapter.id) {
        references.push(
          `Timeline event "${event.event}" (${event.id}) is set in "${chapter.id}".`
        );
      }
    }
  }

  const notes = (getNotes()?.notes ?? []).filter((n) => n.chapterId === chapter.id);
  if (notes.length) {
    const open = notes.filter((n) => n.status === "open").length;
    references.push(
      `${notes.length} note(s) on this chapter (${open} open) now point at a deleted chapter.`
    );
  }

  const research = (getResearch()?.entries ?? []).filter((e) => e.chapterIds.includes(chapter.id));
  if (research.length) {
    references.push(
      `${research.length} research entr${research.length === 1 ? "y is" : "ies are"} filed under this chapter: ${research
        .map((e) => `"${e.title}"`)
        .join(", ")}.`
    );
  }

  const outline = getOutline();
  if (outline) {
    for (const act of outline.acts) {
      for (const outlineChapter of act.chapters) {
        if (entryMatches(outlineChapter, chapter)) {
          references.push(
            `The outline still contains a chapter titled "${outlineChapter.title}"${
              outlineChapter.chapterId ? `, linked to ${chapter.id}` : ""
            }.`
          );
        }
      }
    }
  }

  return references;
}

// Applies a new title to a chapter: registry entry, file name and the heading
// inside the file. Shared by book_chapter_rename and book_chapter_update so
// both routes leave the project in the same state.
async function applyTitle(
  registry: Registry,
  chapter: ChapterMeta,
  newTitle: string,
  options: { updateOutline: boolean }
): Promise<{ warnings: string[]; details: Record<string, unknown> }> {
  const trimmed = newTitle.trim();
  if (!trimmed) throw new BookMCPError("A chapter title cannot be empty.");

  const oldTitle = chapter.title;
  const oldFilename = chapter.filename;
  const warnings: string[] = [];

  const duplicate = registry.chapters.find(
    (c) =>
      c.id !== chapter.id &&
      normalizeForCompare(c.title) === normalizeForCompare(trimmed)
  );
  if (duplicate) {
    warnings.push(
      `Chapter "${duplicate.id}" carries the same title. Both chapters can only be addressed by id from now on.`
    );
  }

  const newFilename = chapterFilename(chapter.id, trimmed);
  const content = readChapterFile(oldFilename);
  const { content: retitled, headingUpdated } = retitleContent(
    content,
    oldTitle,
    trimmed
  );

  // Rename first: it is the step that can fail on a name collision, and
  // failing before anything was written leaves the project untouched.
  const fileRenamed = renameChapterFile(oldFilename, newFilename);
  // Even when nothing was renamed (a chapter registered but never written to
  // disk) the registry points at the name the file will get.
  chapter.filename = newFilename;
  chapter.title = trimmed;
  chapter.updatedAt = new Date().toISOString();

  if (headingUpdated) {
    saveChapterContent(registry, chapter, retitled);
  } else if (content) {
    warnings.push(
      `The heading inside "chapters/${chapter.filename}" does not spell out the old title and was left unchanged. Edit it with book_chapter_update if the export should show the new title.`
    );
  }

  // The outline is the last step and the one that can fail (an unreadable
  // outline.json). The file has been renamed by then, and the registry is
  // only saved if this whole call succeeds — so on failure the file goes back
  // to its old name and heading, or the registry would point at a file that
  // is no longer there and the next update would orphan the prose.
  let outlineRenamed = false;
  try {
    outlineRenamed = options.updateOutline ? await renameInOutline(chapter, oldTitle, trimmed) : false;
  } catch (error) {
    if (fileRenamed) renameChapterFile(newFilename, oldFilename);
    if (headingUpdated) writeChapterFile(oldFilename, content);
    chapter.filename = oldFilename;
    chapter.title = oldTitle;
    throw error;
  }

  return {
    warnings,
    details: {
      previousTitle: oldTitle,
      title: trimmed,
      previousFilename: oldFilename,
      filename: chapter.filename,
      fileRenamed,
      headingUpdated,
      outlineUpdated: outlineRenamed,
    },
  };
}

// More than this share of the words gone in one book_chapter_update and it
// needs confirmShrink.
const MAX_UNCONFIRMED_SHRINK = 0.3;

function shrinkRefusal(chapter: ChapterMeta, before: number, after: number): string | null {
  if (before === 0 || before - after <= before * MAX_UNCONFIRMED_SHRINK) return null;
  const percent = Math.round(((before - after) / before) * 100);
  return `Refused: the new content has ${after} words, the chapter "${chapter.id}" ("${chapter.title}") has ${before} — ${percent}% shorter. Nothing was written. content replaces the whole chapter, so a partial text deletes the rest. For a partial change use book_chapter_replace_text, book_chapter_append or book_chapter_insert; if the cut is intended, call again with confirmShrink=true.`;
}

function jsonResult(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function registerManuscriptTools(server: ToolServer): void {
  // book_init
  server.tool(
    "book_init",
    "Initialize a new book project in the current directory",
    {
      title: z.string().describe("Book title"),
      author: z.string().describe("Author name"),
      genre: z.string().describe("Book genre"),
      targetWordCount: z
        .number()
        .optional()
        .default(80000)
        .describe("Target word count (default: 80000)"),
      language: z
        .string()
        .optional()
        .default("en")
        .describe(
          'Language the book is written in, as a BCP 47 tag: "de", "en", "en-GB", "de-AT" (default: "en"). Decides which rules the style and continuity checks use and what language exports declare — set it for any book not written in English.'
        ),
      brief: briefSchema,
    },
    async ({ title, author, genre, targetWordCount, language, brief }) => {
      // initProject writes a fresh registry, story bible, timeline and
      // outline: on an existing book that empties the chapter list, the cast
      // and the plan, and the next chapter created reuses ids and file names.
      if (projectExists()) {
        throw new BookMCPError(
          "This folder already holds a book project; book_init would replace its chapter list, story bible, timeline and outline. To change the title, author, genre, target or language use book_project_update. To start a different book, use an empty folder."
        );
      }
      if (!Number.isFinite(targetWordCount) || targetWordCount <= 0) {
        throw new BookMCPError("targetWordCount must be a positive number of words.");
      }
      if (!isValidLanguageTag(language)) {
        throw new BookMCPError(
          `"${language}" is not a language tag. Use a BCP 47 tag such as "de", "en" or "en-GB".`
        );
      }
      const registry = initProject(title, author, genre, targetWordCount, language.trim());
      const rules = rulesFor(language);
      const paths = getProjectPaths();
      return writeReply(brief, {
        message: `Book project "${title}" initialized successfully.`,
        paths: {
          registry: paths.registryPath,
          storyBible: paths.storyBiblePath,
          styleGuide: paths.styleGuidePath,
          outline: paths.outlinePath,
          chapters: paths.chaptersDir,
        },
        registry,
        language: rules
          ? `${registry.language} — style and continuity checks use the ${rules.name} rules.`
          : `${registry.language} — no language-specific rules are available (supported: ${supportedLanguages().join(", ")}); checks that depend on the language will say they did not run.`,
      }, { id: "project", status: "created" });
    }
  );

  // book_chapter_create
  server.tool(
    "book_chapter_create",
    "Create a new chapter file and register it",
    {
      title: z.string().describe("Chapter title"),
      synopsis: z.string().describe("Brief chapter synopsis"),
      order: z
        .number()
        .optional()
        .describe("Chapter order (auto-appends if omitted)"),
      content: z
        .string()
        .optional()
        .describe("Optional initial draft content"),
      part: z
        .string()
        .optional()
        .describe('The part of the book it belongs to, e.g. "Die Stadt"; consecutive chapters with the same part share a part page'),
      numbered: z
        .boolean()
        .optional()
        .describe("false for a prologue or epilogue that carries no chapter number (default: true)"),
      outlineTitle: z
        .string()
        .optional()
        .describe(
          "The outline entry this chapter is written from, when its title differs from the chapter's. The two are linked, so renaming either keeps them together."
        ),
      brief: briefSchema,
    },
    async ({ title, synopsis, order, content, part, numbered, outlineTitle, brief }) => {
      const trimmedTitle = title.trim();
      if (!trimmedTitle)
        throw new BookMCPError("A chapter title cannot be empty.");
      requireWholePosition(order, "order");

      let id!: string;
      let filename!: string;
      let meta!: ChapterMeta;
      let linkedToOutline: string | null = null;

      // Checked before anything is written: a chapter file must not be left
      // behind by a call that then fails. The entry's own title is kept, so a
      // title typed with ue/ae/oe/ss links the entry spelled with umlauts.
      let plannedTitle: string | undefined;
      if (outlineTitle !== undefined) {
        const outline = getOutline();
        const unlinked = outline ? entries(outline).filter(({ entry }) => !entry.chapterId) : [];
        plannedTitle = entryByTitle(unlinked, outlineTitle)?.entry.title;
        if (plannedTitle === undefined) {
          throw new BookMCPError(
            `The outline has no unlinked entry titled "${outlineTitle}". book_outline_get shows it; nothing was created.`
          );
        }
      }

      // Held from reading the registry to writing it: two chapters created at
      // once would otherwise be handed the same id.
      await updateRegistry(async (registry) => {
        // The id is independent of the position: two chapters may share an
        // order slot while being reordered.
        id = nextChapterId(registry);
        const chapterNum = order ?? registry.chapters.length + 1;
        filename = chapterFilename(id, trimmedTitle);
        const chapterContent = content || `# ${trimmedTitle}\n\n`;

        meta = {
          id,
          title: trimmedTitle,
          filename,
          status: content ? "draft" : "outline",
          wordCount: 0,
          order: chapterNum,
          synopsis,
          updatedAt: new Date().toISOString(),
          ...(part?.trim() ? { part: part.trim() } : {}),
          ...(numbered === false ? { numbered: false } : {}),
        };
        // The id is fresh, so a file by this name belongs to no chapter — but
        // it is someone's prose, and it is not written over.
        if (chapterFileExists(filename)) {
          throw new BookMCPError(
            `chapters/${filename} already exists and belongs to no chapter in the registry. Move or rename it, then create the chapter again; nothing was changed.`
          );
        }

        // Link the plan entry this chapter was written from: the one named,
        // or an unlinked one with the same title. Done before the chapter file
        // is written, because it is the step that can fail (an unreadable
        // outline); the other way round a failure left a chapter file behind
        // that the registry, never saved, did not know about.
        const planTitle = plannedTitle ?? trimmedTitle;
        const found = await updateOutlineIfPresent((outline) => {
          for (const act of outline.acts) {
            for (const entry of act.chapters) {
              if (!entry.chapterId && normalizeForCompare(entry.title) === normalizeForCompare(planTitle)) {
                entry.chapterId = meta.id;
                return undefined;
              }
            }
          }
          return false;
        });
        linkedToOutline = found ? planTitle : null;

        saveChapterContent(registry, meta, chapterContent);
        registry.chapters.push(meta);
        placeChapter(registry, meta, order ?? registry.chapters.length);
      });

      return writeReply(
        brief,
        {
          message: `Chapter "${trimmedTitle}" created.`,
          chapterId: id,
          filename,
          path: `chapters/${filename}`,
          meta,
          ...(linkedToOutline ? { outline: `Linked to the outline entry "${linkedToOutline}".` } : {}),
        },
        chapterBrief(meta)
      );
    }
  );

  // book_chapter_read
  server.tool(
    "book_chapter_read",
    "Read a chapter's full content plus its metadata. Give fromParagraph and/or toParagraph to read only part of it — useful for a long chapter when only one passage matters.",
    {
      chapterId: z
        .string()
        .describe('Chapter ID (e.g. "ch-001"), chapter title, or "#N" for the Nth chapter in reading order'),
      fromParagraph: z
        .number()
        .optional()
        .describe(
          "First paragraph to return, 1-based. Paragraphs are separated by blank lines, and book_chapter_find reports the number of each match. Omit for the start of the chapter."
        ),
      toParagraph: z
        .number()
        .optional()
        .describe(
          "Last paragraph to return, inclusive. Omit for the end of the chapter."
        ),
    },
    async ({ chapterId, fromParagraph, toParagraph }) => {
      const registry = requireProject();
      const chapter = resolveChapter(registry, chapterId);
      const content = readChapterFile(chapter.filename);

      // Unchanged when neither bound is given: the whole chapter, same shape
      // as before.
      if (fromParagraph === undefined && toParagraph === undefined) {
        return jsonResult({ meta: chapter, content });
      }

      const paragraphs = splitParagraphs(content);
      const total = paragraphs.length;
      const from = fromParagraph ?? 1;
      const to = toParagraph ?? total;

      if (!Number.isInteger(from) || !Number.isInteger(to)) {
        throw new BookMCPError("Paragraph numbers must be whole numbers.");
      }
      if (from < 1 || to < 1) {
        throw new BookMCPError("Paragraph numbers start at 1.");
      }
      // Checked before from > to: with toParagraph left out it defaults to the
      // last paragraph, so an out-of-range start would otherwise be reported
      // as being "after" a bound the caller never passed.
      if (from > total) {
        throw new BookMCPError(
          `Chapter "${chapter.id}" has ${total} paragraph(s), so paragraph ${from} does not exist.`
        );
      }
      if (from > to) {
        throw new BookMCPError(
          `fromParagraph (${from}) is after toParagraph (${to}).`
        );
      }

      const slice = paragraphs.slice(from - 1, Math.min(to, total));
      const text = content.slice(
        slice[0].start,
        slice[slice.length - 1].end
      );

      return jsonResult({
        meta: chapter,
        content: text,
        paragraphRange: {
          from,
          to: Math.min(to, total),
          totalParagraphs: total,
          truncated: from > 1 || to < total,
        },
      });
    }
  );

  // book_chapter_update
  server.tool(
    "book_chapter_update",
    "Update a chapter: content, title, synopsis, status, the part it belongs to, or whether it carries a number. Every field is optional, so it can retitle a chapter without touching its prose. content replaces the WHOLE chapter — for a partial change use book_chapter_replace_text, book_chapter_append or book_chapter_insert instead. A content more than 30% shorter than the current text is refused unless confirmShrink=true.",
    {
      chapterId: z
        .string()
        .describe('Chapter ID (e.g. "ch-001"), current chapter title, or "#N" for the Nth chapter in reading order'),
      content: z
        .string()
        .optional()
        .describe(
          "Full updated chapter content — it replaces the whole chapter (leave out to keep the prose)"
        ),
      confirmShrink: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Set to true to confirm that content is meant to be more than 30% shorter than the current chapter. Without it such an update is refused and nothing is written (default: false)"
        ),
      title: z
        .string()
        .optional()
        .describe("New chapter title (renames the file and the heading too)"),
      synopsis: z.string().optional().describe("Updated chapter synopsis"),
      status: z
        .enum(["outline", "draft", "review", "final"])
        .optional()
        .describe("Updated chapter status"),
      part: z
        .string()
        .optional()
        .describe('The part of the book it belongs to ("" takes it out of any part)'),
      numbered: z
        .boolean()
        .optional()
        .describe("false for a prologue or epilogue that carries no chapter number"),
      brief: briefSchema,
    },
    async ({ chapterId, content, confirmShrink, title, synopsis, status, part, numbered, brief }) => {
      if (
        content === undefined &&
        title === undefined &&
        synopsis === undefined &&
        status === undefined &&
        part === undefined &&
        numbered === undefined
      ) {
        throw new BookMCPError(
          "Nothing to update: pass at least one of content, title, synopsis, status, part or numbered."
        );
      }

      const warnings: string[] = [];
      let renameDetails: Record<string, unknown> | undefined;
      let chapter!: ChapterMeta;
      let snapshotTimestamp: string | null = null;

      await updateRegistry(async (registry) => {
        chapter = resolveChapter(registry, chapterId);

        // A content that suddenly loses a large part of the chapter is far
        // more often a partial text sent by mistake than a deliberate cut.
        // Checked before anything below renames or writes, so a refusal
        // leaves the chapter exactly as it was.
        // A registered chapter with words whose file is gone was moved or
        // renamed outside this server. Its file reads as empty, so the shrink
        // check below would wave anything through, and the write would start
        // a new file while the real prose sits elsewhere unnoticed.
        if (content !== undefined && chapter.wordCount > 0 && !chapterFileExists(chapter.filename)) {
          throw new BookMCPError(
            `chapters/${chapter.filename} is missing, though the registry counts ${chapter.wordCount} words for "${chapter.title}". Find the file in chapters/ and put it back under that name before writing; nothing was changed.`
          );
        }
        if (content !== undefined && !confirmShrink) {
          const refused = shrinkRefusal(
            chapter,
            countWords(readChapterFile(chapter.filename)),
            countWords(content)
          );
          if (refused) throw new BookMCPError(refused);
        }

        // The previous prose is filed away before anything in this call
        // changes it. This runs ahead of applyTitle because a rename rewrites
        // the heading and moves the file, so a snapshot taken afterwards
        // would already carry part of the new state.
        snapshotTimestamp =
          content !== undefined
            ? snapshotIfChanged(chapter.id, chapter.filename, content)
            : null;

        const titleBefore = chapter.title;
        if (title !== undefined) {
          const result = await applyTitle(registry, chapter, title, {
            updateOutline: true,
          });
          warnings.push(...result.warnings);
          renameDetails = result.details;
        }

        if (content !== undefined) {
          // A new title and new content in one call: the content is written
          // after the rename, so a heading in it that still spells the old
          // title is renamed too, as applyTitle did for the old content.
          let text = content;
          if (title !== undefined && chapter.title !== titleBefore) {
            const retitled = retitleContent(content, titleBefore, chapter.title);
            text = retitled.content;
            if (renameDetails) renameDetails.headingUpdated = retitled.headingUpdated;
            const heading = leadingHeadingText(text);
            if (!retitled.headingUpdated && heading !== null && normalizeForCompare(heading) !== normalizeForCompare(chapter.title)) {
              warnings.push(
                `The new content opens with the heading "${heading}", not the new title "${chapter.title}"; it was kept as written.`
              );
            }
          }
          saveChapterContent(registry, chapter, text);
        }
        if (synopsis !== undefined) chapter.synopsis = synopsis;
        if (status) chapter.status = status;
        if (part !== undefined) {
          if (part.trim()) chapter.part = part.trim();
          else delete chapter.part;
        }
        if (numbered !== undefined) {
          if (numbered) delete chapter.numbered;
          else chapter.numbered = false;
        }
        chapter.updatedAt = new Date().toISOString();
      });

      // Marking a chapter final with feedback still open on it is allowed —
      // the author decides — but never silent.
      if (status === "final") {
        const open = (getNotes()?.notes ?? []).filter(
          (n) => n.chapterId === chapter.id && n.status === "open"
        );
        if (open.length) {
          warnings.push(
            `${open.length} open note(s) on this chapter (${[...new Set(open.map((n) => n.source))].join(
              ", "
            )}). See them with book_note_list chapterId="${chapter.id}".`
          );
        }
        const placeholders = findPlaceholders(readChapterFile(chapter.filename));
        if (placeholders.length) {
          warnings.push(
            `${placeholders.length} placeholder(s) still in the text (${placeholders
              .slice(0, 3)
              .map((p) => p.marker)
              .join(", ")}${placeholders.length > 3 ? ", …" : ""}). See them with book_todo_list chapters=["${chapter.id}"].`
          );
        }
      }

      return writeReply(
        brief,
        {
          message: `Chapter "${chapter.title}" updated.`,
          wordCount: chapter.wordCount,
          meta: chapter,
          ...(snapshotTimestamp
            ? {
                previousVersionSaved: snapshotTimestamp,
                hint: "Use book_chapter_history_list to review earlier versions, or book_chapter_revert to restore one.",
              }
            : {}),
          ...(renameDetails ? { rename: renameDetails } : {}),
          ...(warnings.length ? { warnings } : {}),
        },
        chapterBrief(chapter)
      );
    }
  );

  // book_chapter_rename
  server.tool(
    "book_chapter_rename",
    "Rename a chapter: updates the registry, the chapter file name, the heading inside the file and the matching outline entry",
    {
      chapterId: z
        .string()
        .describe('Chapter ID (e.g. "ch-001"), current chapter title, or "#N" for the Nth chapter in reading order'),
      title: z.string().describe("New chapter title"),
      synopsis: z
        .string()
        .optional()
        .describe("Optionally update the synopsis in the same call"),
      updateOutline: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "Also rename the chapter in the outline when it is listed there (default: true)"
        ),
      brief: briefSchema,
    },
    async ({ chapterId, title, synopsis, updateOutline, brief }) => {
      let chapter!: ChapterMeta;
      let warnings!: string[];
      let details!: Record<string, unknown>;

      await updateRegistry(async (registry) => {
        chapter = resolveChapter(registry, chapterId);
        ({ warnings, details } = await applyTitle(registry, chapter, title, {
          updateOutline,
        }));
        if (synopsis !== undefined) chapter.synopsis = synopsis;
      });

      return writeReply(
        brief,
        {
          message: `Chapter "${details.previousTitle}" renamed to "${chapter.title}".`,
          chapterId: chapter.id,
          path: `chapters/${chapter.filename}`,
          ...details,
          meta: chapter,
          ...(warnings.length ? { warnings } : {}),
        },
        chapterBrief(chapter)
      );
    }
  );

  // book_chapter_delete
  server.tool(
    "book_chapter_delete",
    "Delete a chapter from the manuscript. The chapter file is moved to .book-mcp/trash/ so it can be recovered by hand.",
    {
      chapterId: z
        .string()
        .describe('Chapter ID (e.g. "ch-001"), chapter title, or "#N" for the Nth chapter in reading order'),
      confirm: z
        .boolean()
        .describe(
          "Must be true. Guards against deleting a chapter by accident — deleting removes prose from the manuscript."
        ),
      keepFile: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Keep the markdown file in chapters/ and only unregister the chapter (default: false)"
        ),
      brief: briefSchema,
    },
    async ({ chapterId, confirm, keepFile, brief }) => {
      let chapter!: ChapterMeta;
      let references!: string[];
      // Set inside the registry transaction; typed with `as` so TypeScript
      // does not narrow them to null for the reply after it.
      let trashedPath = null as string | null;
      let trashedHistory = null as { path: string; count: number } | null;
      let remaining!: ChapterMeta[];

      await updateRegistry((registry) => {
        chapter = resolveChapter(registry, chapterId);

        if (!confirm) {
          throw new BookMCPError(
            `Chapter "${chapter.id}" ("${chapter.title}", ${chapter.wordCount} words) was not deleted. Call book_chapter_delete again with confirm=true to delete it.`
          );
        }

        references = findReferences(chapter);
        // Pin the counter before the chapter leaves, so a project from before
        // the counter keeps this id spent even if the trash is emptied later.
        reserveChapterNumber(registry);
        // The words leave the book either way, so the day's tally shows it.
        recordWords(registry, chapter.id, countWords(readChapterFile(chapter.filename)), 0);
        trashedPath = keepFile ? null : trashChapterFile(chapter.filename);
        // Ids are reused once the highest chapter is deleted, so the revisions
        // go with the chapter rather than waiting for its successor.
        trashedHistory = keepFile ? null : trashHistory(chapter.id);

        registry.chapters = registry.chapters.filter((c) => c.id !== chapter.id);
        // Deleting from the middle leaves a gap, so positions are closed up.
        // Ids stay as they are: the story bible and the timeline point at them.
        registry.chapters.sort((a, b) => a.order - b.order);
        registry.chapters.forEach((c, index) => {
          c.order = index + 1;
        });
        remaining = registry.chapters;
      });

      return writeReply(brief, {
        message: `Chapter "${chapter.title}" (${chapter.id}) deleted.`,
        deleted: {
          id: chapter.id,
          title: chapter.title,
          wordCount: chapter.wordCount,
          status: chapter.status,
        },
        file: keepFile
          ? `Left in place at chapters/${chapter.filename}.`
          : trashedPath
          ? `Moved to ${trashedPath}.`
          : "No chapter file existed on disk.",
        ...(trashedHistory
          ? {
              history: `${trashedHistory.count} saved version(s) moved to ${trashedHistory.path}.`,
            }
          : {}),
        chapters: remaining.map((c) => ({
          id: c.id,
          title: c.title,
          order: c.order,
        })),
        ...(references.length
          ? {
              danglingReferences: references,
              hint: "These still point at the deleted chapter. Update them with the story bible and outline tools.",
            }
          : {}),
      }, { id: chapter.id, status: "deleted" }, references);
    }
  );

  // book_chapter_list
  server.tool(
    "book_chapter_list",
    "List the chapters in reading order with status and word counts. For a long book, page through it: act for one act of the outline, fromChapter to start further in, limit for how many — the reply's page.nextFromChapter continues where it stopped.",
    {
      act: actSchema,
      fromChapter: z
        .union([z.number(), z.string()])
        .optional()
        .describe(
          'Start at this chapter: its number in reading order (as "#N" counts), or its id or title (default: the first)'
        ),
      limit: limitSchema,
    },
    async ({ act, fromChapter, limit }) => {
      const registry = requireProject();
      const { chapters, page } = chapterPage(registry, { act, fromChapter, limit });

      const table = chapters.map((c) => ({
        id: c.id,
        title: c.title,
        status: c.status,
        wordCount: c.wordCount,
        synopsis: c.synopsis,
        order: c.order,
        ...(c.part ? { part: c.part } : {}),
        ...(c.numbered === false ? { numbered: false } : {}),
      }));

      return jsonResult({ chapters: table, ...(page ? { page } : {}) });
    }
  );

  // book_chapter_reorder
  server.tool(
    "book_chapter_reorder",
    "Change chapter order",
    {
      chapterId: z
        .string()
        .describe('Chapter ID (e.g. "ch-001"), chapter title, or "#N" for the Nth chapter in reading order'),
      newOrder: z.number().describe("New order position"),
      brief: briefSchema,
    },
    async ({ chapterId, newOrder, brief }) => {
      requireWholePosition(newOrder, "newOrder");
      let chapter!: ChapterMeta;
      let ordered!: ChapterMeta[];
      let position = newOrder;

      await updateRegistry((registry) => {
        chapter = resolveChapter(registry, chapterId);
        position = placeChapter(registry, chapter, newOrder);
        ordered = registry.chapters;
      });

      return writeReply(
        brief,
        {
          message: `Chapter "${chapter.title}" moved to position ${position}${
            position !== newOrder ? ` (the last; the book has ${ordered.length} chapters)` : ""
          }.`,
          chapters: ordered.map((c) => ({
            id: c.id,
            title: c.title,
            order: c.order,
          })),
        },
        chapterBrief(chapter)
      );
    }
  );

  // book_stats
  server.tool(
    "book_stats",
    "Return manuscript-wide statistics",
    {},
    async () => {
      const registry = requireProject();

      const totalWordCount = registry.chapters.reduce(
        (sum, c) => sum + c.wordCount,
        0
      );
      const byStatus: Record<string, number> = {};
      for (const c of registry.chapters) {
        byStatus[c.status] = (byStatus[c.status] || 0) + 1;
      }

      // The extent as a publisher quotes it: in Normseiten (30 lines of 60
      // characters) and in characters, counted over the whole book.
      const extent = measureExtent(
        assembleBook(registry, chaptersInOrder(registry), { includeMatter: false })
      );

      return jsonResult({
        totalWordCount,
        targetWordCount: registry.targetWordCount,
        normPages: extent.normPages,
        charactersWithSpaces: extent.characters,
        percentComplete: Math.round(
          (totalWordCount / registry.targetWordCount) * 100
        ),
        chapterCount: registry.chapters.length,
        byStatus,
        estimatedReadingTimeMinutes: estimateReadingTime(totalWordCount),
      });
    }
  );
}
