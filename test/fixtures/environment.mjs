/**
 * @param {Readonly<Record<string, string | undefined>>} overrides
 */
export function scopedEnvironment(overrides) {
  const previous = process.env;
  const env = { ...previous, ...overrides };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    }
  }
  process.env = env;
  return {
    env,
    [Symbol.dispose]() {
      process.env = previous;
    },
  };
}
