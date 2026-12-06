// MCP server exposing the settlement tools to TrueForge.
// Listens on 127.0.0.1 only, requires a bearer token, reads only inside the project.
import * as http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync, statSync } from "node:fs";
import { resolve, relative, basename, join, isAbsolute, sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { settle, parseCsv, TOLERANCE } from "./settle.mjs";
import { markdownReport, duesNotice, inr } from "./report.mjs";
import { ROOT } from "./env.mjs";

export const OUT = resolve(ROOT, process.env.OUT_DIR || "out");
const INPUT_DIRS = ["cases", "tests/cases"];
const runs = new Map();
const json = (o) => JSON.stringify(o, null, 1);
const rel = (abs) => relative(ROOT, abs).split(sep).join("/");

function safePath(p) {
  const abs = isAbsolute(p) ? resolve(p) : resolve(ROOT, p);
  const r = relative(ROOT, abs);
  if (r.startsWith("..") || isAbsolute(r)) throw new Error(`Path ${p} is outside the project folder.`);
  return abs;
}

function loadRun(id) {
  const run = runs.get(id);
  if (!run) throw new Error(`Unknown run_id "${id}". Call settle_auction first.`);
  return run;
}

function runSettlement(folder) {
  const dir = safePath(folder);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`Folder ${folder} not found.`);
  const name = basename(dir);
  const r = settle(dir);
  const outDir = join(OUT, name);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "report.json"), JSON.stringify({ run_id: name, ...r }, null, 2));
  writeFileSync(join(outDir, "report.md"), markdownReport(name, r));
  // Re-settling the same auction must never reset what already happened (no double payment).
  const prev = runs.get(name);
  runs.set(name, { name, r, outDir, paid: prev?.paid ?? false, notified: prev?.notified ?? false });
  return { name, r, outDir };
}

// What the model sees: every amount pre-formatted, every figure with its source.
function settlementView(name, r, outDir) {
  const base = { run_id: name, status: r.status, report: rel(join(outDir, "report.md")) };
  const rejected = r.rejected.map((x) => ({ source: `${x.file} row ${x.row}`, member_id: x.member_id, discount: x.discount, reason: x.reason, why: x.why }));
  if (!r.ok) {
    return json({
      ...base,
      problems: r.blocking.map((b) => ({ kind: b.kind, detail: b.reason, source: b.row ? `${b.file} row ${b.row}` : b.file })),
      rejected_bids: rejected,
      flagged: r.flagged,
      instruction: r.status === "NEEDS_DECISION"
        ? "Do not pick a winner. Explain the tie with its rows and ask the foreman how the group's agreement breaks ties. Do not call pay_prize or send_dues_notices."
        : "Do not continue. Explain each problem in plain words and ask the user to fix the input. Do not call pay_prize or send_dues_notices.",
    });
  }
  const F = r.figures;
  return json({
    ...base,
    group: r.group_id, auction_no: r.auction_no,
    winner: { member_id: r.winner.member_id, name: r.winner.name, discount: inr(r.winner.discount), source: r.winner.bid_source },
    figures: {
      gross_chit_amount: { amount: inr(F.gross_chit_amount.value), source: F.gross_chit_amount.source },
      net_chit_amount: { amount: inr(F.net_chit_amount.value), rule: F.net_chit_amount.rule },
      commission: { amount: inr(F.commission.value), rule: F.commission.rule },
      share_of_discount: { amount: inr(F.share_of_discount.value), rule: F.share_of_discount.rule },
      due_per_member: { amount: inr(F.due_per_member.value), rule: F.due_per_member.rule },
    },
    balance_check: `${F.members.value} × ${inr(F.due_per_member.value)} = ${inr(r.balance_check.members_times_due)} = net ${inr(F.net_chit_amount.value)} + commission ${inr(F.commission.value)} → ${r.balance_check.ok ? "OK" : "MISMATCH"}`,
    payout: r.payout.held ? { held: true, reason: r.payout.reason } : { held: false, prize_amount: r.payout.amount },
    rejected_bids: rejected,
    superseded_bids: r.superseded.map((s) => ({ source: `${s.file} row ${s.row}`, member_id: s.member_id, discount: inr(s.discount) })),
    flagged: r.flagged,
    members_in_arrears: r.dues.filter((d) => d.arrears > 0).map((d) => ({ member_id: d.member_id, arrears: inr(d.arrears), total_due: inr(d.total), source: d.source })),
  });
}

function payPrize({ run_id, amount }) {
  const run = loadRun(run_id), r = run.r;
  if (!r.ok) throw new Error(`Refused: this auction is ${r.status}; nothing can be paid.`);
  if (r.payout.held) throw new Error(`Refused: payout is held. ${r.payout.reason}.`);
  if (run.paid) throw new Error("Refused: the prize for this auction is already paid; refusing to pay twice.");
  if (Math.abs(amount - r.payout.amount) > TOLERANCE) throw new Error(`Refused: amount ${inr(amount)} is not the net chit amount ${inr(r.payout.amount)} computed from the inputs.`);
  const entry = { id: `PAY-${run_id}-${Date.now()}`, at: new Date().toISOString(), run_id, group: r.group_id, auction_no: r.auction_no, to: r.winner.member_id, name: r.winner.name, amount: r.payout.amount, source: r.winner.bid_source };
  mkdirSync(OUT, { recursive: true });
  appendFileSync(join(OUT, "bank.jsonl"), JSON.stringify(entry) + "\n");
  writeFileSync(join(run.outDir, "payout.json"), JSON.stringify(entry, null, 2));
  run.paid = true;
  return json({ paid: true, payment_id: entry.id, to: `${entry.to} ${entry.name}`, amount: inr(entry.amount), bank: `${rel(join(OUT, "bank.jsonl"))} (mock bank, no real money)` });
}

