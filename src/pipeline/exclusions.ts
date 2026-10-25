export type ExclusionReason = "dependency" | "generated" | "secret" | "binary";

const DEPENDENCY_DIRS = new Set([
  "node_modules",
  "vendor",
  "bower_components",
  ".yarn",
  "Pods",
  ".venv",
  "venv",
  "site-packages",
]);

const GENERATED_DIRS = new Set([
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  "target",
  "__generated__",
  "__snapshots__",
]);

const LOCKFILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "Gemfile.lock",
  "Cargo.lock",
  "poetry.lock",
  "composer.lock",
  "go.sum",
  "uv.lock",
]);

const GENERATED_FILE_PATTERNS = [
  /\.min\.(js|css)$/,
  /\.map$/,
  /\.snap$/,
  /\.generated\.\w+$/,
  /\.pb\.go$/,
  /_pb2\.py$/,
];

const SECRET_FILES = new Set([
  ".npmrc",
  ".pypirc",
  ".netrc",
  "credentials.json",
  "master.key",
  "id_rsa",
  "id_ecdsa",
  "id_ed25519",
]);

const SECRET_FILE_PATTERNS = [
  /^\.env(\..+)?$/,
  /\.(pem|key|p12|pfx|jks|keystore|tfstate|tfvars)$/,
  /^secrets?\.(ya?ml|json)$/,
];

// Example env files hold placeholders and document expected configuration.
const SAFE_ENV_FILES = /^\.env\.(example|sample|template)$/;

const BINARY_SNIFF_BYTES = 8000;

// Lockfiles are left out of the diff but stay in the snapshot, so reviewers can read dependency versions.
export function isLockfile(path: string): boolean {
  return LOCKFILES.has(path.split("/").at(-1) ?? path);
}

export function classifyPath(path: string): ExclusionReason | undefined {
  const segments = path.split("/");
  const name = segments.at(-1) ?? path;
  const dirs = segments.slice(0, -1);

  if (dirs.some((dir) => DEPENDENCY_DIRS.has(dir))) return "dependency";
  if (!SAFE_ENV_FILES.test(name)) {
    if (SECRET_FILES.has(name) || SECRET_FILE_PATTERNS.some((pattern) => pattern.test(name))) {
      return "secret";
    }
  }
  if (dirs.some((dir) => GENERATED_DIRS.has(dir))) return "generated";
  if (LOCKFILES.has(name) || GENERATED_FILE_PATTERNS.some((pattern) => pattern.test(name))) {
    return "generated";
  }
  return undefined;
}

export async function isBinaryFile(absolutePath: string): Promise<boolean> {
  const head = await Bun.file(absolutePath).slice(0, BINARY_SNIFF_BYTES).bytes();
  return head.includes(0);
}
