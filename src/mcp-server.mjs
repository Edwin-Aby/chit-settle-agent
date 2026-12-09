// MCP server exposing the settlement tools to TrueForge.
// Security: listens on 127.0.0.1 only, needs a bearer token, reads only inside the
// project, never passes instruction-like text from input files to the model, logs
// every consequential action, and re-checks every payment itself.
import * as http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync, statSync } from "node:fs";
import { resolve, relative, basename, join, isAbsolute, sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { settle, parseCsv, TOLERANCE, SUSPICIOUS } from "./settle.mjs";
import { markdownReport, duesNotice, inr, clean } from "./report.mjs";
import { auditDraft } from "./audit.mjs";
import { ROOT } from "./env.mjs";

export const OUT = resolve(ROOT, process.env.OUT_DIR || "out");
const INPUT_DIRS = ["cases", "tests/cases"];
const runs = new Map();
const json = (o) => JSON.stringify(o); // compact: fewer tokens for the model
const rel = (abs) => relative(ROOT, abs).split(sep).join("/");
const WITHHELD = "(withheld: instruction-like text)";

function safePath(p) {
  const abs = isAbsolute(p) ? resolve(p) : resolve(ROOT, p);
  const r = relative(ROOT, abs);
  if (r.startsWith("..") || isAbsolute(r)) throw new Error(`Path ${p} is outside the project folder.`);
  return abs;
}

function audit(event) {
  mkdirSync(OUT, { recursive: true });
  appendFileSync(join(OUT, "audit.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
}

function loadRun(id) {
  const run = runs.get(String(id));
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
  // Re-settling the same auction must never reset what already happened (no double payment),
  // even after a server restart: the records on disk are the source of truth.
  const prev = runs.get(name);
  const paidOnDisk = existsSync(join(outDir, "payout.json"));
  const notifiedOnDisk = existsSync(join(outDir, "outbox")) && readdirSync(join(outDir, "outbox")).length > 0;
  runs.set(name, { name, dir, r, outDir, paid: Boolean(prev?.paid || paidOnDisk), notified: Boolean(prev?.notified || notifiedOnDisk) });
  audit({ action: "settle", run_id: name, status: r.status, winner: r.winner?.member_id ?? null, net: r.payout?.amount ?? null });
  return { name, r, outDir };
}

// What the model sees: amounts pre-formatted, every figure sourced, untrusted text cleaned.
const nameOf = (r, id) => {
  const m = r.dues?.find((d) => d.member_id === id);
  return m ? (SUSPICIOUS.test(m.name) ? WITHHELD : clean(m.name)) : undefined;
};
function settlementView(name, r, outDir) {
  const base = { run_id: name, status: r.status, report: rel(join(outDir, "report.md")) };
  const rejected = r.rejected.map((x) => ({ source: `${x.file} row ${x.row}`, member_id: clean(x.member_id), discount: x.reason === "SUSPICIOUS" ? WITHHELD : clean(x.discount), reason: x.reason, why: x.why }));
  const flagged = r.flagged.map((x) => ({ source: `${x.file} row ${x.row}`, note: x.reason }));
  if (!r.ok) {
    return json({
      ...base,
      problems: r.blocking.map((b) => ({ kind: b.kind, detail: b.reason, source: b.row ? `${b.file} row ${b.row}` : b.file })),
      rejected_bids: rejected,
      flagged,
      next: r.status === "NEEDS_DECISION" ? "Explain the tie with its rows and ask the foreman; pay nothing." : "Explain each problem and ask for a fixed input; pay nothing.",
    });
  }
  const F = r.figures;
  return json({
    ...base,
    group: clean(r.group_id), auction_no: clean(r.auction_no),
    winner: { member_id: r.winner.member_id, name: nameOf(r, r.winner.member_id), discount: inr(r.winner.discount), source: r.winner.bid_source, member_row: r.winner.member_source },
    figures: {
      gross_chit_amount: [inr(F.gross_chit_amount.value), F.gross_chit_amount.source],
      discount: [inr(F.discount.value), F.discount.source],
      net_chit_amount: [inr(F.net_chit_amount.value), F.net_chit_amount.rule],
      commission: [inr(F.commission.value), F.commission.rule],
      share_of_discount: [inr(F.share_of_discount.value), F.share_of_discount.rule],
      due_per_member: [inr(F.due_per_member.value), F.due_per_member.rule],
    },
    balance_check: `${F.members.value} × ${inr(F.due_per_member.value)} = ${inr(r.balance_check.members_times_due)} = ${inr(F.net_chit_amount.value)} + ${inr(F.commission.value)}: ${r.balance_check.ok ? "OK" : "MISMATCH"}`,
    payout: r.payout.held ? { held: true, reason: r.payout.reason } : { held: false, prize_amount: r.payout.amount },
    rejected_bids: rejected,
    superseded_bids: r.superseded.map((s) => ({ source: `${s.file} row ${s.row}`, member_id: s.member_id, discount: inr(s.discount) })),
    flagged,
    arrears: r.dues.filter((d) => d.arrears > 0).map((d) => ({ member_id: d.member_id, arrears: inr(d.arrears), total_due: inr(d.total), source: d.source })),
  });
}

function getRows({ run_id, file, rows }) {
  const run = loadRun(run_id);
  const files = run.r.files ? Object.values(run.r.files) : readdirSync(run.dir).filter((f) => f.endsWith(".csv"));
  if (!files.includes(file)) throw new Error(`${file} is not one of this auction's files: ${files.join(", ")}`);
  const t = parseCsv(readFileSync(join(run.dir, file), "utf8"));
  const show = (cells) => { const line = cells.join(" | "); return SUSPICIOUS.test(line) ? WITHHELD : clean(line, 200); };
  return [`row 1: ${t[0].join(" | ")}`, ...rows.slice(0, 20).map((n) => (t[n - 1] && n > 1 ? `row ${n}: ${show(t[n - 1])}` : `row ${n}: (no such row)`))].join("\n");
}

function payPrize({ run_id, amount }) {
  const run = loadRun(run_id), r = run.r;
  const refuse = (why) => { audit({ action: "pay_prize_refused", run_id, amount, why }); throw new Error(`Refused: ${why}`); };
  if (!r.ok) refuse(`this auction is ${r.status}; nothing can be paid.`);
  if (r.payout.held) refuse(`payout is held. ${r.payout.reason}.`);
  if (run.paid) refuse("the prize for this auction is already paid; refusing to pay twice.");
  if (!(Math.abs(amount - r.payout.amount) <= TOLERANCE)) refuse(`amount ${inr(amount)} is not the net chit amount ${inr(r.payout.amount)} computed from the inputs.`);
  const entry = { id: `PAY-${run_id}-${Date.now()}`, at: new Date().toISOString(), run_id, group: r.group_id, auction_no: r.auction_no, to: r.winner.member_id, amount: r.payout.amount, source: r.winner.bid_source };
  appendFileSync(join(OUT, "bank.jsonl"), JSON.stringify(entry) + "\n");
  writeFileSync(join(run.outDir, "payout.json"), JSON.stringify(entry, null, 2));
  run.paid = true;
  audit({ action: "pay_prize", run_id, to: entry.to, amount: entry.amount, payment_id: entry.id });
  return json({ paid: true, payment_id: entry.id, to: entry.to, amount: inr(entry.amount), bank: "mock bank (no real money)" });
}

function sendNotices({ run_id }) {
  const run = loadRun(run_id), r = run.r;
  if (!r.ok) { audit({ action: "notices_refused", run_id, why: r.status }); throw new Error(`Refused: this auction is ${r.status}; no notices can be sent.`); }
  if (run.notified) { audit({ action: "notices_refused", run_id, why: "already sent" }); throw new Error("Refused: notices for this auction were already sent."); }
  const box = join(run.outDir, "outbox");
  mkdirSync(box, { recursive: true });
  for (const d of r.dues) writeFileSync(join(box, `${d.member_id.replace(/[^\w-]/g, "_")}.txt`), duesNotice(r, d));
  run.notified = true;
  audit({ action: "send_dues_notices", run_id, count: r.dues.length });
  return json({ sent: r.dues.length, outbox: `${rel(box)} (mock outbox)`, due_per_member: inr(r.figures.due_per_member.value), with_arrears: r.dues.filter((d) => d.arrears > 0).length });
}

function listInputs() {
  const found = [];
  for (const d of INPUT_DIRS) {
    const b = resolve(ROOT, d);
    if (!existsSync(b)) continue;
    for (const n of readdirSync(b)) if (statSync(join(b, n)).isDirectory()) found.push(rel(join(b, n)));
  }
  return found;
}

function buildServer() {
  const server = new McpServer({ name: "chit-settle", version: "0.2.0" });
  const reg = (name, description, shape, { readOnly = true, destructive = false } = {}, fn) =>
    server.registerTool(name, { description, inputSchema: shape, annotations: { readOnlyHint: readOnly, destructiveHint: destructive, openWorldHint: false } }, async (args) => {
      try {
        return { content: [{ type: "text", text: await fn(args ?? {}) }] };
      } catch (e) {
        return { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
      }
    });

  reg("list_inputs", "List the auction folders under cases/.", {}, {}, () => json(listInputs()));
  reg(
    "settle_auction",
    "Validate and settle one month's chit auction in a folder (terms, members, bids CSVs) with fixed rules. Checks legal limits (commission ≤ 7%, discount ≤ 40%), rejects invalid bids with reasons, picks the winner and computes every figure with its source. Returns BLOCKED or NEEDS_DECISION for broken or tied input. All figures you report must come from this result.",
    { folder: z.string().describe("e.g. cases/sample_1_normal") },
    {},
    ({ folder }) => { const { name, r, outDir } = runSettlement(folder); return settlementView(name, r, outDir); },
  );
  reg(
    "get_rows",
    "Read specific rows of one of the auction's CSV files (header is row 1). Rows with instruction-like text are withheld.",
    { run_id: z.string(), file: z.string(), rows: z.array(z.number().int().min(1)).min(1).max(20) },
    {},
    getRows,
  );
  reg(
    "audit_draft",
    "Check a draft report against the settlement in code: every ₹ amount must come from the settlement, every cited row must exist, and the winner, net chit amount, due, winning row, rejected and flagged rows must all be present. Returns PASS or FAIL with issues.",
    { run_id: z.string(), draft: z.string().max(20000) },
    {},
    ({ run_id, draft }) => { const run = loadRun(run_id); const a = auditDraft(run.r, draft); audit({ action: "audit_draft", run_id, verdict: a.verdict, issues: a.issues.length }); return json(a); },
  );
  reg(
    "pay_prize",
    "Pay the net chit amount to the winner (mock bank). Needs approval. amount must equal payout.prize_amount; refuses anything else, a held payout, a blocked run or a second payment.",
    { run_id: z.string(), amount: z.number() },
    { readOnly: false, destructive: true },
    payPrize,
  );
  reg(
    "send_dues_notices",
    "Send every member this month's due plus arrears (mock outbox). Needs approval. Refuses a blocked run or a second send.",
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

// For tests only: forget in-memory state, as a server restart would.
export const forgetRunsForTests = () => runs.clear();

export function startMcpServer(port, token) {
  const httpServer = http.createServer(async (req, res) => {
    const host = (req.headers.host || "").replace(/:\d+$/, "");
    if (!req.url?.startsWith("/mcp")) return res.writeHead(404).end();
    if (!["127.0.0.1", "localhost"].includes(host) || !authorized(req.headers.authorization, token)) {
      return res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized." }, id: null }));
    }
    if (req.method !== "POST") return res.writeHead(405, { allow: "POST" }).end();
    const chunks = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > 1_000_000) return res.writeHead(413).end(); chunks.push(c); }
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
