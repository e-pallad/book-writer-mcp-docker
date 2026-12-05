// The author profile and the bio built from it.
//
// The server never fetches a profile from anywhere. The author (or Claude,
// from text the author pasted) fills the profile in with
// book_author_update_profile; the bio is then composed from those fields.
// Nothing here makes a network request.

import { z } from "zod";
import { ToolServer } from "./tool-server";
import { getRegistry, getAuthorProfile, updateAuthorProfile, upsertAuthorProfile } from "../storage/filestore";
import { AuthorProfile, Registry } from "../storage/schema";
import { BookMCPError } from "../utils/errors";
import { countWords } from "../utils/wordcount";
import { briefSchema, writeReply } from "./brief";

const NO_PROJECT = "No book project found. Run book_init first.";

/** "a writer", "an editor"; left alone when it already starts with an article. */
function withArticle(role: string): string {
  const text = role.trim();
  if (/^(a|an|the)\s/i.test(text)) return text;
  return (/^[aeiou]/i.test(text) ? "an " : "a ") + text;
}

/** "x", "x and y", "x, y, and z". */
function listOf(items: string[]): string {
  const clean = items.map((s) => s.trim()).filter(Boolean);
  if (clean.length <= 1) return clean.join("");
  if (clean.length === 2) return `${clean[0]} and ${clean[1]}`;
  return `${clean.slice(0, -1).join(", ")}, and ${clean[clean.length - 1]}`;
}

/** What kind of book the closing sentence calls it. */
function kindOfBook(genre: string): string {
  const g = genre.toLowerCase();
  const kinds: [RegExp, string][] = [
    [/memoir/, "memoir"],
    [/poe(try|m)/, "collection"],
    [/non-?fiction|guide|business|self-help/, "book"],
    [/sci(ence)?[- ]?fi/, "science fiction novel"],
    [/fantasy/, "fantasy novel"],
    [/romance/, "romance novel"],
    [/horror/, "horror novel"],
    [/thriller|mystery|crime/, "thriller"],
    [/novel|fiction/, "novel"],
  ];
  return kinds.find(([pattern]) => pattern.test(g))?.[1] ?? "book";
}

/** The opening of a summary: at most two sentences, and only if it is short. */
function summaryLead(summary: string): string | undefined {
  const sentences = summary.trim().match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [];
  const lead = sentences.slice(0, 2).join("").trim();
  if (!lead || lead.length > 300) return undefined;
  return /[.!?]$/.test(lead) ? lead : `${lead}.`;
}

/**
 * A long bio for the back cover or the about-the-author page, and a short one
 * for a sales page or a social profile. Both are a starting point: the tool
 * replies tell the caller to polish them with book_author_update_intro.
 */
export function composeBio(profile: AuthorProfile, registry: Pick<Registry, "title" | "genre">) {
  const name = profile.name.trim();
  const given = name.split(/\s+/)[0] || name;
  const title = `*${registry.title}*`;
  const role = profile.headline?.trim();
  const job = profile.experience?.find((e) => e.title?.trim());
  const published = (profile.publications ?? []).map((p) => p.trim()).filter(Boolean);

  const opening = role
    ? `${name} is ${withArticle(role)}.`
    : job
      ? `${name} works as ${withArticle(job.title)}${job.company ? ` at ${job.company}` : ""}.`
      : `${name} is the author of ${title}.`;

  const body: string[] = [];
  const employers = (profile.experience ?? []).map((e) => e.company).filter(Boolean).slice(0, 3);
  if (employers.length > 1) body.push(`${given} has worked at ${listOf(employers)}.`);

  const school = profile.education?.find((e) => e.school?.trim());
  if (school) {
    const what = [school.degree, school.field && `in ${school.field}`].filter(Boolean).join(" ");
    body.push(what ? `${given} earned ${withArticle(what)} at ${school.school}.` : `${given} studied at ${school.school}.`);
  }

  const lead = profile.summary && summaryLead(profile.summary);
  if (lead) body.push(lead);

  const skills = (profile.skills ?? []).slice(0, 3);
  if (skills.length > 0) body.push(`That background in ${listOf(skills)} shapes ${title}.`);

  if (published.length > 0) body.push(`Earlier books: ${listOf(published.map((p) => `*${p}*`))}.`);
  if (profile.location?.trim()) body.push(`${given} lives in ${profile.location.trim()}.`);

  const closing = `${title} is ${given}'s ${published.length > 0 ? "new" : "first"} ${kindOfBook(registry.genre)}.`;

  const full = [opening, ...body, closing].join(" ");
  const short = [opening, profile.location?.trim() ? `Lives in ${profile.location.trim()}.` : "", closing]
    .filter(Boolean)
    .join(" ");
  return { full, short };
}

