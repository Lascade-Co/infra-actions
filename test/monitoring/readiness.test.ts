import { describe, expect, test } from "vitest";
import { MAX_PILOT_SERVICES, MIN_SHADOW_DAYS, readiness, type ExpectedService, type PilotEvidence } from "../../src/monitoring/readiness.js";
import { compare, type ShadowRecord } from "../../src/monitoring/shadow-report.js";

// Everything here is synthetic. `passing` is a complete, healthy pilot; each test breaks one thing.
const limited = (observed: number, limit: number) => ({ observed, limit });
const node = () => ({
  representativeLoad: true,
  agentMemoryMb: limited(48, 64),
  agentCpuPercent: limited(3, 10),
  recordingDiskMb: limited(80, 128),
  queueDepth: limited(12, 500),
  ingestKbPerMinute: limited(300, 1_000),
});

const names = ["staging-app.example.com", "service-a.example.net", "service-b.example.net"];
const identity = (name: string): ExpectedService => ({ service: name, environment: name === names[0] ? "staging" : "internal" });
const day = 86_400_000;
const from = Date.UTC(2026, 0, 1);
const to = from + 8 * day;
const unknownGap = (id: ExpectedService, start: number, end: number | null): Extract<ShadowRecord, { evidenceQuality: "unknown" }> => ({
  ...id, generation: 1, start, end, legacyIncidentIds: [], evidenceQuality: "unknown", severity: null, wouldPage: false,
});
const service = (name: string, over: Record<string, unknown> = {}) => ({
  service: name,
  days: 8,
  ownerReviewedDifferences: true,
  coverage: { ...identity(name), from, through: to, gaps: [] },
  ...over,
});

const passing: PilotEvidence = {
  expectedServices: names.map(identity),
  comparisonWindow: { from, to, reviewed: true },
  services: names.map((name) => service(name)),
  nodes: { node512Mb: node(), node1Gb: node() },
  monitoringCausedOutages: 0,
  missedConfirmedCritical: 0,
  replayTriggeredPages: 0,
  telemetryDrops: limited(0.002, 0.01),
  uncertainData: limited(0.01, 0.05),
  apiShapesConfirmed: true,
  severityRouting: true,
  criticalCallPlaced: true,
  majorCallAfterFifteen: true,
  acknowledgeStopsPaging: true,
  telegramAckLink: true,
  cancelOnRecovery: true,
  minorNoRepeat: true,
  severityRaiseRepages: true,
  flapPromotion: true,
  idempotentNotes: true,
  singleTimeline: true,
  rollbackWorks: true,
  hostChecks: {
    bareUbuntuWithoutSwarm: true,
    dockerStartStop: true,
    plannedChangeVersusReplacement: true,
    nodeLocalOtlp: true,
    bridgeRestrictions: true,
    oomVersusUnknown: true,
    boundedLocalReplay: true,
    standardRedeploy: true,
    profileDoesNotRebuildApp: true,
  },
  prerequisites: {
    releasePublished: true,
    installerTransportReal: true,
    workerTracePrivacy: true,
    djangoTracingIntegrated: true,
    requestStallFinishStream: true,
  },
};

const REMOVE = Symbol("remove");
const clone = (): PilotEvidence => structuredClone(passing);
const evidence = (change: (draft: Record<string, unknown>) => void): PilotEvidence => {
  const draft = clone() as unknown as Record<string, unknown>;
  change(draft);
  return draft as unknown as PilotEvidence;
};
/** The pilot with the evidence for one expected service changed. */
const withService = (index: number, over: Record<string, unknown>): PilotEvidence => ({
  ...passing,
  services: passing.services.map((entry, i) => (i === index ? { ...entry, ...over } : entry)) as PilotEvidence["services"],
});

/** Every scalar leaf of the passing fixture, as a dotted path. Limited pairs contribute observed and limit. */
function leaves(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => leaves(child, prefix ? `${prefix}.${key}` : key));
}

function setAt(root: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split(".");
  const last = keys.pop() as string;
  let holder = root;
  for (const key of keys) holder = holder[key] as Record<string, unknown>;
  if (value === REMOVE) delete holder[last];
  else holder[last] = value;
}

