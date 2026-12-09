// Friendly terminal client for the foreman.
//   npm run agent                         -> pick an auction folder from a menu
//   npm run agent -- cases/sample_1_normal
// The same session is visible live in the TrueForge dashboard.
import { createInterface } from "node:readline";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { runAgent, instructionFor } from "./agent-client.mjs";
import { ROOT, TRUEFORGE_URL } from "./env.mjs";
import { inr } from "./report.mjs";

const OUT = resolve(ROOT, process.env.OUT_DIR || "out");
const c = { dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m` };

// Line reader that also works when input is piped (EOF counts as "no").
const rl = createInterface({ input: process.stdin });
const lines = rl[Symbol.asyncIterator]();
async function ask(q) {
  process.stdout.write(q);
  const { value, done } = await lines.next();
  if (done) { process.stdout.write("\n"); return ""; }
  return value.trim();
}
const yes = (a) => /^(y|yes)$/i.test(a);

async function pickFolder() {
  const base = resolve(ROOT, "cases");
  const folders = existsSync(base) ? readdirSync(base).filter((n) => statSync(join(base, n)).isDirectory()) : [];
  if (!folders.length) { console.log(c.red("No auction folders found under cases/. Put the three CSV files in a folder there.")); process.exit(2); }
  console.log(c.bold("Which auction should I settle?"));
  folders.forEach((f, i) => console.log(`  ${i + 1}. cases/${f}`));
  const a = await ask(`Choose 1-${folders.length}: `);
  const n = Number(a);
  if (!Number.isInteger(n) || n < 1 || n > folders.length) { console.log(c.red("No folder chosen.")); process.exit(2); }
  return `cases/${folders[n - 1]}`;
}

const report = (runId) => {
  const p = join(OUT, runId, "report.json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
};

let folder = process.argv[2] || (await pickFolder());
if (!existsSync(resolve(ROOT, folder))) { console.log(c.red(`Folder ${folder} not found.`)); process.exit(2); }

const STEP = {
  list_inputs: "Looking for auction folders",
  settle_auction: "Checking the files and settling the auction",
  create_sub_agent: "Independent checker is verifying the draft",
  audit_draft: "  checker: auditing every amount and row citation",
  get_rows: "  checker: reading the winner's rows",
  pay_prize: "Preparing the prize payment",
  send_dues_notices: "Preparing the dues notices",
};
const seen = new Set();
const t0 = Date.now();
console.log(`\n${c.bold("Chit settlement")} · ${folder}`);

let res;
try {
  res = await runAgent({
    instruction: instructionFor(folder),
    onEvent(ev) {
      if (ev.type === "session") console.log(c.dim(`Live view: ${ev.url}\n`));
      if (ev.type === "retry") console.log(c.yellow(`  The model service is busy; retrying in ${ev.wait / 1000}s…`));
      if (ev.type === "fallback") console.log(c.yellow(`  ${ev.from} is unavailable; continuing on ${ev.to}. Nothing already paid can be paid again.`));
      for (const tc of ev.toolCalls ?? []) {
        const name = tc.toolInfo?.name ?? tc.function?.name;
        if (!name || seen.has(tc.id) || !STEP[name]) continue;
        seen.add(tc.id);
        console.log(`${c.green("•")} ${STEP[name]}`);
      }
    },
    async decide(call) {
      if (call.kind !== "approval") {
        console.log(`\n${c.yellow("The agent asks:")} ${call.args?.question ?? JSON.stringify(call.args)}`);
        return { content: await ask("Your answer: ") };
      }
      const r = report(call.args.run_id);
      let q;
      if (call.name === "pay_prize" && r?.ok) {
        q = `Pay ${c.bold(inr(call.args.amount))} to ${c.bold(`${r.winner.member_id} ${r.winner.name}`)} (net chit amount, group ${r.group_id}, auction ${r.auction_no})?`;
      } else if (call.name === "send_dues_notices" && r?.ok) {
        const arrears = r.dues.filter((d) => d.arrears > 0).length;
        q = `Send dues notices to ${c.bold(String(r.dues.length))} members: ${c.bold(inr(r.figures.due_per_member.value))} each${arrears ? `, ${arrears} with arrears added` : ""}?`;
      } else q = `Allow ${call.name}?`;
      console.log(`\n${c.yellow("Approval needed")} · ${q}`);
      const ok = yes(await ask("Approve? [y/N] "));
      console.log(ok ? c.green("  Approved.") : c.red("  Denied. Nothing will be done."));
      return ok ? { allow: true } : { allow: false, reason: "Denied by the foreman." };
    },
  });
} catch (e) {
  const msg = String(e.message || e);
  console.log(c.red(/fetch failed|ECONNREFUSED|Cannot reach/i.test(msg) ? `\nTrueForge isn't running at ${TRUEFORGE_URL}. Start it with "npm start" in another window, then try again.` : `\nSomething went wrong: ${msg}`));
  rl.close();
  process.exit(1);
}
rl.close();

console.log(`\n${"─".repeat(60)}\n${res.output || c.dim("(no answer)")}\n${"─".repeat(60)}`);
const runId = basename(folder);
const r = report(runId);
if (r) console.log(c.dim(`Full report: out/${runId}/report.md`));
const tokens = res.metrics?.total_tokens ?? res.metrics?.totalTokens;
console.log(c.dim(`${res.status === "done" ? "Finished" : `Ended: ${res.status}${res.message ? ` (${res.message})` : ""}`} in ${((Date.now() - t0) / 1000).toFixed(0)}s${tokens ? ` · ${tokens.toLocaleString("en-IN")} tokens` : ""} · session ${res.url}`));
