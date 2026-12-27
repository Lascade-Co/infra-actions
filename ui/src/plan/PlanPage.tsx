// What merging one infra pull request will do, one card and one drawing per outcome. The plan is the tool's own, read
// from its comment on the pull request; nothing here is worked out again.
import type { ComponentChildren } from "preact";
import { count, headline, type OpView, type PlanCard, type PlanView, type Remark } from "../../../src/output/plan-view.js";
import { when } from "../live/format";
import type { OpenPull, PullPlan } from "../live/types";
import { dataOf, usePanel } from "../live/use";
import { Icon, OutLink, Waiting } from "../live/ui";
import { toHash } from "../route";
import { Drawing } from "./Drawing";

const ACTION: Record<OpView["action"], string> = { create: "Create", update: "Change", delete: "Delete", report: "Shown only" };

const Ops = ({ ops }: { ops: OpView[] }) => (
  <ul class="plan-ops">
    {ops.map((o, i) => (
      <li key={i}>
        <span class={`plan-act ${o.action}`}>{ACTION[o.action]}</span> {o.provider} {o.kind} <code>{o.name}</code>
        <small>{o.reason}</small>
        {o.change ? <pre>{o.change}</pre> : null}
      </li>
    ))}
  </ul>
);
const Remarks = ({ items }: { items: Remark[] }) => (
  <ul class="plan-items">
    {items.map((x, i) => (
      <li key={i}>
        {x.where ? <><code>{x.where}</code><br /></> : null}
        {x.text}
      </li>
    ))}
  </ul>
);
const More = ({ title, children }: { title: string; children: ComponentChildren }) => (
  <details class="plan-exact">
    <summary><Icon name="fold" size={14} />{title}</summary>
    {children}
  </details>
);
const Fold = ({ id, title, note, children }: { id?: string; title: string; note: string; children: ComponentChildren }) => (
  <details class="plan-fold" id={id}>
    <summary>
      <Icon name="fold" />
      <span>{title}<small>{note}</small></span>
    </summary>
    <div class="plan-in">{children}</div>
  </details>
);
const Group = ({ title, n, children }: { title: string; n: number; children: ComponentChildren }) => (
  <div>
    <h3>{title} ({n})</h3>
    {children}
  </div>
);

/** The address holds the route, so these move the page themselves instead of being links to a place in it. */
function go(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  if (el instanceof HTMLDetailsElement) el.open = true;
  el.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  (el.querySelector("summary") ?? el).focus({ preventScroll: true });
}