export function registerAuthorTools(server: ToolServer): void {
  server.tool(
    "book_author_update_profile",
    "Create or update the author profile the bio is built from. To start from a CV, a website's about page or a social profile, ask the author to paste the text and fill these fields from it; the server fetches nothing itself. Lists replace the stored list.",
    {
      name: z.string().optional().describe("Author name as printed (default: the project's author)"),
      headline: z.string().optional().describe("Role in a few words (e.g. 'crime writer and former police officer')"),
      location: z.string().optional().describe("Where the author lives (e.g. 'Hamburg')"),
      summary: z.string().optional().describe("A few sentences about the author"),
      website: z.string().optional().describe("Author website or profile link, stored for reference only"),
      experience: z
        .array(
          z.object({
            title: z.string().describe("Role"),
            company: z.string().describe("Organization"),
            duration: z.string().optional().describe("Period (e.g. '2019-2023')"),
          })
        )
        .optional()
        .describe("Work history, most recent first"),
      education: z
        .array(
          z.object({
            school: z.string().describe("School or university"),
            degree: z.string().optional().describe("Degree"),
            field: z.string().optional().describe("Subject"),
          })
        )
        .optional()
        .describe("Education"),
      skills: z.array(z.string()).optional().describe("Areas of expertise"),
      publications: z.array(z.string()).optional().describe("Titles of earlier books"),
      interests: z.array(z.string()).optional().describe("Personal interests"),
      brief: briefSchema,
    },
    async ({ brief, website, ...fields }) => {
      const profile = await upsertAuthorProfile(
        () => {
          const registry = getRegistry();
          if (!registry) throw new BookMCPError(NO_PROJECT);
          return { name: registry.author, updatedAt: new Date().toISOString() };
        },
        (current) => {
          for (const [key, value] of Object.entries(fields)) {
            if (value !== undefined) (current as unknown as Record<string, unknown>)[key] = value;
          }
          if (website !== undefined) current.website = website;
          current.updatedAt = new Date().toISOString();
        }
      );

      return writeReply(
        brief,
        {
          message: "Author profile saved.",
          profile,
          tip: "Run book_author_regenerate_intro to build the bio from it.",
        },
        { id: "author", status: "updated" }
      );
    }
  );

  server.tool(
    "book_author_regenerate_intro",
    "Build the author bio (a full and a short version) from the current profile. Overwrites earlier bio text, including edits made with book_author_update_intro.",
    { brief: briefSchema },
    async ({ brief }) => {
      const registry = getRegistry();
      if (!registry) throw new BookMCPError(NO_PROJECT);

      const profile = await updateAuthorProfile((current) => {
        const bio = composeBio(current, registry);
        current.generatedIntro = bio.full;
        current.generatedIntroShort = bio.short;
        current.updatedAt = new Date().toISOString();
      });

      return writeReply(
        brief,
        {
          message: "Author bio rebuilt from the profile.",
          fullIntro: profile.generatedIntro,
          shortIntro: profile.generatedIntroShort,
          tip: "The generated text is a draft. Polish it with book_author_update_intro.",
        },
        { id: "author", status: "updated", wordCount: countWords(profile.generatedIntro ?? "") }
      );
    }
  );

  server.tool(
    "book_author_update_intro",
    "Replace the author bio text directly, the full version, the short one or both.",
    {
      fullIntro: z.string().optional().describe("Full bio (back cover, about-the-author page)"),
      shortIntro: z.string().optional().describe("Short bio (sales page, social media)"),
      brief: briefSchema,
    },
    async ({ fullIntro, shortIntro, brief }) => {
      const profile = await updateAuthorProfile((current) => {
        if (fullIntro !== undefined) current.generatedIntro = fullIntro;
        if (shortIntro !== undefined) current.generatedIntroShort = shortIntro;
        current.updatedAt = new Date().toISOString();
      });

      return writeReply(
        brief,
        { message: "Author bio saved.", fullIntro: profile.generatedIntro, shortIntro: profile.generatedIntroShort },
        { id: "author", status: "updated", wordCount: countWords(profile.generatedIntro ?? "") }
      );
    }
  );

  server.tool("book_author_get_profile", "Read the author profile and the bio", {}, async () => {
    const profile = getAuthorProfile();
    if (!profile) throw new BookMCPError("No author profile yet. Create one with book_author_update_profile.");
    return { content: [{ type: "text" as const, text: JSON.stringify(profile, null, 2) }] };
  });
}
