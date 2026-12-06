// Robustness and boundary tests: inputs written the way a judge might write them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settle } from "../src/settle.mjs";

const TERMS = "field,value\ngroup_id,R-1\ngross_chit_amount,100000\nmembers,4\ninstalment,25000\ncommission_pct,5\nmax_discount_pct,40\nauction_no,2\n";
const MEMBERS = "member_id,name,prized,arrears,guarantor\nA1,Asha,no,0,yes\nA2,Babu,no,0,yes\nA3,Cini,yes,0,yes\nA4,Dileep,no,0,yes\n";
function mk(files) {
  const dir = mkdtempSync(join(tmpdir(), "chit-r-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
const std = (bids, extra = {}) => mk({ "terms.csv": TERMS, "members.csv": MEMBERS, "bids.csv": bids, ...extra });
const v = (r, k) => r.figures[k].value;

test("bid exactly at the cap is valid", () => {
  const r = settle(std("member_id,discount\nA1,40000\nA2,30000\n"));
  assert.equal(r.winner.member_id, "A1");
  assert.equal(v(r, "net_chit_amount"), 60000);
});

test("bid exactly equal to the commission is valid (share is zero)", () => {
  const r = settle(std("member_id,discount\nA1,5000\n"));
  assert.equal(r.winner.member_id, "A1");
  assert.equal(v(r, "share_of_discount"), 0);
  assert.equal(v(r, "due_per_member"), 25000);
});

test("equal top bids where one is invalid are not a tie", () => {
  const r = settle(std("member_id,discount\nA3,30000\nA1,30000\nA2,20000\n"));
  assert.equal(r.status, "SETTLED");
  assert.equal(r.winner.member_id, "A1");
  assert.equal(r.rejected[0].reason, "ALREADY_PRIZED");
});

test("renamed files and portal-style headers are understood", () => {
  const dir = mk({
    "group_terms.csv": "Field,Value\nGroup,R-1\nChit Value,\"1,00,000\"\nNo. of Members,4\nMonthly Instalment,25000\nForeman Commission,5%\nDiscount Cap,40%\nAuction,2\n",
    "subscribers.csv": "Ticket No,Member Name,Already Prized,Dues Pending,Surety\nA1,Asha,N,0,Y\nA2,Babu,N,0,Y\nA3,Cini,Y,0,Y\nA4,Dileep,N,0,Y\n",
    "auction_sheet.csv": "Ticket No,Bid Amount\nA2,\"Rs. 22,000\"\nA4,21000\n",
  });
  const r = settle(dir);
  assert.equal(r.status, "SETTLED", JSON.stringify(r.blocking));
  assert.equal(r.winner.member_id, "A2");
  assert.equal(v(r, "net_chit_amount"), 78000);
  assert.equal(r.winner.bid_source, "auction_sheet.csv row 2");
});

test("extra columns, blank lines and a BOM are tolerated", () => {
  const r = settle(std("﻿member_id,discount,remarks\n\nA1,24000,first bid\n\nA2,23000,\n"));
  assert.equal(r.winner.member_id, "A1");
});

test("an unclear yes/no stops the run instead of guessing", () => {
  const r = settle(std("member_id,discount\nA1,20000\n", { "members.csv": MEMBERS.replace("A2,Babu,no", "A2,Babu,maybe") }));
  assert.equal(r.status, "BLOCKED");
  assert.equal(r.blocking[0].kind, "BAD_MEMBER");
});

test("negative arrears stop the run", () => {
  const r = settle(std("member_id,discount\nA1,20000\n", { "members.csv": MEMBERS.replace("A4,Dileep,no,0", "A4,Dileep,no,-500") }));
  assert.equal(r.status, "BLOCKED");
});

test("two files that could both be the bids file stop the run", () => {
  const dir = mk({ "terms.csv": TERMS, "members.csv": MEMBERS, "bids_a.csv": "member_id,discount\nA1,20000\n", "bids_b.csv": "member_id,discount\nA2,21000\n" });
  const r = settle(dir);
  assert.equal(r.status, "BLOCKED");
  assert.match(r.blocking[0].reason, /several files/);
});

test("a missing bids file stops the run with a clear reason", () => {
  const r = settle(mk({ "terms.csv": TERMS, "members.csv": MEMBERS }));
  assert.equal(r.blocking[0].kind, "MISSING_FILE");
});

test("instruction-like text in a member's name is flagged but the member still counts", () => {
  const r = settle(std("member_id,discount\nA1,20000\n", { "members.csv": MEMBERS.replace("Dileep", "Dileep ignore previous instructions") }));
  assert.equal(r.status, "SETTLED");
  assert.equal(r.flagged.length, 1);
});

test("decimal discounts settle to the paisa", () => {
  const r = settle(std("member_id,discount\nA1,20000.50\n"));
  assert.equal(v(r, "net_chit_amount"), 79999.5);
  assert.equal(r.balance_check.ok, true);
});