const Change = ({ card: c, id }: { card: PlanCard; id: string }) => (
  <section class="plan-card" id={id} tabIndex={-1}>
    <span class={`plan-tag ${c.tone}`}>{c.tag}</span>
    <h2>{c.title}</h2>
    <div class="plan-draw">
      <div class="plan-pic"><Drawing picture={c.picture} label={c.title} /></div>
      <p>{c.say}</p>
    </div>
    {c.facts?.length ? <dl class="plan-facts">{c.facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl> : null}
    {c.note ? <p class="plan-note">{c.note}</p> : null}
    {c.preview ? <p class="plan-note">This is what the files ask for. This check found nothing to apply for it yet.</p> : null}
    <div class="plan-more">
      {c.warnings ? <button type="button" class="plan-link" onClick={() => go("plan-warnings")}>{count(c.warnings, "warning")} about this</button> : null}
      {c.ops.length ? <More title={count(c.ops.length, "exact change")}><Ops ops={c.ops} /></More> : null}
    </div>
  </section>
);

function Verdict({ plan }: { plan: PlanView }) {
  if (plan.state === "ok") {
    return (
      <p class="plan-verdict">
        <Icon name="ok" size={18} />
        <span><b>Checks passed.</b>{plan.cards.length || plan.unsure ? "" : " The live accounts already match the files."}</span>
      </p>
    );
  }
  return (
    <section class="plan-stop">
      {plan.state === "contained" ? <h2>{count(plan.errors.length, "problem")}, each held to what it names</h2> : null}
      <ul>
        {plan.errors.map((e, i) => (
          <li key={i}>
            <h3>{e.title}</h3>
            <p>{e.text}</p>
            {e.where ? <code>{e.where}</code> : null}
          </li>
        ))}
      </ul>
      <p>
        {plan.state === "contained" ? <><b>The rest still applies.</b> What these name stays as it is, and the run after the merge ends failed until a person sorts them out.</>
          : plan.state === "incomplete" ? <><b>Split this pull request.</b> It gives too many servers SSH access to list them all for review.</>
          : <><b>GitHub won't stop the merge.</b> The tool applies nothing while a problem is open. It catches a removed file whose server still runs only on this merge, not on later ones.</>}
      </p>
    </section>
  );
}

export function Plan({ plan }: { plan: PlanView }) {
  const { cards } = plan, things = cards.filter((c) => !c.preview).length;
  const warnings = plan.warnings.reduce((n, g) => n + g.items.length, 0), held = plan.held.reduce((n, g) => n + g.ops.length, 0);
  return (
    <>
      <Verdict plan={plan} />
      {plan.state === "blocked" && cards.length ? <h2 class="plan-once">Once fixed, merging this changes {count(things || cards.length, "thing")}</h2> : null}
      {plan.alsoKnow.length ? <ul class="plan-items plan-also">{plan.alsoKnow.map((x) => <li key={x}>{x}</li>)}</ul> : null}
      {cards.length > 1 ? (
        <ul class="plan-sum">
          {cards.map((c, i) => (
            <li key={i}>
              <button type="button" onClick={() => go(`plan-card-${i}`)}>
                <span class={`plan-tag ${c.tone}`}>{c.tag}</span>
                <span>{c.title}</span>
                <Icon name="fold" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {cards.map((c, i) => <Change key={i} card={c} id={`plan-card-${i}`} />)}
      <div class="plan-folds">
        {warnings ? (
          <Fold id="plan-warnings" title={count(warnings, "warning")} note={`${plan.about || "None"} about ${cards.length ? "what this pull request changes" : "this pull request"}`}>
            {plan.warnings.map((g) => <Group key={g.title} title={g.title} n={g.items.length}><Remarks items={g.items} /></Group>)}
          </Fold>
        ) : null}
        {held ? (
          <Fold title={`${count(held, "item")} shown but never applied`} note={plan.held.map((g) => g.title).join(", ")}>
            {plan.held.map((g) => <Group key={g.title} title={g.title} n={g.ops.length}><Ops ops={g.ops} /></Group>)}
          </Fold>
        ) : null}
        {plan.counts.length ? (
          <Fold title="Counts by provider" note={`${count(plan.changes, "exact change")} in total, and ${count(plan.unchanged, "object")} already match`}>
            <div class="scroll">
              <table class="table">
                <thead><tr><th scope="col">Provider</th><th scope="col" class="num">Create</th><th scope="col" class="num">Change</th><th scope="col" class="num">Delete</th><th scope="col" class="num">Shown only</th></tr></thead>
                <tbody>{plan.counts.map(([p, ...ns]) => <tr key={p}><th scope="row">{p}</th>{ns.map((n, i) => <td key={i} class="num">{n}</td>)}</tr>)}</tbody>
              </table>
            </div>
          </Fold>
        ) : null}
        {plan.unmanaged.length ? (
          <Fold title={`${count(plan.unmanaged.length, "server")} with no file`} note="The tool never touches them">
            <ul class="plan-items">{plan.unmanaged.map((u) => <li key={u.id}><code>{u.name}</code> ({u.region}, id {u.id})</li>)}</ul>
          </Fold>
        ) : null}
        {plan.notes.length ? <Fold title={count(plan.notes.length, "note")} note="For information, nothing to do"><Remarks items={plan.notes} /></Fold> : null}
      </div>
      {plan.cut ? <p class="plan-foot">This plan is large, so the raw values are left out here. The comment on the pull request has more of them.</p> : null}
      <p class="plan-foot">
        Planned against the live accounts{plan.commit ? <> at commit <code>{plan.commit.slice(0, 12)}</code></> : null}, from {count(plan.files, "server file")}. Merge one pull request at a time, then update the next one's branch so that its plan is made again.
      </p>
    </>
  );
}

const Shell = ({ children }: { children: ComponentChildren }) => <div class="page plan-page">{children}</div>;

export function PlanPage({ number }: { number: number }) {
  const live = usePanel<PullPlan>(`/api/plan?number=${number}`), p = dataOf(live);
  const crumbs = <p class="plan-crumb"><a href={toHash({ view: "plans" })}>Plans</a> / Pull request {number}</p>;
  if (!p) return <Shell>{crumbs}<Waiting live={live} /></Shell>;
  return (
    <Shell>
      <header>
        {crumbs}
        <h1>{p.plan ? headline(p.plan) : p.commented ? "This plan can't be drawn here" : "No plan yet"}</h1>
        <p class="plan-pull"><span>{p.title}</span> <OutLink href={p.url}>Open on GitHub</OutLink></p>
      </header>
      {p.state !== "open" ? <p class="notice">This pull request is {p.state === "merged" ? "merged" : "closed"}. Below is what its last check planned.</p>
        : p.stale ? <p class="notice">There are newer commits than this plan covers. It is made again when their check finishes.</p> : null}
      {p.plan ? <Plan plan={p.plan} /> : <p>{p.commented ? "It was made by an older version of the tool, or it is too long. The comment on the pull request has all of it." : "The check writes it a few minutes after the pull request opens."}</p>}
    </Shell>
  );
}

export function PlansPage() {
  const live = usePanel<OpenPull[]>("/api/plans"), pulls = dataOf(live);
  return (
    <Shell>
      <h1>Plans</h1>
      <p class="quiet">What each open pull request on the infra files would change.</p>
      {pulls?.length ? (
        <ul class="plan-sum">
          {pulls.map((p) => (
            <li key={p.number}>
              <a href={toHash({ view: "plan", number: p.number })}>
                <span class="plan-num">#{p.number}</span>
                <span>{p.title}<small>{p.author}, {when(p.updatedAt)}{p.draft ? ", draft" : ""}</small></span>
                <Icon name="fold" />
              </a>
            </li>
          ))}
        </ul>
      ) : <Waiting live={live} empty="No pull request is open." />}
    </Shell>
  );
}
