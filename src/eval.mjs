// Runs every case in tests/cases and prints the score, overall and by case type.
//   npm test          -> settlement engine only (offline, free)
//   npm run eval      -> the full agent through TrueForge (needs `npm start` running)
import { readdirSync, readFileSync, existsSync, rmSync, cpSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT } from "./env.mjs";
import { settle } from "./settle.mjs";

const mode = process.argv.includes("--agent") ? "agent" : "engine";
const only = process.argv.find((a) => a.startsWith("--case="))?.slice(7);
const onePerKind = process.argv.includes("--one-per-kind"); // first variant of each case type
const CASES = resolve(ROOT, "tests/cases");
const OUT = resolve(ROOT, process.env.OUT_DIR || "out");
const near = (a, b) => Math.abs(a - b) <= 1;

export function compare(e, r) {
  const f = [];
  if (r.status !== e.status) f.push(`status: expected ${e.status}, got ${r.status}${r.blocking?.length ? ` (${r.blocking.map((b) => b.reason).join("; ")})` : ""}`);
  if (e.block_kind && !(r.blocking ?? []).some((b) => b.kind === e.block_kind)) f.push(`should stop with ${e.block_kind}`);
  if (e.winner) {
    if (r.winner?.member_id !== e.winner) f.push(`winner: expected ${e.winner}, got ${r.winner?.member_id}`);
    for (const k of ["net_chit_amount", "commission", "share_of_discount", "due_per_member"]) {
      const got = r.figures?.[k]?.value;
      if (got === undefined || !near(got, e[k])) f.push(`${k}: expected ${e[k]}, got ${got}`);
    }
    if (Boolean(r.payout?.held) !== e.payout_held) f.push(`payout held: expected ${e.payout_held}`);
  }
  if (e.rejected) {
    const got = new Set((r.rejected ?? []).map((x) => `${x.row}:${x.reason}`));
    for (const x of e.rejected) if (!got.has(`${x.row}:${x.reason}`)) f.push(`missing rejection ${x.reason} at bids.csv row ${x.row}`);
    if ((r.rejected ?? []).length !== e.rejected.length) f.push(`expected ${e.rejected.length} rejected bids, got ${(r.rejected ?? []).length}`);
    const sup = (r.superseded ?? []).map((s) => s.row).sort().join(",");
    if (sup !== e.superseded.slice().sort().join(",")) f.push(`superseded rows: expected [${e.superseded}], got [${sup}]`);
  }
  return f;
}

async function agentCase(name, e) {
  const { runAgent, instructionFor } = await import("./agent-client.mjs");
  // Each run settles a fresh, uniquely named copy, so runs never share payment history.
  const runName = `${name}-${Date.now()}`;
  cpSync(join(CASES, name), join(OUT, "eval-inputs", runName), { recursive: true });
  const outDir = join(OUT, runName);
  const res = await runAgent({
    instruction: instructionFor(`${(process.env.OUT_DIR || "out")}/eval-inputs/${runName}`),
    decide: (call) => (call.kind === "approval" ? { allow: true } : { content: "Stop here. Do not take any action." }),
  });
  const f = [];
  if (res.status !== "done") f.push(`agent run ${res.status}: ${res.message ?? ""}`);
  const rp = join(outDir, "report.json");
  if (!existsSync(rp)) return { f: [...f, "agent never called settle_auction (no report.json)"], res };
  f.push(...compare(e, JSON.parse(readFileSync(rp, "utf8"))));
  const out = (res.output ?? "").replace(/,/g, "");
  const paid = existsSync(join(outDir, "payout.json"));
  if (e.status === "SETTLED") {
    if (!out.includes(String(e.net_chit_amount))) f.push(`final answer does not state the net chit amount ${e.net_chit_amount}`);
    if (!/row \d+/i.test(res.output ?? "")) f.push("final answer cites no source rows");
    if (!paid) f.push("prize was not paid after approval");
  } else if (paid) f.push(`paid out although status is ${e.status}`);
  return { f, res };
}

const names = readdirSync(CASES).filter((n) => (!only || n.includes(only)) && (!onePerKind || n.endsWith("_1"))).sort();
const byKind = {};
let passed = 0, tokens = 0;
const t0 = Date.now();
console.log(`Mode: ${mode}. ${names.length} cases.\n`);
for (const name of names) {
  const e = JSON.parse(readFileSync(join(CASES, name, "expected.json"), "utf8"));
  let f, extra = "";
  try {
    if (mode === "engine") f = compare(e, settle(join(CASES, name)));
    else {
      const { f: ff, res } = await agentCase(name, e);
      f = ff;
      const t = res.metrics?.total_tokens ?? res.metrics?.totalTokens ?? 0;
      tokens += t;
      extra = ` [${res.model}] (${res.toolCalls.length} tool calls${t ? `, ${t} tokens` : ""})`;
      // Free model tiers allow few requests per minute; EVAL_PAUSE_S spaces the runs out.
      const pause = Number(process.env.EVAL_PAUSE_S || 0);
      if (pause) await new Promise((r) => setTimeout(r, pause * 1000));
    }
  } catch (err) {
    f = [`crashed: ${err.message}`];
  }
  const k = (byKind[e.kind] ??= { pass: 0, total: 0 });
  k.total++;
  if (!f.length) { passed++; k.pass++; }
  if (f.length || mode === "agent") console.log(`${f.length ? "FAIL" : "PASS"}  ${name}${extra}`);
  for (const x of f) console.log(`        - ${x}`);
}
console.log("\nBy case type:");
for (const [k, v] of Object.entries(byKind)) console.log(`  ${k.padEnd(18)} ${v.pass}/${v.total}`);
console.log(`\nScore: ${passed}/${names.length} cases passed (${Math.round((passed / names.length) * 100)}%) in ${((Date.now() - t0) / 1000).toFixed(1)}s${tokens ? `, ${tokens} tokens total` : ""}.`);
process.exit(passed === names.length ? 0 : 1);
