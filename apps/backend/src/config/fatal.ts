import { ConfigError } from "./load.js";

/**
 * Loads the config or exits: an invalid environment must stop the process before anything starts.
 * Only key names and rules are printed, never values.
 */
export function loadOrExit<T>(load: () => T, proc: string): T {
  try {
    return load();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(
        `${JSON.stringify({ level: "fatal", proc, msg: "Invalid configuration", issues: err.issues })}\n`,
      );
      process.exit(78); // EX_CONFIG
    }
    throw err;
  }
}
