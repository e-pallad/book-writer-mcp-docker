// The author's name as the book prints it. The author profile is the more
// considered name when there is one; the registry's author is what book_init
// was given in passing. Every export and the copyright line use this, so the
// EPUB, the DOCX and the Markdown export no longer name different people.

import { getAuthorProfile } from "../storage/filestore";
import { Registry } from "../storage/schema";

export function bookAuthor(registry: Registry): string {
  return getAuthorProfile()?.name?.trim() || registry.author;
}
