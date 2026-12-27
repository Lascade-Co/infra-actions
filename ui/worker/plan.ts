// Reads the plan the tool packs into its own comment (../../src/output/plan-data.ts writes it).
import { PLAN_DATA, PLAN_VERSION, type PlanView } from "../../src/output/plan-view.js";
import { fromBase64 } from "./encoding";

/** The plan as text is far smaller. A few KB of gzip can unpack to gigabytes, so reading stops here. */
const MAX_BYTES = 4 * 1024 * 1024;

async function unpack(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const decoder = new TextDecoder();
  let text = "", size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error("too large");
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** null when the comment holds no plan this page can draw: people then read the comment itself. */
export async function readPlan(comment: string): Promise<PlanView | null> {
  const packed = PLAN_DATA.exec(comment)?.[1];
  if (!packed) return null;
  try {
    const p = JSON.parse(await unpack(fromBase64(packed))) as PlanView;
    const lists = [p.errors, p.cards, p.warnings, p.held, p.notes, p.counts, p.unmanaged, p.alsoKnow];
    return p.v === PLAN_VERSION && lists.every(Array.isArray) ? p : null;
  } catch {
    return null;
  }
}
