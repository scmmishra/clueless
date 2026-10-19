// Readable run names, such as brave-otter-k7m, for commands like `clueless label`. The run's UUID stays its key.
const ADJECTIVES = [
  "bold", "brave", "bright", "brisk", "calm", "clever", "crisp", "daring",
  "deft", "eager", "fair", "fresh", "frosty", "gentle", "glad", "grand",
  "happy", "hardy", "humble", "jolly", "keen", "kind", "lively", "lofty",
  "lucky", "mellow", "merry", "mighty", "misty", "neat", "nimble", "noble",
  "peppy", "plucky", "polite", "proud", "quick", "quiet", "rapid", "rosy",
  "rustic", "sharp", "shiny", "silent", "sleek", "smart", "snappy", "solid",
  "spry", "steady", "sturdy", "sunny", "swift", "tidy", "vivid", "warm",
  "wise", "witty", "zesty", "amber", "cosmic", "dapper", "jaunty", "spruce",
] as const;

const NOUNS = [
  "badger", "bear", "beaver", "bison", "camel", "crane", "eagle", "egret",
  "falcon", "ferret", "finch", "fox", "gecko", "gibbon", "goose", "hare",
  "hawk", "heron", "ibis", "kiwi", "koala", "lemur", "lion", "llama",
  "lynx", "magpie", "marten", "mole", "moose", "newt", "orca", "otter",
  "owl", "panda", "parrot", "pelican", "pony", "puffin", "quail", "rabbit",
  "raven", "robin", "salmon", "seal", "shark", "sloth", "snail", "sparrow",
  "stoat", "stork", "swan", "tapir", "tern", "tiger", "toad", "trout",
  "walrus", "wombat", "wren", "yak", "zebra", "dolphin", "jaguar", "lark",
] as const;

// No 0, 1, i, l, o, or u, so the suffix cannot be misread or typed wrong.
const SUFFIX_ALPHABET = "23456789abcdefghjkmnpqrstvwxyz";
const SUFFIX_LENGTH = 3;

export const RUN_NAME_PATTERN = /^[a-z]+-[a-z]+-[2-9a-hj-km-np-tv-z]{3}$/;

function pick<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)] as T;
}

export function generateRunName(random: () => number = Math.random): string {
  const suffix = Array.from({ length: SUFFIX_LENGTH }, () => pick([...SUFFIX_ALPHABET], random)).join("");
  return `${pick(ADJECTIVES, random)}-${pick(NOUNS, random)}-${suffix}`;
}
