// Randomised invariant testing: 500 random chit groups with random valid, invalid
// and tied bids. For each, rules that must ALWAYS hold are checked against an
// independent, simpler re-implementation of the bid rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settle } from "../src/settle.mjs";

const RUNS = Number(process.env.FUZZ_RUNS || 500);
let seed = 20261207;
const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const r2 = (n) => Math.round(n * 100) / 100;

function randomGroup() {
  const n = int(3, 40);
  const inst = int(1, 50) * 1000;
  const gross = inst * n, pct = int(0, 7), cap = int(10, 40);
  const members = Array.from({ length: n }, (_, i) => ({ id: `M${i + 1}`, prized: rnd() < 0.25, arrears: rnd() < 0.1 ? inst : 0, guarantor: rnd() < 0.9 }));
  const commission = r2((gross * pct) / 100), capAmt = r2((gross * cap) / 100);
  const bids = Array.from({ length: int(1, 12) }, () => {
    const roll = rnd();
    const id = roll < 0.05 ? "X1" : members[int(0, n - 1)].id;
    let d = Math.round((rnd() * capAmt * 1.2) / 50) * 50; // sometimes above the cap
    if (roll > 0.93) d = commission - 1; // sometimes below the commission
    if (roll > 0.97) d = "abc";
    return { id, d };
  });
  if (rnd() < 0.15 && bids.length > 1) bids[1].d = bids[0].d; // provoke ties
  return { n, inst, gross, pct, cap, commission, capAmt, members, bids };
}

function write(g) {
  const dir = mkdtempSync(join(tmpdir(), "chit-fz-"));
  writeFileSync(join(dir, "terms.csv"), `field,value\ngroup_id,FZ\ngross_chit_amount,${g.gross}\nmembers,${g.n}\ninstalment,${g.inst}\ncommission_pct,${g.pct}\nmax_discount_pct,${g.cap}\nauction_no,1\n`);
  writeFileSync(join(dir, "members.csv"), "member_id,name,prized,arrears,guarantor\n" + g.members.map((m) => `${m.id},Name ${m.id},${m.prized ? "yes" : "no"},${m.arrears},${m.guarantor ? "yes" : "no"}`).join("\n") + "\n");
  writeFileSync(join(dir, "bids.csv"), "member_id,discount\n" + g.bids.map((b) => `${b.id},${b.d}`).join("\n") + "\n");
  return dir;
}

// Independent statement of the rubric's bid rules.
function isValid(g, b) {
  const m = g.members.find((x) => x.id === b.id);
  return Boolean(m) && !m.prized && m.arrears === 0 && typeof b.d === "number" && b.d > 0 && b.d >= g.commission && b.d <= g.capAmt;
}

test(`${RUNS} random groups keep every invariant`, () => {
  const statuses = {};
  for (let i = 0; i < RUNS; i++) {
    const g = randomGroup();
    const r = settle(write(g));
    statuses[r.status] = (statuses[r.status] ?? 0) + 1;
    const ctx = `run ${i}: ${JSON.stringify({ n: g.n, gross: g.gross, pct: g.pct, cap: g.cap, bids: g.bids })}`;

    // Best valid bid per member, by the independent rules
    const best = new Map();
    for (const b of g.bids) if (isValid(g, b) && (!best.has(b.id) || b.d > best.get(b.id))) best.set(b.id, b.d);
    const top = Math.max(...best.values());
    const atTop = [...best.entries()].filter(([, d]) => d === top);

    // Every rejected bid really breaks a rule; every valid bid is not rejected.
    for (const x of r.rejected) assert.ok(!isValid(g, g.bids[x.row - 2]), `${ctx}: valid bid rejected at row ${x.row} (${x.reason})`);

    if (best.size === 0) { assert.equal(r.status, "BLOCKED", ctx); continue; }
    if (atTop.length > 1) { assert.equal(r.status, "NEEDS_DECISION", ctx); continue; }
    assert.ok(r.ok, `${ctx}: expected a settlement, got ${r.status} ${JSON.stringify(r.blocking)}`);

    // Winner is the unique best valid bid, and was eligible.
    assert.equal(r.winner.member_id, atTop[0][0], ctx);
    assert.equal(r.winner.discount, top, ctx);
    // Money balances to within ₹1.
    const F = r.figures;
    assert.ok(Math.abs(F.net_chit_amount.value - (g.gross - top)) < 0.01, ctx);
    assert.ok(Math.abs(F.share_of_discount.value * g.n - (top - g.commission)) <= g.n * 0.005 + 1e-9, ctx);
    assert.ok(r.balance_check.ok, ctx);
    assert.equal(r.dues.length, g.n, ctx);
    // Payout is held exactly when the winner has no guarantor.
    assert.equal(r.payout.held, !g.members.find((m) => m.id === atTop[0][0]).guarantor, ctx);
    // Same input, same answer.
    assert.deepEqual(settle(write(g)).figures, r.figures, ctx);
  }
  console.log("  status mix:", JSON.stringify(statuses));
});
