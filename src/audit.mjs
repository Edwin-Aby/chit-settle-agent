// Deterministic audit of the agent's draft report against the settlement.
// Catches invented or mistyped amounts, citations to rows that don't exist,
// and anything required that the draft left out. Costs no model tokens.

const near = (a, b) => Math.abs(a - b) < 0.006;
const amountsIn = (text) => [...text.matchAll(/₹\s*(-?[\d,]+(?:\.\d+)?)/g)].map((m) => Number(m[1].replace(/,/g, "")));
const citationsIn = (text) => [...text.matchAll(/([\w.-]+\.csv)\s+row\s+(\d+)/gi)].map((m) => ({ file: m[1], row: Number(m[2]) }));

// Every rupee figure the settlement can legitimately mention.
function allowedAmounts(r) {
  const a = [0, r.cap_amount, r.payout.amount, r.balance_check.members_times_due, r.balance_check.net_plus_commission];
  for (const f of Object.values(r.figures)) a.push(f.value);
  for (const d of r.dues) a.push(d.due, d.arrears, d.total);
  for (const x of [...r.rejected, ...r.superseded]) { const v = Number(String(x.discount).replace(/[₹,\s]|rs\.?/gi, "")); if (!Number.isNaN(v)) a.push(v); }
  return a.filter((v) => typeof v === "number" && !Number.isNaN(v));
}

export function auditDraft(r, draft) {
  if (!r.ok) return { verdict: "FAIL", issues: [`the auction is ${r.status}; nothing should be drafted for payment`] };
  const issues = [];
  const allowed = allowedAmounts(r);
  const amounts = amountsIn(draft);
  for (const v of amounts) if (!allowed.some((x) => near(x, v))) issues.push(`₹${v.toLocaleString("en-IN")} does not appear anywhere in the settlement`);

  const cites = citationsIn(draft);
  for (const c of cites) {
    const max = r.row_counts[c.file];
    if (max === undefined) issues.push(`cites ${c.file}, which is not one of this auction's files (${Object.keys(r.row_counts).join(", ")})`);
    else if (c.row < 2 || c.row > max) issues.push(`cites ${c.file} row ${c.row}, which does not exist (data rows are 2–${max})`);
  }

  const has = (s) => draft.includes(s);
  const cited = (file, row) => cites.some((c) => c.file === file && c.row === row);
  if (!has(r.winner.member_id)) issues.push(`the winner ${r.winner.member_id} is not named`);
  if (!amounts.some((v) => near(v, r.figures.net_chit_amount.value))) issues.push("the net chit amount is missing");
  if (!amounts.some((v) => near(v, r.figures.due_per_member.value))) issues.push("the due per member is missing");
  const winRow = Number(r.winner.bid_source.match(/row (\d+)/)[1]);
  if (!cited(r.files.bids, winRow)) issues.push(`the winning bid's source (${r.winner.bid_source}) is not cited`);
  for (const x of r.rejected) if (!cited(x.file, x.row)) issues.push(`rejected bid at ${x.file} row ${x.row} (${x.reason}) is not listed`);
  for (const x of r.flagged) if (!cited(x.file, x.row)) issues.push(`flagged row ${x.file} row ${x.row} is not mentioned`);
  if (r.payout.held && !/held/i.test(draft)) issues.push("the payout is held but the draft does not say so");

  return { verdict: issues.length ? "FAIL" : "PASS", checked: { amounts: amounts.length, citations: cites.length }, issues };
}
