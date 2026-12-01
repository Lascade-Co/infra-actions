// Runs the tool's own loader and checks against one edited (or removed) file.
import { checkConfig } from "../../../src/checks/index.js";
import type { Diagnostic } from "../../../src/core/diagnostics.js";
import { loadInfraFiles, type InfraFiles } from "../../../src/core/loader.js";

export const NO_PROFILE_HINT = "Without a profile, this droplet must already exist in DigitalOcean.";

export interface EditCheck {
  /** Loader diagnostics (all files). */
  load: Diagnostic[];
  /** checkConfig diagnostics; [] when the loader reported errors. */
  checks: Diagnostic[];
  /** load + checks whose file is the edited path. */
  forFile: Diagnostic[];
  /** Errors in other files that the baseline does not have. */
  elsewhere: Diagnostic[];
  status: "errors" | "file-checks-pass";
  hints: string[];
}

const keyOf = (d: Diagnostic): string => [d.level, d.code, d.file, d.path, d.message].join("\u0000");

/** text null = the file is removed. Never throws. */
export function checkEdit(files: InfraFiles, path: string, text: string | null, baseline?: EditCheck): EditCheck {
  const edited: InfraFiles = { ...files };
  if (text === null) delete edited[path];
  else edited[path] = text;

  let load: Diagnostic[];
  let checks: Diagnostic[] = [];
  try {
    const loaded = loadInfraFiles(edited);
    load = loaded.diagnostics;
    if (loaded.config) checks = checkConfig(loaded.config);
  } catch (e) {
    load = [{ level: "error", code: "load-failed", message: e instanceof Error ? e.message : String(e), file: path }];
  }

  const all = [...load, ...checks];
  const forFile = all.filter((d) => d.file === path);
  const known = new Set((baseline ? [...baseline.load, ...baseline.checks] : []).map(keyOf));
  const elsewhere = all.filter((d) => d.level === "error" && d.file !== path && !known.has(keyOf(d)));

  const hints: string[] = [];
  const isNewDroplet = text !== null && /^droplets\/[^/]+\.yaml$/.test(path) && !(path in files);
  if (isNewDroplet && !/^profile\s*:/m.test(text)) hints.push(NO_PROFILE_HINT);

  const status = forFile.some((d) => d.level === "error") || elsewhere.length > 0 ? "errors" : "file-checks-pass";
  return { load, checks, forFile, elsewhere, status, hints };
}
