/** Rules every skill's files keep, wherever they come from. */
import type { LibrarySkillFile } from "@t3tools/contracts/agentLibrary";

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

/** Why a skill cannot be made of files with these paths. */
export function skillPathsProblem(paths: ReadonlyArray<string>): string | undefined {
  const seen = new Set<string>();
  for (const file of paths) {
    if (!isSkillFilePath(file)) return badPath(file);
    // macOS and Windows would write two such files over each other.
    const key = file.toLowerCase();
    if (seen.has(key)) return `It has ${file} twice.`;
    seen.add(key);
  }
  return paths.includes("SKILL.md") ? undefined : "It has no SKILL.md.";
}

export const byPath = (a: { readonly path: string }, b: { readonly path: string }) =>
  a.path < b.path ? -1 : 1;

/** The files in a stable order with one spelling of their contents, or why they cannot be used. */
export function normalizeSkillFiles(
  given: ReadonlyArray<LibrarySkillFile>,
): { readonly files: ReadonlyArray<LibrarySkillFile> } | { readonly problem: string } {
  const files = given.filter((file) => !isIgnoredSkillFile(file.path));
  const problem = skillPathsProblem(files.map((file) => file.path));
  if (problem !== undefined) return { problem };
  return {
    files: files
      .map((file) => ({
        ...file,
        contentBase64: Buffer.from(file.contentBase64, "base64").toString("base64"),
      }))
      .sort(byPath),
  };
}
