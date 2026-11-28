// Where the export tools may write.
//
// Every export takes an optional outputPath from the client. Over HTTP that
// client is remote, and the model choosing the path can be steered by text it
// has read, so the path is not trusted: it must land inside the project
// directory, not in the server's own data (.book-mcp/) or the chapter files,
// and carry the extension of what is being written. A relative path is taken
// relative to the project, not to the process's working directory — in the
// container that is /app, outside the data volume, so a file written there
// was lost at the next update.

import * as fs from "fs";
import * as path from "path";
import { getProjectPaths } from "./filestore";
import { BookMCPError } from "../utils/errors";

/** The nearest existing ancestor of `target`, resolved through symlinks, with the rest appended. */
function realPathOf(target: string): string {
  const missing: string[] = [];
  let current = target;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...missing);
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Resolves an export's output path against the project and checks it, then
 * creates the folder it goes in. `defaultName` is used when no path is given;
 * `extensions` are the endings the file may have (".epub").
 */
export function resolveOutputPath(requested: string | undefined, defaultName: string, extensions: string[]): string {
  const { projectDir, mcpDir, chaptersDir } = getProjectPaths();
  const project = realPathOf(path.resolve(projectDir));
  const target = realPathOf(path.resolve(project, requested?.trim() || defaultName));

  if (!isInside(target, project) || target === project) {
    throw new BookMCPError(
      `outputPath must be a file inside the project folder (${project}); "${requested}" is not. Give a name such as "${defaultName}" or "exports/${defaultName}".`
    );
  }
  for (const reserved of [mcpDir, chaptersDir]) {
    if (isInside(target, realPathOf(path.resolve(reserved)))) {
      throw new BookMCPError(
        `outputPath may not point into ${path.relative(project, realPathOf(path.resolve(reserved))) || reserved}/: that folder holds the book itself.`
      );
    }
  }
  if (!extensions.some((ext) => target.toLowerCase().endsWith(ext.toLowerCase()))) {
    throw new BookMCPError(`outputPath must end in ${extensions.join(" or ")}.`);
  }
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    throw new BookMCPError(`outputPath "${requested}" is a folder; give a file name.`);
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  return target;
}
