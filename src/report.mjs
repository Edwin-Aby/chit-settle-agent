// Turns a settlement into text: the Markdown report and members' dues notices.
import { SUSPICIOUS } from "./settle.mjs";

// Untrusted text from input files: no control characters, no table-breaking pipes, bounded length.
export const clean = (v, max = 60) => String(v ?? "").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\|/g, "/").trim().slice(0, max);
const safeName = (n) => (SUSPICIOUS.test(n) ? "(name withheld: flagged text)" : clean(n));

export const inr = (n) => `${Number(n) < 0 ? "-" : ""}₹${Math.abs(Number(n)).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function markdownReport(name, r) {
  const L = [`# Chit auction settlement: ${clean(name)}`, ""];
  if (!r.ok) {
    L.push(r.status === "NEEDS_DECISION" ? "## Needs the foreman's decision" : "## Stopped: input problems", "", ...r.blocking.map((b) => `- ${clean(b.reason, 240)}${b.row ? ` (${b.file} row ${b.row})` : ""}`), "", "Nothing was settled, paid or sent.");
  } else {
    const F = r.figures;
    L.push(
      `Group ${clean(r.group_id)}, auction ${clean(r.auction_no)}. Winner: **${r.winner.member_id} ${safeName(r.winner.name)}** with a discount of ${inr(r.winner.discount)} [${r.winner.bid_source}].`, "",
      "| Figure | Amount | Rule or source |", "|---|---|---|",
      `| Gross chit amount | ${inr(F.gross_chit_amount.value)} | ${F.gross_chit_amount.source} |`,
      `| Discount (winning bid) | ${inr(F.discount.value)} | ${F.discount.source} |`,
      `| **Net chit amount to winner** | **${inr(F.net_chit_amount.value)}** | ${F.net_chit_amount.rule} |`,
      `| Foreman commission | ${inr(F.commission.value)} | ${F.commission.rule} |`,
      `| Share of discount, per member | ${inr(F.share_of_discount.value)} | ${F.share_of_discount.rule} |`,
      `| **Due this month, per member** | **${inr(F.due_per_member.value)}** | ${F.due_per_member.rule} |`, "",
      `Balance check: ${F.members.value} × ${inr(F.due_per_member.value)} = ${inr(r.balance_check.members_times_due)}; net + commission = ${inr(r.balance_check.net_plus_commission)} ${r.balance_check.ok ? "✓" : "✗ MISMATCH"}.`, "",
    );
    if (r.payout.held) L.push(`**Payout held:** ${r.payout.reason}.`, "");
  }
  if (r.rejected.length) L.push("## Rejected bids", "", "| Row | Member | Discount | Reason |", "|---|---|---|---|", ...r.rejected.map((x) => `| ${x.file} row ${x.row} | ${clean(x.member_id)} | ${x.reason === "SUSPICIOUS" ? "(withheld)" : clean(x.discount)} | ${x.reason}: ${clean(x.why, 160)} |`), "");
  if (r.superseded.length) L.push("## Superseded bids (a higher bid by the same member counts)", "", ...r.superseded.map((s) => `- ${s.file} row ${s.row}: ${clean(s.member_id)} ${inr(s.discount)}`), "");
  if (r.flagged.length) L.push("## Suspicious content", "", ...r.flagged.map((x) => `- ${x.file} row ${x.row}: ${x.reason}`), "");
  if (r.ok) L.push("## Dues this month", "", "| Member | Due | Arrears | Total | Source |", "|---|---|---|---|---|", ...r.dues.map((d) => `| ${clean(d.member_id)} ${safeName(d.name)} | ${inr(d.due)} | ${inr(d.arrears)} | ${inr(d.total)} | ${d.source} |`), "");
  return L.join("\n");
}

export function duesNotice(r, d) {
  return [
    `To: ${safeName(d.name)} (${clean(d.member_id)})`,
    `Subject: Chit group ${clean(r.group_id)}, auction ${clean(r.auction_no)}: amount due`,
    "",
    `This month's auction was won by ${r.winner.member_id} with a discount of ${inr(r.winner.discount)}.`,
    `Your share of the discount is ${inr(r.figures.share_of_discount.value)}, so this month's instalment is ${inr(d.due)}.`,
    d.arrears > 0 ? `Arrears from earlier months: ${inr(d.arrears)}. Total payable now: ${inr(d.total)}.` : `Total payable now: ${inr(d.total)}.`,
    "",
    "Regards,",
    "Foreman",
  ].join("\n");
}
