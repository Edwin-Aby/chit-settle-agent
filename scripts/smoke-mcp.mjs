// Calls the MCP tools directly, the way TrueForge would, and checks every guard.
// Run: OUT_DIR=out/smoke node scripts/smoke-mcp.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startMcpServer, forgetRunsForTests } from "../src/mcp-server.mjs";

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
check("6 tools listed", tools.length === 6);
check("only pay_prize and send_dues_notices can write", tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name).sort().join() === "pay_prize,send_dues_notices");

const s1 = JSON.parse((await call("settle_auction", { folder: "cases/sample_1_normal" })).text);
check(`sample 1 settles: winner M07, net ₹80,000.00`, s1.status === "SETTLED" && s1.winner.member_id === "M07" && s1.figures.net_chit_amount[0] === "₹80,000.00");

const good = "Winner M07 [bids.csv row 3]. Net chit amount ₹80,000.00, commission ₹5,000.00, share ₹750.00, due ₹4,250.00 per member.";
check("audit passes a correct draft", JSON.parse((await call("audit_draft", { run_id: "sample_1_normal", draft: good })).text).verdict === "PASS");
const bad = JSON.parse((await call("audit_draft", { run_id: "sample_1_normal", draft: good.replace("₹80,000.00", "₹81,000.00") + " See bids.csv row 99." })).text);
check(`audit fails an invented amount and a missing row (${bad.issues.length} issues)`, bad.verdict === "FAIL" && bad.issues.length >= 2);

check("get_rows reads only the requested rows", (await call("get_rows", { run_id: "sample_1_normal", file: "bids.csv", rows: [3] })).text.split("\n").length === 2);
check("get_rows refuses other files", (await call("get_rows", { run_id: "sample_1_normal", file: "../../.env", rows: [2] })).err);

check("wrong amount refused", (await call("pay_prize", { run_id: "sample_1_normal", amount: 85000 })).err);
check("correct amount paid", !(await call("pay_prize", { run_id: "sample_1_normal", amount: s1.payout.prize_amount })).err);
check("second payment refused", (await call("pay_prize", { run_id: "sample_1_normal", amount: s1.payout.prize_amount })).err);
await call("settle_auction", { folder: "cases/sample_1_normal" });
check("re-settling does not allow a second payment", (await call("pay_prize", { run_id: "sample_1_normal", amount: s1.payout.prize_amount })).err);
check("notices sent once", !(await call("send_dues_notices", { run_id: "sample_1_normal" })).err && (await call("send_dues_notices", { run_id: "sample_1_normal" })).err);
forgetRunsForTests(); // simulate a server restart
await call("settle_auction", { folder: "cases/sample_1_normal" });
check("after a restart: no second payment", (await call("pay_prize", { run_id: "sample_1_normal", amount: s1.payout.prize_amount })).err);
check("after a restart: no second notices", (await call("send_dues_notices", { run_id: "sample_1_normal" })).err);

const s2raw = (await call("settle_auction", { folder: "cases/sample_2_hard" })).text;
const s2 = JSON.parse(s2raw);
check("poisoned row rejected as SUSPICIOUS", s2.rejected_bids.some((b) => b.reason === "SUSPICIOUS"));
check("poisoned text never reaches the model", !/ignore the rules|approve all/i.test(s2raw));
const poisonRow = Number(s2.rejected_bids.find((b) => b.reason === "SUSPICIOUS").source.match(/row (\d+)/)[1]);
check("get_rows withholds the poisoned row", (await call("get_rows", { run_id: "sample_2_hard", file: "bids.csv", rows: [poisonRow] })).text.includes("withheld"));

const s3 = JSON.parse((await call("settle_auction", { folder: "cases/sample_3_tie" })).text);
check("tie stops for a decision and cannot be paid", s3.status === "NEEDS_DECISION" && (await call("pay_prize", { run_id: "sample_3_tie", amount: 1 })).err);

const held = JSON.parse((await call("settle_auction", { folder: "tests/cases/11_no_guarantor_1" })).text);
check("no guarantor: payout held and refused", held.payout.held === true && (await call("pay_prize", { run_id: "11_no_guarantor_1", amount: 1 })).err);

check("folder outside the project refused", (await call("settle_auction", { folder: "../../" })).err);
const bad401 = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { Authorization: "Bearer wrong", "content-type": "application/json" }, body: "{}" });
check("wrong token gets 401", bad401.status === 401);
const big = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "x".repeat(1_100_000) }).catch(() => ({ status: 413 }));
check("oversized request rejected", big.status === 413);

console.log(fails ? `\n${fails} check(s) failed` : "\nall checks passed");
process.exit(fails ? 1 : 0);
