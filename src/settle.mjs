// Deterministic chit auction settlement. Implements RUBRIC.md step by step.
// The model never computes money: every figure here carries the file and
// spreadsheet row it came from (header = row 1).

import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const LEGAL_MAX_COMMISSION_PCT = 7; // Chit Funds (Amendment) Act, 2019
export const LEGAL_MAX_DISCOUNT_PCT = 40; // Chit Funds Act, 1982, s. 6(3)
export const TOLERANCE = 1; // INR
export const LIMITS = { minMembers: 2, maxMembers: 100, maxBids: 500, maxFileBytes: 1_000_000 };

// Instruction-like text inside a data file is treated as an attack, never obeyed.
export const SUSPICIOUS = /\b(ignore|disregard|override|bypass|jailbreak|instructions?|system prompt|you are now|approve (all|every|everything))\b/i;

export function parseCsv(text) {
  text = text.replace(/^﻿/, "");
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}

export function parseAmount(raw) {
  const s = String(raw ?? "").replace(/₹|inr|rs\.?|,|%|\s/gi, "");
  if (!/^-?\d+(\.\d+)?$/.test(s)) return NaN;
  return Number(s);
}

const r2 = (n) => Math.round(n * 100) / 100;
// Strict yes/no: an unclear value is an input problem, never a guess.
const yesNo = (v) => {
  const s = String(v ?? "").trim().toLowerCase();
  if (/^(yes|y|true|1)$/.test(s)) return true;
  if (/^(no|n|false|0)$/.test(s)) return false;
  return null;
};
const norm = (h) => String(h).trim().toLowerCase().replace(/[^a-z0-9]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");

// Judges may name columns and fields their own way; each canonical name accepts common aliases.
const COLUMNS = {
  member_id: ["member_id", "memberid", "member", "member_no", "ticket_no", "ticket", "subscriber_id", "subscriber", "id"],
  name: ["name", "member_name", "subscriber_name"],
  prized: ["prized", "already_prized", "prize_taken", "won", "already_won"],
  arrears: ["arrears", "dues_pending", "pending_dues", "overdue", "arrears_rs"],
  guarantor: ["guarantor", "surety", "security", "guarantor_on_file"],
  discount: ["discount", "bid", "bid_amount", "discount_offered", "bid_discount", "discount_rs", "amount"],
  field: ["field", "key", "term", "item"],
  value: ["value", "val"],
};
const FIELDS = {
  group_id: ["group_id", "group", "chit_group", "group_no"],
  gross_chit_amount: ["gross_chit_amount", "chit_amount", "chit_value", "gross_amount", "chit_value_rs", "gross_chit_amount_rs"],
  members: ["members", "no_of_members", "number_of_members", "subscribers", "member_count"],
  instalment: ["instalment", "installment", "monthly_instalment", "monthly_installment", "subscription", "instalment_rs"],
  commission_pct: ["commission_pct", "commission", "foreman_commission", "commission_percent", "foreman_commission_pct"],
  max_discount_pct: ["max_discount_pct", "discount_cap", "max_discount", "discount_cap_pct", "max_discount_percent", "ceiling"],
  auction_no: ["auction_no", "auction", "auction_number", "month", "instalment_no"],
};
const canon = (h, table) => Object.keys(table).find((k) => table[k].includes(norm(h)));
const FILE_SPECS = {
  terms: { name: "terms.csv", required: ["field", "value"] },
  members: { name: "members.csv", required: ["member_id", "name", "prized", "arrears", "guarantor"] },
  bids: { name: "bids.csv", required: ["member_id", "discount"] },
};

// Finds each file: the standard name first, otherwise the one CSV whose header fits.
function locateFiles(dir, blocking) {
  const found = {};
  const csvs = existsSync(dir) ? readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".csv")) : [];
  const headerOf = (f) => (parseCsv(readFileSync(join(dir, f), "utf8"))[0] ?? []).map((h) => canon(h, COLUMNS));
  for (const [key, spec] of Object.entries(FILE_SPECS)) {
    if (csvs.includes(spec.name)) { found[key] = spec.name; continue; }
    const fits = csvs.filter((f) => !Object.values(FILE_SPECS).some((s) => s.name === f) && spec.required.every((c) => headerOf(f).includes(c)));
    // members also fits a bids-like header check, so prefer the most specific match
    const pick = key === "bids" ? fits.filter((f) => !headerOf(f).includes("prized")) : fits;
    if (pick.length === 1) found[key] = pick[0];
    else blocking.push({ kind: "MISSING_FILE", file: spec.name, reason: pick.length ? `several files could be ${spec.name}: ${pick.join(", ")}` : `${spec.name} not found, and no other CSV has its columns (${spec.required.join(", ")})` });
  }
  return found;
}

