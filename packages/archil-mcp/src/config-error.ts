/** Errors and signals raised while reading startup configuration. Every ConfigError exits with status 2. */

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}
export class HelpRequested extends Error {
  override readonly name = "HelpRequested";
}
export class VersionRequested extends Error {
  override readonly name = "VersionRequested";
}
