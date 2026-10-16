// scripts/build.ts replaces these with fixed values when it compiles the binary.
// When Clueless runs from source they are unset.
const buildCommit = process.env.CLUELESS_BUILD_COMMIT;
const buildDirty = process.env.CLUELESS_BUILD_DIRTY;

export type BuildInfo = { commit: string; dirty: boolean };

// Set only in the compiled binary.
export const BUILD_INFO: BuildInfo | undefined = buildCommit
  ? { commit: buildCommit, dirty: buildDirty === "true" }
  : undefined;