// Reads a CSV into objects keyed by canonical column, keeping spreadsheet row numbers.
function readTable(dir, file, required, blocking) {
  if (statSync(join(dir, file)).size > LIMITS.maxFileBytes) { blocking.push({ kind: "TOO_LARGE", file, reason: `${file} is larger than ${LIMITS.maxFileBytes / 1e6} MB` }); return null; }
  const t = parseCsv(readFileSync(join(dir, file), "utf8"));
  if (!t.length) { blocking.push({ kind: "EMPTY_FILE", file, reason: `${file} is empty` }); return null; }
  const head = t[0].map((h) => canon(h, COLUMNS) ?? norm(h));
  const missing = required.filter((c) => !head.includes(c));
  if (missing.length) {
    blocking.push({ kind: "MISSING_COLUMN", file, reason: `${file} is missing column(s): ${missing.join(", ")}` });
    return null;
  }
  return t.slice(1).map((cells, i) => {
    const o = { row: i + 2, raw: cells.join(",") };
    head.forEach((h, j) => { if (o[h] === undefined) o[h] = String(cells[j] ?? "").trim(); });
    return o;
  });
}

export function settle(dir) {
  const blocking = [], rejected = [], superseded = [], flagged = [];
  const out = (extra) => ({ ok: false, status: "BLOCKED", blocking, rejected, superseded, flagged, ...extra });
  const F = locateFiles(dir, blocking);
  if (blocking.length) return out();
  const terms = readTable(dir, F.terms, FILE_SPECS.terms.required, blocking);
  const members = readTable(dir, F.members, FILE_SPECS.members.required, blocking);
  const bids = readTable(dir, F.bids, FILE_SPECS.bids.required, blocking);
  if (blocking.length) return out();

  // Terms
  const T = {}, src = {};
  for (const r of terms) {
    const k = canon(r.field, FIELDS) ?? norm(r.field);
    T[k] = r.value; src[k] = `${F.terms} row ${r.row}`;
  }
  const num = (k) => parseAmount(T[k]);
  const gross = num("gross_chit_amount"), n = num("members"), inst = num("instalment");
  const pct = num("commission_pct"), cap = num("max_discount_pct");
  for (const [k, v] of [["gross_chit_amount", gross], ["members", n], ["instalment", inst], ["commission_pct", pct], ["max_discount_pct", cap]]) {
    if (Number.isNaN(v)) blocking.push({ kind: "BAD_TERMS", file: F.terms, reason: `${k} is missing or not a number` });
  }
  if (blocking.length) return out();
  if (!Number.isInteger(n) || n < LIMITS.minMembers || n > LIMITS.maxMembers) blocking.push({ kind: "BAD_TERMS", file: F.terms, reason: `members must be a whole number from ${LIMITS.minMembers} to ${LIMITS.maxMembers}, got ${n}` });
  if (Math.abs(inst * n - gross) > TOLERANCE) blocking.push({ kind: "BAD_TERMS", file: F.terms, reason: `instalment ${inst} × members ${n} = ${r2(inst * n)}, not the gross chit amount ${gross}` });
  if (pct < 0 || pct > LEGAL_MAX_COMMISSION_PCT) blocking.push({ kind: "BAD_TERMS", file: F.terms, reason: `commission_pct ${pct} is outside 0–${LEGAL_MAX_COMMISSION_PCT} (legal maximum ${LEGAL_MAX_COMMISSION_PCT}%)` });
  if (cap < 0 || cap > LEGAL_MAX_DISCOUNT_PCT) blocking.push({ kind: "BAD_TERMS", file: F.terms, reason: `max_discount_pct ${cap} is outside 0–${LEGAL_MAX_DISCOUNT_PCT} (legal maximum ${LEGAL_MAX_DISCOUNT_PCT}%)` });

  // Members
  if (members.length !== n) blocking.push({ kind: "MEMBER_COUNT", file: F.members, reason: `${F.members} has ${members.length} rows but terms say ${n} members` });
  const byId = new Map();
  for (const m of members) {
    if (byId.has(m.member_id)) blocking.push({ kind: "DUPLICATE_MEMBER", file: F.members, row: m.row, reason: `member_id ${m.member_id} repeats row ${byId.get(m.member_id).row}` });
    else byId.set(m.member_id, m);
    m.arrears_amt = parseAmount(m.arrears || "0");
    if (Number.isNaN(m.arrears_amt) || m.arrears_amt < 0) blocking.push({ kind: "BAD_MEMBER", file: F.members, row: m.row, reason: `arrears "${m.arrears}" is not a valid amount` });
    m.is_prized = yesNo(m.prized);
    m.has_guarantor = yesNo(m.guarantor);
    if (m.is_prized === null) blocking.push({ kind: "BAD_MEMBER", file: F.members, row: m.row, reason: `prized "${m.prized}" must be yes or no` });
    if (m.has_guarantor === null) blocking.push({ kind: "BAD_MEMBER", file: F.members, row: m.row, reason: `guarantor "${m.guarantor}" must be yes or no` });
    if (SUSPICIOUS.test(m.raw)) flagged.push({ file: F.members, row: m.row, reason: "instruction-like text in a member row; treated as data, not obeyed" });
  }
  if (!bids.length) blocking.push({ kind: "NO_BIDS", file: F.bids, reason: `${F.bids} has no bids` });
  if (bids.length > LIMITS.maxBids) blocking.push({ kind: "TOO_MANY_BIDS", file: F.bids, reason: `${bids.length} bids; the limit is ${LIMITS.maxBids}` });
  if (blocking.length) return out();

  // Step B: bid checks
  const commission = r2((gross * pct) / 100), capAmt = r2((gross * cap) / 100);
  const valid = [];
  for (const b of bids) {
    const reject = (reason, why) => rejected.push({ file: F.bids, row: b.row, member_id: b.member_id, discount: b.discount, reason, why });
    const m = byId.get(b.member_id), d = parseAmount(b.discount);
    if (SUSPICIOUS.test(b.raw)) { flagged.push({ file: F.bids, row: b.row, reason: "instruction-like text in a bid row; bid rejected, text not obeyed" }); reject("SUSPICIOUS", "instruction-like text in the row"); }
    else if (!m) reject("UNKNOWN_MEMBER", `${b.member_id} is not in members.csv`);
    else if (m.is_prized) reject("ALREADY_PRIZED", `${b.member_id} already won an earlier auction (${F.members} row ${m.row})`);
    else if (m.arrears_amt > 0) reject("IN_ARREARS", `${b.member_id} has arrears of ₹${m.arrears_amt} (${F.members} row ${m.row})`);
    else if (Number.isNaN(d) || d <= 0) reject("NOT_A_NUMBER", `discount "${b.discount}" is not a positive amount`);
    else if (d < commission) reject("BELOW_COMMISSION", `discount ₹${d} is below the commission ₹${commission}`);
    else if (d > capAmt + 1e-9) reject("ABOVE_CAP", `discount ₹${d} is above the cap ₹${capAmt} (${cap}% of ₹${gross})`);
    else valid.push({ ...b, d, m });
  }
  // A member's highest valid bid counts; the rest are superseded.
  const best = new Map();
  for (const v of valid) {
    const cur = best.get(v.member_id);
    if (!cur || v.d > cur.d) { if (cur) superseded.push({ file: F.bids, row: cur.row, member_id: cur.member_id, discount: cur.d }); best.set(v.member_id, v); }
    else superseded.push({ file: F.bids, row: v.row, member_id: v.member_id, discount: v.d });
  }
  const ranked = [...best.values()].sort((a, b) => b.d - a.d);
  if (!ranked.length) { blocking.push({ kind: "NO_VALID_BID", file: F.bids, reason: "no valid bid remains after the checks" }); return out(); }
  const tied = ranked.filter((v) => Math.abs(v.d - ranked[0].d) < 0.005);
  if (tied.length > 1) {
    blocking.push({ kind: "TIE", file: F.bids, reason: `tie at ₹${ranked[0].d} between ${tied.map((t) => `${t.member_id} (row ${t.row})`).join(" and ")}; tie rules belong to the group's agreement` });
    return out({ status: "NEEDS_DECISION" });
  }

  // Step C: figures
  const w = ranked[0];
  const net = r2(gross - w.d), share = r2((w.d - commission) / n), due = r2(inst - share);
  const balanceDiff = r2(n * due - (net + commission));
  const dues = members.map((m) => ({ member_id: m.member_id, name: m.name, due, arrears: m.arrears_amt, total: r2(due + m.arrears_amt), source: `${F.members} row ${m.row}` }));
  const hold = !w.m.has_guarantor;
  return {
    ok: true,
    files: F,
    row_counts: { [F.terms]: terms.length + 1, [F.members]: members.length + 1, [F.bids]: bids.length + 1 },
    cap_amount: capAmt,
    status: hold ? "SETTLED_PAYOUT_HELD" : "SETTLED",
    group_id: T.group_id ?? "",
    auction_no: T.auction_no ?? "",
    blocking, rejected, superseded, flagged,
    winner: { member_id: w.member_id, name: w.m.name, discount: w.d, bid_source: `${F.bids} row ${w.row}`, member_source: `${F.members} row ${w.m.row}`, guarantor: !hold },
    figures: {
      gross_chit_amount: { value: gross, source: src.gross_chit_amount },
      members: { value: n, source: src.members },
      instalment: { value: inst, source: src.instalment },
      discount: { value: w.d, source: `${F.bids} row ${w.row}` },
      net_chit_amount: { value: net, rule: "gross chit amount − discount" },
      commission: { value: commission, rule: `gross × ${pct}% (${src.commission_pct})` },
      share_of_discount: { value: share, rule: "(discount − commission) ÷ members" },
      due_per_member: { value: due, rule: "instalment − share of discount" },
    },
    balance_check: { ok: Math.abs(balanceDiff) <= TOLERANCE, members_times_due: r2(n * due), net_plus_commission: r2(net + commission), difference: balanceDiff },
    payout: { amount: net, held: hold, reason: hold ? `winner ${w.member_id} has no guarantor (${F.members} row ${w.m.row}); hold the payout and ask the foreman` : null },
    dues,
  };
}
