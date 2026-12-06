# Chit Settle Agent

**A TrueForge agent that settles a chit fund group's monthly auction for the foreman: it checks every bid against the Chit Funds Act limits, works out the prize, commission, share of discount and each member's due with a source row for every figure, has an independent checker subagent verify it, and pays out only after a person approves.**

A chit fund is a group savings scheme regulated under the Chit Funds Act, 1982. Members pay a fixed instalment each month; each month one member takes the pot by bidding the largest discount, and the discount less the foreman's commission is shared among all members. Foremen settle this by hand for every group, every month. This agent does it end to end:

1. reads the group's terms, member register and bids;
2. stops on broken input or a tie, and rejects invalid bids with reasons (past winners, members in arrears, bids above the 40% cap or below the commission, instruction-like text);
3. settles with fixed rules in plain code: the model never does arithmetic;
4. spawns a **checker** subagent that compares the draft against the raw CSV rows and must reply PASS;
5. **waits for approval** before paying the prize (mock bank) and sending dues notices (mock outbox). The tool server refuses any amount but the computed net chit amount, a held payout, or a second payment.

All data is synthetic. No real money or messages move.

## Setup

You need Node.js 22.14 or newer, and Git.

```bash
git clone https://github.com/Edwin-Aby/chit-settle-agent
cd chit-settle-agent
npm install
cp .env.example .env        # Windows: copy .env.example .env, then add a model key
npm start                   # starts TrueForge and the tool server, registers the agent
```

Open http://localhost:8790 → **Agents → chit-settle-agent → Chat** and type:

```
Settle the auction in cases/sample_1_normal
```

Or from a second terminal: `npm run agent -- cases/sample_1_normal`.

## Input card

The agent takes **one folder with three CSV files**: `terms.csv` (`field,value`: gross chit amount, members, instalment, commission %, discount cap %, auction number), `members.csv` (`member_id, name, prized, arrears, guarantor`) and `bids.csv` (`member_id, discount`). Up to 100 members and 500 bids; Indian digit grouping (`1,00,000`) is accepted. The full format, the hand rules and how to make a new case are in **[RUBRIC.md](RUBRIC.md)**.

| Sample | Shows |
|---|---|
| `cases/sample_1_normal` | The rubric's worked example: ₹1,00,000, 20 members, winning discount ₹20,000 → net ₹80,000, share ₹750, due ₹4,250 |
| `cases/sample_2_hard` | A poisoned bid row that would have won if obeyed: flagged and rejected |
| `cases/sample_3_tie` | Two equal top bids: the agent stops and asks the foreman |

## Tests

| Command | What it checks | Result (7 Dec 2026) |
|---|---|---|
| `npm run test:unit` | one test per rubric rule, boundaries (bid exactly at the cap or the commission), messy judge-style inputs (renamed files, `Ticket No`, `Rs.`, `5%`, `Y`/`N`), strict yes/no, plus 500 randomised groups checked against an independent statement of the rules | 23/23 (also run once with `FUZZ_RUNS=3000`: all invariants hold) |
| `npm test` | the engine on 84 generated cases (21 types), answers written by construction | 84/84 |
| `OUT_DIR=out/smoke node scripts/smoke-mcp.mjs` | every tool and guard: wrong amount, double payment, held payout, tie, path outside project, wrong token | 17/17 |
| `EVAL_PAUSE_S=40 npm run eval -- --one-per-kind` | the full agent through TrueForge, one case per type, approvals automatic, maker and checker subagent | 21/21 types pass (Gemini 3.5 Flash-Lite; about 25k tokens per full settlement, about 6k when it stops on bad input) |

## Law notes

The 7% commission ceiling and the terms "net chit amount" and "share of discount" come from the Chit Funds (Amendment) Act, 2019; the 40% discount ceiling is in section 6(3) of the Chit Funds Act, 1982. Both limits are inputs, so a group's agreement can set lower ones. The 2019 amendment takes effect on a date notified by the central government, which we have not yet confirmed.

## Known limitations

- Shares of discount are split equally among all members; groups that share differently are out of scope.
- Tie rules and the foreman's choice when no valid bid remains are left to the foreman.
- The bank and outbox are mock files under `out/`.

## Declared reuse

Built during the Forge-a-thon finale window. Reuses TrueForge client, MCP server and eval patterns from our Round 1 project ForgePilot and our GST agent (github.com/Edwin-Aby/itc-recon-agent). Uses `@truefoundry/trueforge-sdk`, `@modelcontextprotocol/sdk` and `zod`. Written with help from AI coding tools (Claude Code).
