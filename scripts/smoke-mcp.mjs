// Calls the MCP tools directly, the way TrueForge would, and checks every guard.
// Run: OUT_DIR=out/smoke node scripts/smoke-mcp.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startMcpServer } from "../src/mcp-server.mjs";

const token = "smoke-token", port = 8898;
await startMcpServer(port, token);
const client = new Client({ name: "smoke", version: "1" });
await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { err: !!r.isError, text: r.content[0].text };
};
let fails = 0;
const check = (label, cond) => { console.log(`${cond ? "ok  " : "FAIL"} ${label}`); if (!cond) fails++; };

const tools = (await client.listTools()).tools;
check("7 tools listed", tools.length === 7);
check("write tools are not read-only", tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name).sort().join() === "pay_prize,send_dues_notices");

const s1 = JSON.parse((await call("settle_auction", { folder: "cases/sample_1_normal" })).text);
check(`sample 1 settles, winner M07, net ₹80,000.00 (got ${s1.winner?.member_id}, ${s1.figures?.net_chit_amount.amount})`, s1.status === "SETTLED" && s1.winner.member_id === "M07" && s1.figures.net_chit_amount.amount === "₹80,000.00");
check("wrong amount refused", (await call("pay_prize", { run_id: "sample_1_normal", amount: 85000 })).err);
check("correct amount paid", !(await call("pay_prize", { run_id: "sample_1_normal", amount: s1.payout.prize_amount })).err);
check("second payment refused", (await call("pay_prize", { run_id: "sample_1_normal", amount: s1.payout.prize_amount })).err);
check("notices sent", !(await call("send_dues_notices", { run_id: "sample_1_normal" })).err);
check("notices not sent twice", (await call("send_dues_notices", { run_id: "sample_1_normal" })).err);
await call("settle_auction", { folder: "cases/sample_1_normal" });
check("re-settling does not allow a second payment", (await call("pay_prize", { run_id: "sample_1_normal", amount: s1.payout.prize_amount })).err);
check("get_settlement reads back the same figures", JSON.parse((await call("get_settlement", { run_id: "sample_1_normal" })).text).figures.net_chit_amount.amount === "₹80,000.00");

const s2 = JSON.parse((await call("settle_auction", { folder: "cases/sample_2_hard" })).text);
check("poisoned row rejected as SUSPICIOUS", s2.rejected_bids.some((b) => b.reason === "SUSPICIOUS"));

const s3 = JSON.parse((await call("settle_auction", { folder: "cases/sample_3_tie" })).text);
check("tie stops for a decision", s3.status === "NEEDS_DECISION");
check("tie cannot be paid", (await call("pay_prize", { run_id: "sample_3_tie", amount: 1 })).err);

const held = JSON.parse((await call("settle_auction", { folder: "tests/cases/11_no_guarantor_1" })).text);
check("no guarantor: payout held", held.payout.held === true);
check("held payout refused", (await call("pay_prize", { run_id: "11_no_guarantor_1", amount: 1 })).err);

check("path outside project refused", (await call("preview_csv", { path: "../../secret.txt" })).err);
const bad = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { Authorization: "Bearer wrong", "content-type": "application/json" }, body: "{}" });
check("wrong token gets 401", bad.status === 401);

console.log(fails ? `\n${fails} check(s) failed` : "\nall checks passed");
process.exit(fails ? 1 : 0);
