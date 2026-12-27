// The one drawing on each card: who or what is on the left, what they reach is on the right, and what is new or cut off
// is marked. Settings are rows, the old value struck through. Words come with every colour.
import { Fragment } from "preact";
import type { NodeIcon, NodeState, Picture, PictureNode } from "../../../src/output/plan-view.js";
import { Icon } from "../live/ui";

const PATH: Record<NodeIcon, string> = {
  person: "M8 2.2a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2ZM2.8 14c.3-3 2.3-4.5 5.2-4.5s4.9 1.5 5.2 4.5",
  globe: "M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2ZM2 8h12M8 2c2 1.8 2.6 3.9 2.6 6S10 12.2 8 14M8 2C6 3.8 5.4 5.9 5.4 8S6 12.2 8 14",
  server: "M2.5 3h11v4.2h-11ZM2.5 8.8h11V13h-11ZM5 5.1v.1M5 10.9v.1",
  page: "M2 3h12v10H2ZM2 6h12M4 4.5v.1",
  lock: "M3.5 7.2h9V13.5h-9ZM5.5 7.2V5a2.5 2.5 0 0 1 5 0v2.2",
  open: "M3.5 7.2h9V13.5h-9ZM5.5 7.2V4.6a2.5 2.5 0 0 1 4.8-.9",
  key: "M5.2 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM8.2 8H14v2.5M11.5 8v2",
};
const COLOR: Record<NodeState, string> = { new: "var(--ok)", gone: "var(--bad)", risk: "var(--caution)" };
const WORD: Record<NodeState, string> = { new: "new", gone: "cut off", risk: "let in" };

const WIDTH = 340, LEFT = 142, RIGHT = 232, ROW = 42, BOX = 84;

/** A long name gets smaller letters, then an ellipsis; its full form is always in the card's words or exact changes. */
export function fit(name: string, letters: number): { text: string; size: number } {
  if (name.length <= letters) return { text: name, size: 14 };
  const small = Math.floor(letters * 1.2);
  return { text: name.length <= small ? name : `${name.slice(0, small - 1)}…`, size: 12 };
}

const Glyph = ({ icon, x, y, size, color }: { icon: NodeIcon; x: number; y: number; size: number; color: string }) => (
  <path d={PATH[icon] ?? PATH.page} transform={`translate(${x} ${y}) scale(${size / 16})`} fill="none" stroke={color} stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
);

function Fan({ left, right, label }: { left: PictureNode[]; right: PictureNode & { sub: string }; label: string }) {
  const height = Math.max(left.length * ROW, BOX + 8) + 4, top = (height - left.length * ROW) / 2, middle = height / 2;
  const edge = (s: NodeState | undefined) => (s ? COLOR[s] : "var(--line-strong)");
  const ink = (s: NodeState | undefined) => (s === "gone" ? COLOR.gone : "var(--fg)");
  const heavy = (s: NodeState | undefined) => (s === "new" || s === "risk" ? 2.5 : 1.5);
  const name = fit(right.name, 12), sub = fit(right.sub, 13), cx = (RIGHT + WIDTH) / 2;
  const at = left.map((node, i) => {
    const y = top + i * ROW + ROW / 2, end = middle + (i - (left.length - 1) / 2) * Math.min(9, 60 / left.length);
    return { node, y, end };
  });
  return (
    <svg viewBox={`0 0 ${WIDTH} ${height}`} role="img" aria-label={label}>
      {at.map(({ node: { state }, y, end }, i) => (
        <path key={i} d={`M${LEFT} ${y}C${LEFT + 40} ${y} ${RIGHT - 40} ${end} ${RIGHT} ${end}`} fill="none" stroke={state ? COLOR[state] : "var(--link-off)"} stroke-width={state && state !== "gone" ? 3 : 2} stroke-dasharray={state === "gone" ? "4 5" : undefined} />
      ))}
      {at.map(({ node, y, end }, i) => {
        const text = fit(node.name, 13), state = node.state, w = state ? WORD[state].length * 6.6 + 14 : 0, my = y + (end - y) * 0.45, mx = (LEFT + RIGHT) / 2;
        return (
          <Fragment key={i}>
            {state ? (
              <>
                <rect x={mx - w / 2} y={my - 10} width={w} height={20} rx={10} fill="var(--surface)" stroke={COLOR[state]} stroke-width={1.5} />
                <text x={mx} y={my + 4.5} font-size={12} text-anchor="middle" fill={COLOR[state]}>{WORD[state]}</text>
              </>
            ) : null}
            <rect x={1} y={y - 17} width={LEFT - 1} height={34} rx={8} fill="var(--surface)" stroke={edge(state)} stroke-width={heavy(state)} stroke-dasharray={state === "gone" ? "4 4" : undefined} />
            <Glyph icon={node.icon} x={8} y={y - 8} size={16} color={state ? COLOR[state] : "var(--muted)"} />
            <text x={30} y={y + 5} font-size={text.size} fill={ink(state)} text-decoration={state === "gone" ? "line-through" : undefined}>{text.text}</text>
          </Fragment>
        );
      })}
      <rect x={RIGHT} y={middle - BOX / 2} width={WIDTH - RIGHT - 1} height={BOX} rx={10} fill="var(--surface)" stroke={edge(right.state)} stroke-width={heavy(right.state)} stroke-dasharray={right.state === "gone" ? "4 4" : undefined} />
      <Glyph icon={right.icon} x={cx - 11} y={middle - 34} size={22} color={right.state ? COLOR[right.state] : "var(--accent)"} />
      <text x={cx} y={middle + 10} font-size={name.size} text-anchor="middle" fill={ink(right.state)} text-decoration={right.state === "gone" ? "line-through" : undefined}>{name.text}</text>
      <text class="sub" x={cx} y={middle + 28} font-size={Math.min(12, sub.size)} text-anchor="middle" fill={right.state ? COLOR[right.state] : "var(--muted)"}>{sub.text}</text>
    </svg>
  );
}

export function Drawing({ picture, label }: { picture: Picture; label: string }) {
  if (picture.type === "fan") return <Fan left={picture.left} right={picture.right} label={label} />;
  return (
    <ul class="plan-rows">
      {picture.rows.map((r, i) => (
        <li key={i} class={r.state ?? ""}>
          <span>{r.name}</span>
          {r.now === undefined && r.old === undefined ? null : (
            <span class="plan-value">
              {r.old !== undefined && r.old !== r.now ? (
                <>
                  <s>{r.old}</s>
                  <span class="sr"> becomes </span>
                  <Icon name="arrow" size={14} />
                </>
              ) : null}
              <b>{r.now ?? "none"}</b>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