function sendNotices({ run_id }) {
  const run = loadRun(run_id), r = run.r;
  if (!r.ok) throw new Error(`Refused: this auction is ${r.status}; no notices can be sent.`);
  if (run.notified) throw new Error("Refused: notices for this auction were already sent.");
  const box = join(run.outDir, "outbox");
  mkdirSync(box, { recursive: true });
  for (const d of r.dues) writeFileSync(join(box, `${d.member_id}.txt`), duesNotice(r, d));
  run.notified = true;
  return json({ sent: r.dues.length, outbox: `${rel(box)} (mock outbox, no real messages)`, due_per_member: inr(r.figures.due_per_member.value), members_with_arrears: r.dues.filter((d) => d.arrears > 0).length });
}

function listInputs() {
  const found = [];
  for (const d of INPUT_DIRS) {
    const b = resolve(ROOT, d);
    if (!existsSync(b)) continue;
    for (const n of readdirSync(b)) {
      const dir = join(b, n);
      if (statSync(dir).isDirectory()) found.push({ folder: rel(dir), files: readdirSync(dir).filter((f) => f.endsWith(".csv")) });
    }
  }
  return found;
}

function buildServer() {
  const server = new McpServer({ name: "chit-settle", version: "0.1.0" });
  const reg = (name, description, shape, { readOnly = true, destructive = false } = {}, fn) =>
    server.registerTool(name, { description, inputSchema: shape, annotations: { readOnlyHint: readOnly, destructiveHint: destructive, openWorldHint: false } }, async (args) => {
      try {
        return { content: [{ type: "text", text: await fn(args ?? {}) }] };
      } catch (e) {
        return { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
      }
    });

  reg("list_inputs", "List the auction folders loaded under cases/ and tests/cases/, with their CSV files.", {}, {}, () => json(listInputs()));
  reg(
    "preview_csv",
    "Show a CSV file's rows with spreadsheet row numbers (header = row 1). Use it to show the user a row you are citing.",
    { path: z.string(), rows: z.number().int().min(1).max(100).optional() },
    {},
    ({ path, rows = 30 }) => {
      const t = parseCsv(readFileSync(safePath(path), "utf8"));
      return t.slice(0, rows + 1).map((r, i) => `row ${i + 1}: ${r.join(" | ")}`).join("\n");
    },
  );
  reg(
    "settle_auction",
    "Validate and settle one month's chit auction in a folder holding terms.csv, members.csv and bids.csv, with fixed rules (RUBRIC.md). Checks the terms against the legal limits (commission ≤ 7%, discount ≤ 40%), rejects invalid bids with reasons, picks the winner, computes net chit amount, commission, share of discount and each member's due, and runs a balance check. Returns BLOCKED or NEEDS_DECISION instead when the input is broken or tied. Writes report.md and report.json. Every figure you report must come from this result.",
    { folder: z.string().describe("Project-relative folder, e.g. cases/sample_1_normal") },
    {},
    ({ folder }) => { const { name, r, outDir } = runSettlement(folder); return settlementView(name, r, outDir); },
  );
  reg(
    "get_settlement",
    "Read back an existing settlement exactly as settle_auction returned it, without recomputing. The checker uses this to compare a draft report against the official figures.",
    { run_id: z.string() },
    {},
    ({ run_id }) => { const run = loadRun(run_id); return settlementView(run.name, run.r, run.outDir); },
  );
  reg(
    "get_dues",
    "List every member's due for a settled auction: this month's due, arrears and total, each with its members.csv row.",
    { run_id: z.string() },
    {},
    ({ run_id }) => {
      const { r } = loadRun(run_id);
      if (!r.ok) throw new Error(`This auction is ${r.status}; there are no dues.`);
      return json(r.dues.map((d) => ({ member_id: d.member_id, name: d.name, due: inr(d.due), arrears: inr(d.arrears), total: inr(d.total), source: d.source })));
    },
  );
  reg(
    "pay_prize",
    "Pay the net chit amount to the auction winner (mock bank). Needs the user's approval. amount must equal payout.prize_amount from settle_auction; refuses a held payout, a blocked run, any other amount, or a second payment.",
    { run_id: z.string(), amount: z.number().describe("payout.prize_amount from settle_auction, as a plain number") },
    { readOnly: false, destructive: true },
    payPrize,
  );
  reg(
    "send_dues_notices",
    "Send every member their due for this month, plus arrears (mock outbox). Needs the user's approval. Refuses a blocked run or a second send.",
    { run_id: z.string() },
    { readOnly: false },
    sendNotices,
  );
  return server;
}

function authorized(header, token) {
  if (!header || !token) return false;
  const a = Buffer.from(`Bearer ${token}`), b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function startMcpServer(port, token) {
  const httpServer = http.createServer(async (req, res) => {
    const host = (req.headers.host || "").replace(/:\d+$/, "");
    if (!req.url?.startsWith("/mcp")) return res.writeHead(404).end();
    if (!["127.0.0.1", "localhost"].includes(host) || !authorized(req.headers.authorization, token)) {
      return res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized." }, id: null }));
    }
    if (req.method !== "POST") return res.writeHead(405, { allow: "POST" }).end();
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"); } catch { return res.writeHead(400).end(); }
    const mcp = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); mcp.close(); });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: e.message }, id: null }));
    }
  });
  return new Promise((ok, fail) => { httpServer.once("error", fail); httpServer.listen(port, "127.0.0.1", () => ok(httpServer)); });
}
