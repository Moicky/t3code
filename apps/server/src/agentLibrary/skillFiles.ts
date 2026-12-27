/** Rules every skill's files keep, wherever they come from. */
import type { LibrarySkillFile } from "@t3tools/contracts/agentLibrary";

export const MAX_SKILL_FILES = 500;
export const MAX_SKILL_BYTES = 5 * 1024 * 1024;

export const TOO_LARGE = `It has more than ${MAX_SKILL_FILES} files or ${MAX_SKILL_BYTES / 1024 / 1024} MiB.`;

/** Folders T3 Code keeps for a moment while it changes files. */
export const LEFTOVER_PREFIX = ".t3-library-";

/** Written by the OS, by running a skill or by a save that was cut off, so no part of the skill. */
export const isIgnoredSkillFile = (file: string) =>
  file
    .split("/")
    .some(
      (part) =>
        /^(?:\.DS_Store|Thumbs\.db|desktop\.ini|__pycache__|\._.*)$/i.test(part) ||
        part.startsWith(LEFTOVER_PREFIX),
    );

/** A path that stays in the skill's folder and exists on every platform. */
export const isSkillFilePath = (file: string) =>
  file.length <= 512 &&
  !/[\\<>:"|?*\u0000-\u001F]/.test(file) &&
  file
    .split("/")
    .every((part) => part !== "" && !/[. ]$/.test(part) && part.toLowerCase() !== ".git");

export const badPath = (file: string) =>
  `The file path ${JSON.stringify(file)} is not allowed in a skill.`;

/** The files in a stable order with one spelling of their contents, or why they cannot be used. */
export function normalizeSkillFiles(
  given: ReadonlyArray<LibrarySkillFile>,
): { readonly files: ReadonlyArray<LibrarySkillFile> } | { readonly problem: string } {
  const files = given.filter((file) => !isIgnoredSkillFile(file.path));
  const seen = new Set<string>();
  let bytes = 0;
  const result: Array<LibrarySkillFile> = [];
  if (files.length > MAX_SKILL_FILES) return { problem: TOO_LARGE };
  for (const file of files) {
    if (!isSkillFilePath(file.path)) {
      return { problem: badPath(file.path) };
    }
    // macOS and Windows would write two such files over each other.
    const key = file.path.toLowerCase();
    if (seen.has(key)) return { problem: `It has ${file.path} twice.` };
    seen.add(key);
    const content = Buffer.from(file.contentBase64, "base64");
    bytes += content.byteLength;
    if (bytes > MAX_SKILL_BYTES) return { problem: TOO_LARGE };
    result.push({ ...file, contentBase64: content.toString("base64") });
  }
  if (!files.some((file) => file.path === "SKILL.md")) return { problem: "It has no SKILL.md." };
  return { files: result.sort((a, b) => (a.path < b.path ? -1 : 1)) };
}