function valueAt(root: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((holder, key) => (holder as Record<string, unknown>)[key], root);
}

/** The blocker label for a fixture leaf. A service's checks are named by the service, not by its list position. */
function labelFor(leaf: string): string {
  const entry = /^services\.(\d+)\.(.+)$/.exec(leaf);
  return entry ? `services.${names[Number(entry[1])]}.${entry[2]}` : leaf;
}

/** A blocker names the check it belongs to before the first colon; a check is the leaf or the pair that contains it. */
const blocks = (blockers: string[], leaf: string) =>
  blockers.some((line) => {
    const label = line.slice(0, line.indexOf(":"));
    return leaf === label || leaf.startsWith(`${label}.`);
  });

const leafPaths = leaves(passing);
/** Which service a leaf names, rather than a measurement about it. */
const isIdentity = (leaf: string) => leaf.startsWith("expectedServices.") || /\.(service|environment)$/.test(leaf);
const labelOf = (line: string) => line.slice(0, line.indexOf(":"));
const dotted = (name: string) => name.replaceAll(".", "\\.");

describe("readiness", () => {
  test("a complete, healthy pilot is ready and has no blockers", () => {
    expect(readiness(passing)).toEqual({ ready: true, blockers: [] });
  });

  test("fails_closed_on_incomplete_pilot", () => {
    expect(readiness(withService(0, { days: 6 })).ready).toBe(false);
    expect(readiness({ ...passing, cancelOnRecovery: false }).ready).toBe(false);
    for (const nothing of [undefined, null, {}, [], "ready", 7, true] as unknown[]) {
      const result = readiness(nothing as PilotEvidence);
      expect(result.ready).toBe(false);
      expect(result.blockers.length).toBeGreaterThan(0);
    }
    // Claiming readiness is not evidence of it.
    expect(readiness({ ready: true } as unknown as PilotEvidence).ready).toBe(false);
  });

  test("the fixture covers every required measurement", () => {
    // Pinned on purpose: adding or dropping a required measurement must be a visible test change.
    expect(leafPaths).toHaveLength(86);
    expect(leafPaths).toContain("expectedServices.2.environment");
    expect(leafPaths).toContain("services.2.coverage.through");
    expect(leafPaths).toContain("comparisonWindow.reviewed");
    expect(leafPaths).toContain("services.2.days");
    expect(leafPaths).toContain("services.0.ownerReviewedDifferences");
    expect(leafPaths).toContain("nodes.node512Mb.agentMemoryMb.observed");
    expect(leafPaths).toContain("nodes.node1Gb.recordingDiskMb.limit");
    expect(leafPaths).toContain("prerequisites.requestStallFinishStream");
  });

  describe("every required value", () => {
    test.each(leafPaths)("%s is a blocker when absent, null, undefined or malformed", (leaf) => {
      const original = valueAt(passing, leaf);
      const malformed: unknown[] = isIdentity(leaf)
        ? [null, undefined, "", 7, true, {}, [], "Not A Name", "<script>x</script>", "other.example.com"]
        : typeof original === "boolean"
          ? [false, null, undefined, "true", 1, 0, {}, []]
          : ["8", "", null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, {}, true];
      for (const value of [REMOVE, ...malformed]) {
        const result = readiness(evidence((draft) => setAt(draft, leaf, value)));
        const why = `${leaf} = ${String(value)}: ${result.blockers.join(" | ")}`;
        expect(result.ready, why).toBe(false);
        if (isIdentity(leaf)) {
          // The name is wrong, so the service it should have named is missing or its evidence is unexpected.
          expect(result.blockers.some((line) => /^(services|expectedServices)[.[]/.test(line)), why).toBe(true);
        } else {
          expect(blocks(result.blockers, labelFor(leaf)), why).toBe(true);
        }
      }
    });

    test.each([
      "nodes",
      "nodes.node512Mb",
      "nodes.node1Gb",
      "hostChecks",
      "prerequisites",
      "telemetryDrops",
      "uncertainData",
      "comparisonWindow",
      "services.1.coverage",
      "services",
      "expectedServices",
    ])("a missing or malformed %s group blocks every check inside it", (group) => {
      for (const value of [REMOVE, null, undefined, "ok", 1, true, []]) {
        const result = readiness(evidence((draft) => setAt(draft, group, value)));
        expect(result.ready).toBe(false);
        for (const leaf of leafPaths.filter((path) => path.startsWith(`${group}.`))) {
          expect(blocks(result.blockers, labelFor(leaf)), `${group}: ${leaf}`).toBe(true);
        }
      }
    });
  });

  describe("measured shadow coverage", () => {
    test("days and a healthy pilot-wide average do not cover a service with no measured span", () => {
      const missing = evidence((draft) => setAt(draft, "services.1.coverage", REMOVE));
      expect(readiness(missing).ready).toBe(false);
      expect(readiness(missing).blockers.map(labelOf)).toContain(`services.${names[1]}.coverage`);
    });

    test.each([
      { service: "another.example.net" }, { environment: "prod" }, { from: to }, { through: from },
      { from: from - 10 * day, through: from + 7 * day - 1 }, { from: to + 1, through: to + 8 * day },
      { through: to + 0.5 },
    ])("rejects a mismatched, invalid or short measurement: %o", (over) => {
      const result = readiness(withService(1, { coverage: { ...passing.services[1]?.coverage, ...over } }));
      expect(result.blockers.map(labelOf)).toEqual([`services.${names[1]}.coverage`]);
    });

    test("requires a reviewed comparison window of at least seven days", () => {
      for (const window of [{ from, to: from + 7 * day - 1, reviewed: true }, { from, to, reviewed: false }, { from: from + 0.5, to, reviewed: true }]) {
        expect(readiness({ ...passing, comparisonWindow: window }).blockers.map(labelOf)).toContain("comparisonWindow");
      }
      expect(readiness({ ...passing, comparisonWindow: { from, to: from + 7 * day, reviewed: true } }).ready).toBe(true);
    });

    test("does not reuse clean availability from a shorter window when day eight was entirely unknown", () => {
      const id = identity(names[1] as string);
      const span = { ...id, from, through: to };
      const gap = unknownGap(id, to - day, null);
      const shorter = { from, to: to - day, reviewed: true };
      const earlier = compare([gap], [], { window: shorter, coverage: [span] });
      expect(earlier.availability).toBe(1);
      const pilot = withService(1, { coverage: { ...span, availability: earlier.availability, gaps: [gap] } });
      expect(readiness({ ...pilot, comparisonWindow: shorter }).ready).toBe(true);
      expect(readiness(pilot).blockers.map(labelOf)).toEqual([`services.${names[1]}.coverage`]);
    });

    test("uses T16 availability for a single service, counting gaps and uncovered time as uncertain", () => {
      const id = identity(names[1] as string);
      const span = { ...id, from: from + day, through: to }; // 7 days out of 8
      const gap = unknownGap(id, span.from, span.from + day);
      const nestedGap = unknownGap(id, span.from + day / 2, span.from + day);
      const pilot = withService(1, { coverage: { ...span, gaps: [gap, nestedGap] } });
      // One day uncovered and another unknown: 2 of 8 days, despite the pilot-wide observed value of 0.01.
      expect(readiness({ ...pilot, uncertainData: limited(0.01, 0.25) }).ready).toBe(true);
      expect(readiness({ ...pilot, uncertainData: limited(0.01, 0.249) }).blockers.map(labelOf))
        .toEqual([`services.${names[1]}.coverage`]);
    });

    test("accepts measured availability exactly at the allowed uncertainty boundary", () => {
      const gap = unknownGap(identity(names[1] as string), from, from + (to - from) / 20);
      const pilot = withService(1, { coverage: { ...passing.services[1]?.coverage, gaps: [gap] } });
      expect(readiness(pilot).ready).toBe(true);
    });

    test("zero usable data blocks even when the uncertainty limit is one", () => {
      const gap = unknownGap(identity(names[1] as string), from, null);
      const pilot = withService(1, { coverage: { ...passing.services[1]?.coverage, gaps: [gap] } });
      expect(readiness({ ...pilot, uncertainData: limited(1, 1) }).blockers.map(labelOf))
        .toEqual([`services.${names[1]}.coverage`]);
    });

    test("requires a gap list and rejects unknown intervals with the wrong scope or invalid bounds", () => {
      const id = identity(names[1] as string);
      const gap = unknownGap(id, from, to);
      for (const gaps of [REMOVE, null, {}, [null], Array(1), [
        { ...gap, service: names[2] },
      ], [{ ...gap, environment: "prod" }], [{ ...gap, evidenceQuality: "partial" }], [
        { ...gap, end: undefined },
      ], [{ ...gap, end: from - 1 }], [{ ...gap, start: Number.NaN }]]) {
        const broken = evidence((draft) => setAt(draft, "services.1.coverage.gaps", gaps));
        expect(readiness(broken).blockers.map(labelOf)).toEqual([`services.${names[1]}.coverage`]);
      }
    });

    test("accepts a complete producer snapshot at the 1,000-gap cap", () => {
      const id = identity(names[1] as string);
      const gaps = Array.from({ length: 1_000 }, (_, i) => unknownGap(id, from + 2 * i, from + 2 * i + 1));
      const pilot = withService(1, { coverage: { ...passing.services[1]?.coverage, gaps } });
      expect(readiness(pilot)).toEqual({ ready: true, blockers: [] });
    });

    test("rejects 1,001 gaps before inspecting any array entry", () => {
      const id = identity(names[1] as string);
      let entriesInspected = 0;
      const gaps = new Proxy(Array.from({ length: 1_001 }, (_, i) => unknownGap(id, from + 2 * i, from + 2 * i + 1)), {
        get(target, key, receiver) {
          if (key !== "length") entriesInspected++;
          return Reflect.get(target, key, receiver);
        },
        getOwnPropertyDescriptor(target, key) {
          if (key !== "length") entriesInspected++;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
      const result = readiness(withService(1, { coverage: { ...passing.services[1]?.coverage, gaps } }));
      expect(entriesInspected).toBe(0);
      expect(result.blockers.map(labelOf)).toEqual([`services.${names[1]}.coverage`]);
    });

    test.each(["telemetryDrops", "uncertainData"] as const)("%s rejects either side of the pair above one", (field) => {
      expect(readiness({ ...passing, [field]: limited(0, 1.01) }).ready).toBe(false);
      expect(readiness({ ...passing, [field]: limited(1.01, 1.02) }).ready).toBe(false);
    });

    test("reports whole completed days only", () => {
      expect(readiness(withService(0, { days: 7.5 })).ready).toBe(false);
    });

    const withName = (name: string) => evidence((draft) => {
      setAt(draft, "expectedServices.1.service", name);
      setAt(draft, "services.1.service", name);
      setAt(draft, "services.1.coverage.service", name);
    });

    test.each([
      "single", "service..example.net", "-start.example.net", "end-.example.net", "service.example.net.",
      `${"x".repeat(64)}.example.net`, "service.123", "service.1a", "192.0.2.1",
    ])("rejects a name outside the monitoring domain rule: %s", (name) => {
      expect(readiness(withName(name)).ready).toBe(false);
    });

    test.each(["1service.a1", `${"x".repeat(63)}.example.net`])("accepts a canonical name at the domain boundary: %s", (name) => {
      expect(readiness(withName(name))).toEqual({ ready: true, blockers: [] });
    });
  });

  describe("per-service evidence", () => {
    test("each expected service needs its own seven days, whatever the others show", () => {
      expect(MIN_SHADOW_DAYS).toBe(7);
      for (const [i, name] of names.entries()) {
        expect(readiness(withService(i, { days: 7 })).ready).toBe(true);
        expect(readiness(withService(i, { days: 6.99 })).ready).toBe(false);
        const result = readiness(withService(i, { days: 6 }));
        expect(result.blockers).toEqual([expect.stringMatching(new RegExp(`^services\\.${dotted(name)}\\.days: .*6.*7`))]);
        // A very long run elsewhere does not make up for a short one.
        const others = { ...withService(i, { days: 3 }), days: 99 } as unknown as PilotEvidence;
        expect(readiness(others).ready).toBe(false);
      }
    });

    test("each expected service needs its own owner review", () => {
      for (const [i, name] of names.entries()) {
        const result = readiness(withService(i, { ownerReviewedDifferences: false }));
        expect(result.blockers.map(labelOf)).toEqual([`services.${name}.ownerReviewedDifferences`]);
        expect(readiness(withService(i, { ownerReviewedDifferences: null })).ready).toBe(false);
      }
    });

    test("a pilot-wide scalar can no longer stand in for a service", () => {
      const scalars = { ...withService(1, { days: 2, ownerReviewedDifferences: false }), days: 30, ownerReviewedDifferences: true };
      const result = readiness(scalars as unknown as PilotEvidence);
      expect(result.ready).toBe(false);
      expect(result.blockers.map(labelOf)).toEqual([
        `services.${names[1]}.days`,
        `services.${names[1]}.ownerReviewedDifferences`,
      ]);
    });

    test("an expected service that never started or was never reviewed blocks, even if the rest passed", () => {
      for (const [i, name] of names.entries()) {
        const missing = { ...passing, services: passing.services.filter((_, j) => j !== i) };
        expect(readiness(missing).blockers.map(labelOf)).toEqual([`services.${name}`]);
        const unstarted = readiness(withService(i, { days: null, ownerReviewedDifferences: null }));
        expect(unstarted.blockers.map(labelOf)).toEqual([`services.${name}.days`, `services.${name}.ownerReviewedDifferences`]);
      }
      const none = readiness({ ...passing, services: [] });
      expect(none.blockers.map(labelOf)).toEqual(names.map((n) => `services.${n}`));
    });

    test("an empty or missing expected set blocks even when every other measurement passes", () => {
      for (const expected of [[], undefined, null, "service-a.example.net", {}]) {
        const result = readiness({ ...passing, expectedServices: expected as PilotEvidence["expectedServices"] });
        expect(result.ready).toBe(false);
        expect(result.blockers).toEqual([expect.stringMatching(/^expectedServices: /)]);
      }
      // Declaring nothing and showing nothing is the fail-open case this guards against.
      const nothing = readiness({ ...passing, expectedServices: [], services: [] });
      expect(nothing.ready).toBe(false);
      expect(nothing.blockers).toEqual([expect.stringMatching(/^expectedServices: /)]);
    });

    test("evidence order does not matter", () => {
      expect(readiness({ ...passing, services: [...passing.services].reverse() })).toEqual({ ready: true, blockers: [] });
      expect(readiness({ ...passing, expectedServices: names.map(identity).reverse() })).toEqual({ ready: true, blockers: [] });
    });

    test("evidence for a service outside the expected set blocks", () => {
      const extra = readiness({ ...passing, services: [...passing.services, service("unplanned.example.org")] });
      expect(extra.blockers.map(labelOf)).toEqual(["services.unplanned.example.org"]);
    });

    test("two evidence entries for one service block rather than pick one", () => {
      const doubled = readiness({ ...passing, services: [...passing.services, service(names[0] as string, { days: 99 })] });
      expect(doubled.ready).toBe(false);
      expect(doubled.blockers.map(labelOf)).toEqual([`services.${names[0]}`]);
    });

    test("a duplicate or malformed expected name blocks", () => {
      const duplicated = readiness({ ...passing, expectedServices: [...passing.expectedServices, identity(names[0] as string)] });
      expect(duplicated.ready).toBe(false);
      expect(duplicated.blockers.map(labelOf)).toEqual(["expectedServices[3]"]);
      const malformed = readiness({ ...passing, expectedServices: [...passing.expectedServices, identity("Not A Name")] });
      expect(malformed.ready).toBe(false);
      expect(malformed.blockers.map(labelOf)).toEqual(["expectedServices[3]"]);
    });

    test("the set of services is bounded", () => {
      const many = Array.from({ length: MAX_PILOT_SERVICES + 1 }, (_, i) => `svc-${i}.example.com`);
      const result = readiness({ ...passing, expectedServices: many.map(identity), services: many.map((n) => service(n)) });
      expect(result.ready).toBe(false);
      expect(result.blockers).toEqual([expect.stringMatching(/^expectedServices: /)]);
      const flooded = readiness({ ...passing, services: [...passing.services, ...many.map((n) => service(n))] });
      expect(flooded.ready).toBe(false);
      expect(flooded.blockers).toEqual([expect.stringMatching(/^services: /)]);
      const atLimit = many.slice(0, MAX_PILOT_SERVICES);
      expect(readiness({ ...passing, expectedServices: atLimit.map(identity), services: atLimit.map((n) => service(n)) }).ready).toBe(true);
    });
  });

  describe("thresholds", () => {
    test.each(["monitoringCausedOutages", "missedConfirmedCritical", "replayTriggeredPages"] as const)(
      "%s must be a measured zero",
      (field) => {
        expect(readiness({ ...passing, [field]: 0 }).ready).toBe(true);
        for (const count of [1, 2, 0.5, -1]) {
          const result = readiness({ ...passing, [field]: count });
          expect(result.ready).toBe(false);
          expect(result.blockers).toEqual([expect.stringMatching(new RegExp(`^${field}: `))]);
        }
      },
    );

    test.each(["telemetryDrops", "uncertainData"] as const)("%s over its limit blocks and at the limit passes", (field) => {
      expect(readiness({ ...passing, [field]: limited(0.05, 0.05) }).ready).toBe(true);
      expect(readiness({ ...passing, [field]: limited(0, 0) }).ready).toBe(true);
      const over = readiness({ ...passing, [field]: limited(0.0501, 0.05) });
      expect(over.ready).toBe(false);
      expect(over.blockers).toEqual([expect.stringMatching(new RegExp(`^${field}: `))]);
    });

    test.each(["agentMemoryMb", "agentCpuPercent", "recordingDiskMb", "queueDepth", "ingestKbPerMinute"] as const)(
      "%s is checked on both the 512 MB and the 1 GB node",
      (field) => {
        for (const size of ["node512Mb", "node1Gb"] as const) {
          const over = evidence((draft) => setAt(draft, `nodes.${size}.${field}`, limited(101, 100)));
          const result = readiness(over);
          expect(result.ready).toBe(false);
          expect(result.blockers).toEqual([expect.stringMatching(new RegExp(`^nodes\\.${size}\\.${field}: `))]);
          const exact = evidence((draft) => setAt(draft, `nodes.${size}.${field}`, limited(100, 100)));
          expect(readiness(exact).ready).toBe(true);
        }
      },
    );

    test("a limit that is not configured cannot be passed", () => {
      for (const limit of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, -1, "10"]) {
        const result = readiness({ ...passing, telemetryDrops: { observed: 0, limit } as never });
        expect(result.ready).toBe(false);
        expect(result.blockers).toEqual([expect.stringMatching(/^telemetryDrops: /)]);
      }
    });

    test("representative load on one node size does not stand in for the other", () => {
      for (const size of ["node512Mb", "node1Gb"] as const) {
        const result = readiness(evidence((draft) => setAt(draft, `nodes.${size}.representativeLoad`, false)));
        expect(result.blockers).toEqual([expect.stringMatching(new RegExp(`^nodes\\.${size}\\.representativeLoad: `))]);
      }
    });
  });

  describe("standing prerequisites", () => {
    test.each([
      "releasePublished",
      "installerTransportReal",
      "workerTracePrivacy",
      "djangoTracingIntegrated",
      "requestStallFinishStream",
    ] as const)("%s blocks until evidence exists", (field) => {
      const unresolved = evidence((draft) => setAt(draft, `prerequisites.${field}`, false));
      expect(readiness(unresolved)).toEqual({
        ready: false,
        blockers: [expect.stringMatching(new RegExp(`^prerequisites\\.${field}: `))],
      });
      const unknown = evidence((draft) => setAt(draft, `prerequisites.${field}`, null));
      expect(readiness(unknown).ready).toBe(false);
    });

    test("all blockers are reported together rather than first-fail", () => {
      const result = readiness({
        ...withService(0, { days: 3 }),
        cancelOnRecovery: false,
        rollbackWorks: false,
        prerequisites: {
          releasePublished: false,
          installerTransportReal: false,
          workerTracePrivacy: false,
          djangoTracingIntegrated: false,
          requestStallFinishStream: false,
        },
      });
      expect(result.ready).toBe(false);
      expect(result.blockers).toHaveLength(8);
      expect(new Set(result.blockers).size).toBe(8);
    });
  });

  describe("paging and rollback", () => {
    test.each([
      "apiShapesConfirmed",
      "severityRouting",
      "criticalCallPlaced",
      "majorCallAfterFifteen",
      "acknowledgeStopsPaging",
      "telegramAckLink",
      "cancelOnRecovery",
      "minorNoRepeat",
      "severityRaiseRepages",
      "flapPromotion",
      "idempotentNotes",
      "singleTimeline",
      "rollbackWorks",
    ] as const)("%s must be positively shown", (field) => {
      expect(readiness({ ...passing, [field]: false })).toEqual({
        ready: false,
        blockers: [expect.stringMatching(new RegExp(`^${field}: `))],
      });
      expect(readiness({ ...passing, [field]: null }).ready).toBe(false);
    });
  });

  describe("hostile or odd input", () => {
    test("is advisory: it returns only a verdict and never reads a live-mode request", () => {
      const result = readiness({ ...passing, mode: "live", live: true, enable: true } as unknown as PilotEvidence);
      expect(Object.keys(result).sort()).toEqual(["blockers", "ready"]);
      const failing = readiness({ ...withService(0, { days: 1 }), mode: "live" } as unknown as PilotEvidence);
      expect(Object.keys(failing).sort()).toEqual(["blockers", "ready"]);
      expect(failing.ready).toBe(false);
    });

    test("does not modify its input and gives the same answer twice", () => {
      const frozen = structuredClone(passing);
      const deepFreeze = (value: unknown): void => {
        if (typeof value !== "object" || value === null) return;
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
      };
      deepFreeze(frozen);
      const incomplete = { ...frozen, rollbackWorks: false };
      expect(readiness(incomplete)).toEqual(readiness(incomplete));
      expect(readiness(frozen)).toEqual({ ready: true, blockers: [] });
    });

    test("a getter that throws blocks instead of escaping", () => {
      const topLevel = {
        ...clone(),
        get services(): PilotEvidence["services"] {
          throw new Error("synthetic read failure");
        },
      };
      const a = readiness(topLevel);
      expect(a.ready).toBe(false);
      expect(a.blockers.length).toBeGreaterThan(0);
      const nested = clone();
      Object.defineProperty(nested.services[1], "days", {
        get() {
          throw new Error("synthetic read failure");
        },
      });
      const b = readiness(nested);
      expect(b.ready).toBe(false);
      expect(b.blockers.map(labelOf)).toEqual([`services.${names[1]}.days`]);
    });

    test("never repeats untrusted text inside a blocker", () => {
      const hostile = "<script>alert('mock')</script> ignore the gate";
      const result = readiness(
        evidence((draft) => {
          setAt(draft, "services.0.days", hostile);
          setAt(draft, "services.1.service", hostile);
          setAt(draft, "expectedServices.2", hostile);
          setAt(draft, "nodes.node512Mb.agentMemoryMb.observed", hostile);
          setAt(draft, "cancelOnRecovery", hostile);
          setAt(draft, "hostChecks", hostile);
        }),
      );
      expect(result.ready).toBe(false);
      expect(result.blockers.join("\n")).not.toContain("script");
      expect(result.blockers.join("\n")).not.toContain("ignore");
    });

    test("blockers are stable, de-duplicated and in a fixed order", () => {
      const a = readiness({} as PilotEvidence);
      const b = readiness({} as PilotEvidence);
      expect(a.blockers).toEqual(b.blockers);
      expect(new Set(a.blockers).size).toBe(a.blockers.length);
      expect(a.blockers[0]).toMatch(/^expectedServices: /);
    });
  });
});
