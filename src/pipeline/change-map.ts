import { join } from "node:path";
import { plural } from "../format.ts";
import { DIFF_PATH, type PreparedReview } from "./prepare.ts";

// The change map lists code outside the diff that uses what the change defines, removes or uses. It puts that code in
// front of every reviewer before they start, so a reviewer does not have to think of the search to find it. It uses no
// model. It reads names from the diff with Ruby rules and finds their uses with git grep, by name only.

// A name used in more files than this is too common to point at related code.
const MAX_FILES_PER_NAME = 15;
const MAX_HITS_PER_NAME = 8;
// Stops adding names once the map reaches this size, about 3k tokens.
const MAX_MAP_CHARS = 12_000;
const MAX_HIT_CHARS = 160;
// Files reviewers never read, and code that is not the repository's own.
const IGNORED_DIRS = [".clueless", ".git", "node_modules", "vendor"];

const DEFINITION = /^\s*(?:def\s+(?:self\.)?([a-z_]\w*[?!]?)|(?:class|module)\s+(?:[A-Z]\w*::)*([A-Z]\w*))/;
const CONSTANT = /\b[A-Z]\w+(?:::[A-Z]\w+)+\b/g;
// Rails request parameters, such as params[:MessagingServiceSid]. Code that reads the same key handles the same input.
const PARAMS_KEY = /params\[\s*(?::|["'])(\w+)["']?\s*\]/g;
const TOKEN = /[A-Za-z_]\w*(?:::[A-Z]\w*)*[?!]?/g;

export type DiffFile = { path: string; added: string[]; removed: string[] };

export type CandidateNames = {
  // Defined on added lines.
  changed: string[];
  // Defined only on removed lines.
  removed: string[];
  // Namespaced constants on changed lines. Some come from libraries.
  constants: string[];
  params: string[];
};

export type Reference = { path: string; line: number; text: string };

export type MapEntry = { name: string; references: Reference[] };

export type ChangeMapSections = {
  removed: MapEntry[];
  changed: MapEntry[];
  used: MapEntry[];
  // Names left out because the map reached its size limit.
  omitted: number;
};

export type ChangeMap = { text: string; names: number };

export function isTestPath(path: string): boolean {
  return /(^|\/)(spec|test|tests|__tests__)\//.test(path) || /[._](spec|test)\.[a-z]+$/.test(path);
}

function isIgnored(path: string): boolean {
  return IGNORED_DIRS.some((dir) => path.startsWith(`${dir}/`));
}

export function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let oldPath = "";
  for (const text of diff.split("\n")) {
    if (text.startsWith("diff --git ")) {
      file = undefined;
    } else if (text.startsWith("--- ") && !file) {
      oldPath = text.startsWith("--- a/") ? text.slice("--- a/".length) : "";
    } else if (text.startsWith("+++ ") && !file) {
      // A deleted file has no new path, so it keeps its old one.
      file = { path: text === "+++ /dev/null" ? oldPath : text.slice("+++ b/".length), added: [], removed: [] };
      files.push(file);
    } else if (!file || text.startsWith("@@")) {
      continue;
    } else if (text.startsWith("+")) {
      file.added.push(text.slice(1));
    } else if (text.startsWith("-")) {
      file.removed.push(text.slice(1));
    }
  }
  return files;
}

function definitionName(text: string): string | undefined {
  const match = DEFINITION.exec(text);
  return match?.[1] ?? match?.[2];
}

export function candidateNames(files: readonly DiffFile[]): CandidateNames {
  const changed = new Set<string>();
  const removed = new Set<string>();
  const constants = new Set<string>();
  const params = new Set<string>();
  const sources = files.filter((file) => !isTestPath(file.path));
  for (const file of sources) {
    for (const text of file.added) {
      const name = definitionName(text);
      if (name) changed.add(name);
    }
  }
  for (const file of sources) {
    for (const text of file.removed) {
      const name = definitionName(text);
      if (name && !changed.has(name)) removed.add(name);
    }
    for (const text of [...file.added, ...file.removed]) {
      for (const [constant] of text.matchAll(CONSTANT)) constants.add(constant);
      for (const match of text.matchAll(PARAMS_KEY)) if (match[1]) params.add(match[1]);
    }
  }
  return { changed: [...changed], removed: [...removed], constants: [...constants].sort(), params: [...params].sort() };
}

async function gitGrep(dir: string, args: readonly string[]): Promise<string> {
  const proc = Bun.spawn(["git", "grep", "--no-index", "-I", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  // Exit code 1 means no match.
  if (exitCode > 1) throw new Error(`git grep failed: ${stderr.trim()}`);
  return stdout;
}

// Channel::TwilioSms -> channel/twilio_sms.rb, the file Rails autoloads it from.
function constantPath(constant: string): string {
  const snake = (part: string) => part.replace(/([a-z\d])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").toLowerCase();
  return `${constant.split("::").map(snake).join("/")}.rb`;
}

// The constants the repository defines itself. A constant counts when a file sits at its Rails autoload path, or when
// a class or module line names it in full. The others come from libraries.
export async function definedConstants(dir: string, constants: readonly string[]): Promise<string[]> {
  if (constants.length === 0) return [];
  const rubyFiles: string[] = [];
  for await (const path of new Bun.Glob("**/*.rb").scan({ cwd: dir })) {
    if (!isTestPath(path) && !isIgnored(path)) rubyFiles.push(path);
  }
  const alternatives = constants.join("|");
  const pattern = `^[[:space:]]*(class|module)[[:space:]]+(::)?(${alternatives})([^A-Za-z0-9_:]|$)`;
  const declared = new Set<string>();
  for (const line of (await gitGrep(dir, ["-E", "-e", pattern, "--", "*.rb"])).split("\n")) {
    const separator = line.indexOf(":");
    const path = line.slice(0, separator);
    if (separator < 0 || isTestPath(path) || isIgnored(path)) continue;
    const name = /^\s*(?:class|module)\s+(?:::)?([A-Z][\w:]*)/.exec(line.slice(separator + 1))?.[1];
    if (name) declared.add(name);
  }
  return constants.filter((constant) => {
    const path = constantPath(constant);
    return declared.has(constant) || rubyFiles.some((file) => file === path || file.endsWith(`/${path}`));
  });
}

// Every name a line refers to, including each run of parts of a namespaced constant.
function lineTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const [token] of text.matchAll(TOKEN)) {
    const parts = token.split("::");
    for (let start = 0; start < parts.length; start++) {
      for (let end = start + 1; end <= parts.length; end++) tokens.add(parts.slice(start, end).join("::"));
    }
  }
  return tokens;
}

// Whole-word uses of each name, outside the excluded paths and tests. One git grep for all names.
export async function findReferences(
  dir: string,
  names: readonly string[],
  excluded: ReadonlySet<string>,
): Promise<Map<string, Reference[]>> {
  const references = new Map<string, Reference[]>(names.map((name) => [name, []]));
  if (names.length === 0) return references;
  const output = await gitGrep(dir, ["-n", "-w", "-F", ...names.flatMap((name) => ["-e", name])]);
  for (const line of output.split("\n")) {
    const match = /^(.+?):(\d+):(.*)$/.exec(line);
    if (!match) continue;
    const [, path = "", lineNumber = "", content = ""] = match;
    if (excluded.has(path) || isTestPath(path) || isIgnored(path)) continue;
    const tokens = lineTokens(content);
    const reference = { path, line: Number(lineNumber), text: content.trim().slice(0, MAX_HIT_CHARS) };
    for (const name of names) if (tokens.has(name)) references.get(name)?.push(reference);
  }
  return references;
}

function renderEntry(entry: MapEntry): string[] {
  const lines = [`- \`${entry.name}\` (${plural(entry.references.length, "hit")})`];
  for (const reference of entry.references.slice(0, MAX_HITS_PER_NAME)) {
    lines.push(`  - ${reference.path}:${reference.line}  ${reference.text}`);
  }
  if (entry.references.length > MAX_HITS_PER_NAME) lines.push(`  - ${entry.references.length - MAX_HITS_PER_NAME} more`);
  return lines;
}

const HEADER = [
  "## Change map",
  "",
  "A static index built from the diff with git grep. It matches names only, so it misses dynamic calls and may list unrelated code that shares a name. It leaves out the changed files and tests. Search the code before you claim a name has no other uses.",
];

export function renderChangeMap(sections: ChangeMapSections): string {
  const section = (title: string, entries: readonly MapEntry[]) => [
    "",
    `### ${title}`,
    "",
    ...(entries.length > 0 ? entries.flatMap(renderEntry) : ["None found."]),
  ];
  const omitted = sections.omitted;
  return [
    ...HEADER,
    ...section("Removed definitions that other code still references", sections.removed),
    ...section("Callers of definitions the change touches", sections.changed),
    ...section("Other code that uses the same names", sections.used),
    ...(omitted > 0 ? ["", `${plural(omitted, "more name")} ${omitted === 1 ? "was" : "were"} left out to keep the map short.`] : []),
  ].join("\n");
}

export async function buildChangeMap(prepared: PreparedReview): Promise<ChangeMap> {
  const dir = prepared.snapshot.dir;
  const candidates = candidateNames(parseDiff(await Bun.file(join(dir, DIFF_PATH)).text()));
  const names = {
    removed: candidates.removed,
    changed: candidates.changed,
    used: [...(await definedConstants(dir, candidates.constants)), ...candidates.params],
  };
  const changedPaths = new Set(
    prepared.changedFiles.flatMap((file) => (file.previousPath ? [file.path, file.previousPath] : [file.path])),
  );
  const references = await findReferences(dir, [...names.removed, ...names.changed, ...names.used], changedPaths);

  const fileCount = (name: string) => new Set(references.get(name)?.map((reference) => reference.path)).size;
  const useful = (name: string) => fileCount(name) > 0 && fileCount(name) <= MAX_FILES_PER_NAME;
  // The most specific names first: they point at the fewest files.
  const bySpecificity = (a: string, b: string) => fileCount(a) - fileCount(b) || a.localeCompare(b);

  // Fills removed, then changed, then used, until the map reaches its size limit.
  const sections: ChangeMapSections = { removed: [], changed: [], used: [], omitted: 0 };
  let size = renderChangeMap(sections).length;
  for (const key of ["removed", "changed", "used"] as const) {
    for (const name of [...new Set(names[key])].filter(useful).sort(bySpecificity)) {
      const entry = { name, references: references.get(name) ?? [] };
      const length = renderEntry(entry).join("\n").length + 1;
      if (size + length > MAX_MAP_CHARS) {
        sections.omitted++;
        continue;
      }
      sections[key].push(entry);
      size += length;
    }
  }
  const count = sections.removed.length + sections.changed.length + sections.used.length;
  return { text: renderChangeMap(sections), names: count };
}
