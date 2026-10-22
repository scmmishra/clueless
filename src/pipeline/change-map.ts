import { existsSync } from "node:fs";
import { join } from "node:path";
import { plural } from "../format.ts";
import { DIFF_PATH, type PreparedReview } from "./prepare.ts";
import { loadRubyOutline, type RubyCall, type RubyDefinition, type RubyOutline } from "./ruby-outline.ts";

// The change map puts code outside the diff in front of every reviewer before they start, so a reviewer does not have
// to think of the search to find it. It looks both ways. Inward, it shows the definitions of methods the change calls.
// Outward, it lists the code that calls what the change defines or removes, and the code that uses the same constants
// and request keys. It uses no model. Prism parses the changed Ruby files, and git grep finds definitions and uses by
// name, so it cannot tell two methods with the same name apart.

// A name used in more files than this is too common to point at related code.
const MAX_FILES_PER_NAME = 15;
const MAX_HITS_PER_NAME = 8;
const MAX_DEFINITION_LINES = 8;
// Stops adding entries once the map reaches this size, about 3k tokens.
const MAX_MAP_CHARS = 12_000;
const MAX_HIT_CHARS = 160;
// Files reviewers never read, and code that is not the repository's own.
const IGNORED_DIRS = [".clueless", ".git", "node_modules", "vendor"];

