// Browser stand-in for node:fs. The tool reads only its own JSON Schemas with it
// (src/core/schema.ts: readFileSync(new URL("{kind}.schema.json", ...), "utf8")), so those are
// bundled here and served by file name. Anything else is a bug in the browser build.
import account from "../../../schema/account.schema.json";
import agentRelease from "../../../schema/agent-release.schema.json";
import droplet from "../../../schema/droplet.schema.json";
import monitoring from "../../../schema/monitoring.schema.json";
import monitoringEvent from "../../../schema/monitoring-event.schema.json";
import profile from "../../../schema/profile.schema.json";
import worker from "../../../schema/worker.schema.json";

const SCHEMAS: Record<string, unknown> = {
  "account.schema.json": account,
  "agent-release.schema.json": agentRelease,
  "droplet.schema.json": droplet,
  "monitoring.schema.json": monitoring,
  "monitoring-event.schema.json": monitoringEvent,
  "profile.schema.json": profile,
  "worker.schema.json": worker,
};

export function readFileSync(url: URL | string, enc: "utf8"): string {
  const href = String(url);
  if (enc === "utf8") {
    for (const [name, schema] of Object.entries(SCHEMAS)) {
      if (href.endsWith(`/${name}`)) return JSON.stringify(schema);
    }
  }
  throw new Error("not available in the browser");
}
