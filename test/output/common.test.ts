// Synthetic report only.
import { describe, expect, it } from "vitest";
import { allDiagnostics } from "../../src/output/common.js";
import { checkReport } from "./fixtures.js";

describe("summaryDiagnostic: YAML errors", () => {
  it("keeps a legacy file's YAML parse errors; withholds monitoring files and conversion errors that can echo input", () => {
    const r = checkReport();
    r.diagnostics = [
      { level: "error", code: "yaml", file: "droplets/shop.example.com.yaml", line: 3, message: "bad indentation of a mapping entry" },
      { level: "error", code: "yaml", file: "account.yaml", message: "file is empty" },
      { level: "error", code: "yaml", file: "droplets/db.example.com.yaml", message: "file has 2 YAML documents; exactly one is allowed" },
      // A conversion error (no line) can echo an alias name pasted from a secret, in any file.
      { level: "error", code: "yaml", file: "account.yaml", message: "Unresolved alias (the anchor must be set before the alias): synthetic-echo" },
      { level: "error", code: "yaml", file: "monitoring/web.yaml", line: 2, message: "unresolved alias *synthetic-echo" },
      { level: "error", code: "yaml", file: "agent-releases/1.2.3.yaml", message: "unknown tag !synthetic-echo" },
    ];
    const out = allDiagnostics(r).filter((d) => d.code === "yaml");
    expect(out.map((d) => d.message)).toEqual([
      "bad indentation of a mapping entry",
      "file is empty",
      "file has 2 YAML documents; exactly one is allowed",
      "Invalid YAML: check syntax, tags and aliases",
      "Invalid YAML: check syntax, tags and aliases",
      "Invalid YAML: check syntax, tags and aliases",
    ]);
    expect(out[0]).toMatchObject({ file: "droplets/shop.example.com.yaml", line: 3 });
    expect(JSON.stringify(out)).not.toContain("synthetic-echo");
  });
});