const CONSTANT = /\b[A-Z]\w+(?:::[A-Z]\w+)+\b/g;
// Rails request parameters, such as params[:MessagingServiceSid]. Code that reads the same key handles the same input.
const PARAMS_KEY = /params\[\s*(?::|["'])(\w+)["']?\s*\]/g;
const TOKEN = /[A-Za-z_]\w*(?:::[A-Z]\w*)*[?!]?/g;
const PLAIN_VARIABLE = /^@?([a-z_][a-z0-9_]*)$/;

export type DiffLine = { number: number; text: string };

export type DiffFile = {
  path: string;
  // Numbered in the branch version.
  added: DiffLine[];
  // Numbered in the base version.
  removed: DiffLine[];
};

export type Reference = { path: string; line: number; text: string };

export type DefinitionSite = { path: string; line: number };

export type MapEntry = { name: string; references: Reference[] };

export type ReliedOnEntry = {
  // The call as written, such as conversation.assignee_type.
  call: string;
  path: string;
  startLine: number;
  endLine: number;
  code: string[];
  truncated: boolean;
};

export type ChangeMapSections = {
  removed: MapEntry[];
  reliedOn: ReliedOnEntry[];
  changed: MapEntry[];
  used: MapEntry[];
  // Entries left out because the map reached its size limit.
  omitted: number;
};

export type ChangeMap = { text: string; entries: number };

export function isTestPath(path: string): boolean {
  return /(^|\/)(spec|test|tests|__tests__)\//.test(path) || /[._](spec|test)\.[a-z]+$/.test(path);
}

function isIgnored(path: string): boolean {
  return IGNORED_DIRS.some((dir) => path.startsWith(`${dir}/`));
}

// Jbuilder views and rake tasks are Ruby too.
const RUBY_EXTENSIONS = [".rb", ".jbuilder", ".rake"];
const REFERENCE_FILES = [...RUBY_EXTENSIONS, ".erb", ".haml", ".slim"].map((extension) => `*${extension}`);

function isRubySource(path: string): boolean {
  return RUBY_EXTENSIONS.some((extension) => path.endsWith(extension)) && !isTestPath(path) && !isIgnored(path);
}

export function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let oldPath = "";
  let oldLine = 0;
  let newLine = 0;
  for (const text of diff.split("\n")) {
    if (text.startsWith("diff --git ")) {
      file = undefined;
    } else if (text.startsWith("--- ") && !file) {
      oldPath = text.startsWith("--- a/") ? text.slice("--- a/".length) : "";
    } else if (text.startsWith("+++ ") && !file) {
      // A deleted file has no new path, so it keeps its old one.
      file = { path: text === "+++ /dev/null" ? oldPath : text.slice("+++ b/".length), added: [], removed: [] };
      files.push(file);
    } else if (!file) {
      continue;
    } else if (text.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
      oldLine = Number(match?.[1] ?? 0);
      newLine = Number(match?.[2] ?? 0);
    } else if (text.startsWith("+")) {
      file.added.push({ number: newLine++, text: text.slice(1) });
    } else if (text.startsWith("-")) {
      file.removed.push({ number: oldLine++, text: text.slice(1) });
    } else if (text.startsWith(" ")) {
      oldLine++;
      newLine++;
    }
  }
  return files;
}

// The innermost definition around each line, so a class does not count as changed when only one of its methods did.
export function changedDefinitions(definitions: readonly RubyDefinition[], lines: readonly number[]): RubyDefinition[] {
  const changed = new Set<RubyDefinition>();
  for (const line of lines) {
    const around = definitions.filter((d) => d.startLine <= line && line <= d.endLine);
    const innermost = around.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
    if (innermost) changed.add(innermost);
  }
  return [...changed];
}

// Methods the changed lines call on self that the same file defines outside the change. Those are usually the helpers
// a changed method leans on, and the diff does not show them.
export function sameFileDefinitions(
  definitions: readonly RubyDefinition[],
  calls: readonly RubyCall[],
  changed: readonly RubyDefinition[],
): RubyDefinition[] {
  const names = new Set(calls.filter((call) => !call.receiver).map((call) => call.name));
  return definitions.filter((d) => d.kind === "method" && names.has(d.name) && !changed.includes(d));
}

export function removedDefinitions(base: readonly RubyDefinition[], head: readonly RubyDefinition[]): RubyDefinition[] {
  const kept = new Set(head.map((d) => d.qualifiedName));
  return base.filter((d) => !kept.has(d.qualifiedName));
}

// Namespaced constants and request keys on changed source lines. Some constants come from libraries.
export function usedNames(files: readonly DiffFile[]): { constants: string[]; params: string[] } {
  const constants = new Set<string>();
  const params = new Set<string>();
  for (const file of files) {
    if (isTestPath(file.path)) continue;
    for (const { text } of [...file.added, ...file.removed]) {
      for (const [constant] of text.matchAll(CONSTANT)) constants.add(constant);
      for (const match of text.matchAll(PARAMS_KEY)) if (match[1]) params.add(match[1]);
    }
  }
  return { constants: [...constants].sort(), params: [...params].sort() };
}

// The definitions a call on a receiver most likely reaches, judged by Rails naming. A plain variable such as
// conversation or @conversation names its model, so only conversation.rb counts. A constant receiver counts only in its
// own autoload file, so a library constant gets none. A chained receiver gives no clue and gets none. Calls on self go
// to sameFileDefinitions instead.
export function pickDefinitions(call: RubyCall, sites: readonly DefinitionSite[]): DefinitionSite[] {
  const inFile = (path: string) => sites.filter((site) => site.path === path || site.path.endsWith(`/${path}`));
  if (!call.receiver) return [];
  const variable = PLAIN_VARIABLE.exec(call.receiver)?.[1];
  if (variable) return inFile(`${variable}.rb`);
  if (/^[A-Z][\w:]*$/.test(call.receiver)) return inFile(constantPath(call.receiver));
  return [];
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

function* grepLines(output: string): Generator<{ path: string; line: number; content: string }> {
  for (const line of output.split("\n")) {
    const match = /^(.+?):(\d+):(.*)$/.exec(line);
    if (!match) continue;
    const [, path = "", number = "", content = ""] = match;
    if (isTestPath(path) || isIgnored(path)) continue;
    yield { path, line: Number(number), content };
  }
}

function escapeExtended(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\!]/g, "\\$&");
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
  for await (const path of new Bun.Glob("**/*.rb").scan({ cwd: dir })) if (isRubySource(path)) rubyFiles.push(path);
  const pattern = `^[[:space:]]*(class|module)[[:space:]]+(::)?(${constants.join("|")})([^A-Za-z0-9_:]|$)`;
  const declared = new Set<string>();
  for (const { content } of grepLines(await gitGrep(dir, ["-n", "-E", "-e", pattern, "--", "*.rb"]))) {
    const name = /^\s*(?:class|module)\s+(?:::)?([A-Z][\w:]*)/.exec(content)?.[1];
    if (name) declared.add(name);
  }
  return constants.filter((constant) => {
    const path = constantPath(constant);
    return declared.has(constant) || rubyFiles.some((file) => file === path || file.endsWith(`/${path}`));
  });
}

// Where the repository defines each method name, outside tests. One git grep for all names.
export async function findMethodDefinitions(dir: string, names: readonly string[]): Promise<Map<string, DefinitionSite[]>> {
  const sites = new Map<string, DefinitionSite[]>(names.map((name) => [name, []]));
  if (names.length === 0) return sites;
  const alternatives = names.map(escapeExtended).join("|");
  const pattern = `^[[:space:]]*def[[:space:]]+(self\\.)?(${alternatives})([^A-Za-z0-9_?!=]|$)`;
  for (const { path, line, content } of grepLines(await gitGrep(dir, ["-n", "-E", "-e", pattern, "--", "*.rb"]))) {
    const name = /^\s*def\s+(?:self\.)?([a-z_]\w*[?!]?)/.exec(content)?.[1];
    if (name) sites.get(name)?.push({ path, line });
  }
  return sites;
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
  // The names are Ruby names. Searching only Ruby and view files also skips minified assets, whose long lines are slow.
  const output = await gitGrep(dir, ["-n", "-w", "-F", ...names.flatMap((name) => ["-e", name]), "--", ...REFERENCE_FILES]);
  for (const { path, line, content } of grepLines(output)) {
    if (excluded.has(path)) continue;
    const tokens = lineTokens(content);
    const reference = { path, line, text: content.trim().slice(0, MAX_HIT_CHARS) };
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

function renderReliedOn(entry: ReliedOnEntry): string[] {
  return [
    `- \`${entry.call}\` at ${entry.path}:${entry.startLine}-${entry.endLine}`,
    "",
    ...entry.code.map((line) => `    ${line}`),
    ...(entry.truncated ? ["    ..."] : []),
    "",
  ];
}

const HEADER = [
  "## Change map",
  "",
  "A static index of code outside the diff. Prism parsed the changed Ruby files, and git grep matched names, so it cannot tell two methods with the same name apart and misses dynamic calls. A definition below is the most likely target of the call, not a certain one. It leaves out the changed files and tests. Search the code before you claim a name has no other uses.",
];

export function renderChangeMap(sections: ChangeMapSections): string {
  const section = (title: string, lines: string[]) => ["", `### ${title}`, "", ...(lines.length > 0 ? lines : ["None found."])];
  const omitted = sections.omitted;
  return [
    ...HEADER,
    ...section("Removed definitions that other code still references", sections.removed.flatMap(renderEntry)),
    ...section("Definitions the change relies on", sections.reliedOn.flatMap(renderReliedOn)),
    ...section("Callers of definitions the change touches", sections.changed.flatMap(renderEntry)),
    ...section("Other code that uses the same names", sections.used.flatMap(renderEntry)),
    ...(omitted > 0 ? ["", `${plural(omitted, "more name")} ${omitted === 1 ? "was" : "were"} left out to keep the map short.`] : []),
  ]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}

async function readSource(path: string): Promise<string | undefined> {
  return existsSync(path) ? await Bun.file(path).text() : undefined;
}

// The first lines of the definition at the site, ending at its end line when the file parses.
async function definitionCode(dir: string, site: DefinitionSite, outline: (source: string) => RubyOutline) {
  const source = (await readSource(join(dir, site.path))) ?? "";
  const found = outline(source).definitions.find((d) => d.kind === "method" && d.startLine === site.line);
  const endLine = found?.endLine ?? site.line;
  const lines = source.split("\n").slice(site.line - 1, Math.min(endLine, site.line - 1 + MAX_DEFINITION_LINES));
  const indent = Math.min(...lines.filter((line) => line.trim()).map((line) => /^\s*/.exec(line)?.[0].length ?? 0));
  return {
    endLine,
    code: lines.map((line) => line.slice(Number.isFinite(indent) ? indent : 0)),
    truncated: endLine - site.line + 1 > MAX_DEFINITION_LINES,
  };
}

export async function buildChangeMap(prepared: PreparedReview): Promise<ChangeMap> {
  const dir = prepared.snapshot.dir;
  const outline = await loadRubyOutline();
  const files = parseDiff(await Bun.file(join(dir, DIFF_PATH)).text());
  const changedPaths = new Set(
    prepared.changedFiles.flatMap((file) => (file.previousPath ? [file.path, file.previousPath] : [file.path])),
  );
  const basePath = new Map(prepared.changedFiles.map((file) => [file.path, file.previousPath ?? file.path]));

  const changed: RubyDefinition[] = [];
  const removed: RubyDefinition[] = [];
  const calls: RubyCall[] = [];
  const sameFile: { path: string; definition: RubyDefinition; call: string }[] = [];
  for (const file of files.filter((f) => isRubySource(f.path))) {
    const headSource = await readSource(join(dir, file.path));
    const baseSource = await readSource(join(prepared.baseSnapshot.dir, basePath.get(file.path) ?? file.path));
    const head = headSource === undefined ? undefined : outline(headSource);
    const base = baseSource === undefined ? undefined : outline(baseSource);
    const addedLines = file.added.map((line) => line.number);
    if (head) {
      const fileChanged = changedDefinitions(head.definitions, addedLines);
      const fileCalls = head.calls.filter((call) => addedLines.includes(call.line));
      changed.push(...fileChanged);
      calls.push(...fileCalls.filter((call) => call.receiver));
      for (const definition of sameFileDefinitions(head.definitions, fileCalls, fileChanged)) {
        sameFile.push({ path: file.path, definition, call: definition.name });
      }
    }
    if (base) removed.push(...removedDefinitions(base.definitions, head?.definitions ?? []));
  }
  // The diff already shows the methods it changes.
  const definedInChange = new Set(changed.filter((d) => d.kind === "method").map((d) => d.name));

  // A class or module is searched by its qualified name, a method by its own name.
  const searchName = (d: RubyDefinition) => (d.kind === "method" ? d.name : d.qualifiedName);
  const names = {
    removed: [...new Set(removed.map(searchName))],
    changed: [...new Set(changed.map(searchName))].filter((name) => !removed.some((d) => searchName(d) === name)),
    used: [] as string[],
  };
  const { constants, params } = usedNames(files);
  names.used = [...(await definedConstants(dir, constants)), ...params].filter(
    (name) => !names.removed.includes(name) && !names.changed.includes(name),
  );
  const references = await findReferences(dir, [...names.removed, ...names.changed, ...names.used], changedPaths);

  const calledNames = [...new Set(calls.map((call) => call.name))].filter((name) => !definedInChange.has(name));
  const definitionSites = await findMethodDefinitions(dir, calledNames);
  const reliedOn: ReliedOnEntry[] = [];
  const shown = new Set<string>();
  for (const { path, definition, call } of sameFile) {
    shown.add(`${path}:${definition.startLine}`);
    const site = { path, line: definition.startLine };
    reliedOn.push({ call, path, startLine: definition.startLine, ...(await definitionCode(dir, site, outline)) });
  }
  for (const call of calls) {
    if (definedInChange.has(call.name)) continue;
    for (const site of pickDefinitions(call, definitionSites.get(call.name) ?? [])) {
      const key = `${site.path}:${site.line}`;
      if (shown.has(key)) continue;
      shown.add(key);
      const written = call.receiver ? `${call.receiver}.${call.name}` : call.name;
      reliedOn.push({ call: written, path: site.path, startLine: site.line, ...(await definitionCode(dir, site, outline)) });
    }
  }

  const fileCount = (name: string) => new Set(references.get(name)?.map((reference) => reference.path)).size;
  const useful = (name: string) => fileCount(name) > 0 && fileCount(name) <= MAX_FILES_PER_NAME;
  // The most specific names first: they point at the fewest files.
  const bySpecificity = (a: string, b: string) => fileCount(a) - fileCount(b) || a.localeCompare(b);

  // Fills the sections in order of importance until the map reaches its size limit.
  const sections: ChangeMapSections = { removed: [], reliedOn: [], changed: [], used: [], omitted: 0 };
  let size = renderChangeMap(sections).length;
  const fits = (length: number) => {
    if (size + length > MAX_MAP_CHARS) {
      sections.omitted++;
      return false;
    }
    size += length;
    return true;
  };
  const addNames = (key: "removed" | "changed" | "used") => {
    for (const name of names[key].filter(useful).sort(bySpecificity)) {
      const entry = { name, references: references.get(name) ?? [] };
      if (fits(renderEntry(entry).join("\n").length + 1)) sections[key].push(entry);
    }
  };
  addNames("removed");
  for (const entry of reliedOn) if (fits(renderReliedOn(entry).join("\n").length + 1)) sections.reliedOn.push(entry);
  addNames("changed");
  addNames("used");

  const entries = sections.removed.length + sections.reliedOn.length + sections.changed.length + sections.used.length;
  return { text: renderChangeMap(sections), entries };
}
