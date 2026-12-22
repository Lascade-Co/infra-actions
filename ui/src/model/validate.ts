// Runs the tool's own loader and checks against one edited (or removed) file.
import { checkConfig } from "../../../src/checks/index.js";
import type { Diagnostic } from "../../../src/core/diagnostics.js";
import { loadInfraFiles, type InfraFiles } from "../../../src/core/loader.js";
import { monitoringViews, type MonitoringView } from "./monitoring";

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
  /**
   * The load errors that stopped checkConfig from running (any file's, the baseline's included);
   * [] when the checks ran.
   */
  blocking: Diagnostic[];
  /**
   * "checks-waiting": nothing in this file or elsewhere is new, but the files don't load, so the
   * checks didn't run and can't be said to pass.
   */
  status: "errors" | "checks-waiting" | "file-checks-pass";
  hints: string[];
  monitoring: MonitoringView[];
}

const keyOf = (d: Diagnostic): string => [d.level, d.code, d.file, d.path, d.message].join("\u0000");

/** text null = the file is removed. Never throws. */
export function checkEdit(files: InfraFiles, path: string, text: string | null, baseline?: EditCheck): EditCheck {
  const edited: InfraFiles = { ...files };
  if (text === null) delete edited[path];
  else edited[path] = text;

  let load: Diagnostic[];
  let checks: Diagnostic[] = [];
  let monitoring: MonitoringView[] = [];
  let ran = false;
  try {
    const loaded = loadInfraFiles(edited);
    load = loaded.diagnostics;
    if (loaded.config) {
      checks = checkConfig(loaded.config);
      if (text !== null && !path.startsWith("profiles/")) monitoring = monitoringViews(loaded.config, path);
      ran = true;
    }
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

  const blocking = ran ? [] : load.filter((d) => d.level === "error");
  const status =
    forFile.some((d) => d.level === "error") || elsewhere.length > 0 ? "errors" : ran ? "file-checks-pass" : "checks-waiting";
  return { load, checks, forFile, elsewhere, blocking, status, hints, monitoring };
}
