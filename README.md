# Chit Settle Agent

**A TrueForge agent that settles a chit fund group's monthly auction for the foreman: it checks every bid against the Chit Funds Act limits, works out the prize, commission, share of discount and each member's due with a source row for every figure, has an independent checker subagent verify it, and pays out only after a person approves.**

A chit fund is a group savings scheme regulated under the Chit Funds Act, 1982. Members pay a fixed instalment each month; each month one member takes the pot by bidding the largest discount, and the discount less the foreman's commission is shared among all members. Foremen settle this by hand for every group, every month. This agent does it end to end:

1. reads the group's terms, member register and bids;
2. stops on broken input or a tie, and rejects invalid bids with reasons (past winners, members in arrears, bids above the 40% cap or below the commission, instruction-like text);
3. settles with fixed rules in plain code: the model never does arithmetic;
4. spawns a **checker** subagent that runs a code audit of the draft (every ₹ amount must come from the settlement, every cited row must exist) and re-reads the winner's rows; it must reply PASS;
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

Or, for the friendliest experience, from a second terminal:

```bash
npm run agent               # pick an auction from a menu, approve each step in plain words
```

It shows each step as it happens, asks for approval in plain words ("Pay ₹80,000.00 to M07 Indu P?"), prints the report, and ends with the time, token count and a link to the live TrueForge session. If the model service is busy it retries the same session; if a model stays unavailable (an outage or a spent daily quota), it continues automatically on the next configured model. That is safe because settling is read-only and the payment tools refuse to act twice. For the finale, configure models from at least two companies. Ours: the TrueFoundry-credit model when available, Gemini 3.5 Flash-Lite, then NVIDIA Nemotron 3.5 Super through OpenRouter (set OPENROUTER_API_KEY; a free-tier key cannot be charged, about 50 requests a day), then Gemini 3.5 Flash. For a new input, put the three CSV files in a folder under `cases/` (any file names and common header names work, see [RUBRIC.md](RUBRIC.md)).

## How it works

```
foreman ──► TrueForge session ──► settle_auction (code: validate + settle, every figure row-cited)
                │                         │ BLOCKED / tie ──► explain and ask, nothing paid
                ▼
        checker subagent ──► audit_draft (code) + get_rows (winner's rows) ──► PASS / FAIL
                │ PASS
                ▼
   pay_prize ──[approval]──► mock bank      send_dues_notices ──[approval]──► mock outbox
```

| Tool | Kind | What it does |
|---|---|---|
| `list_inputs` | read | lists auction folders |
| `settle_auction` | read | validates the files against the rules and legal limits, settles, writes `report.md` / `report.json` |
| `get_rows` | read | returns only the rows asked for; rows with instruction-like text are withheld |
| `audit_draft` | read | code check of a draft: amounts, citations, required content |
| `pay_prize` | **approval** | pays the exact net chit amount; refuses any other amount, a held payout, a tie or a second payment |
| `send_dues_notices` | **approval** | writes each member's notice once |

## Security

- **Approval for every consequential step**: paying and notifying are in TrueForge's approval list, and the tool server re-checks every payment itself, so a confused model still cannot pay a wrong amount or pay twice.
- **Hostile input never reaches the model**: instruction-like text in any row is flagged; the bid is rejected and the text is replaced with "(withheld)" in everything the model sees. Names are cleaned of control characters before use.
- **Tool server**: listens on 127.0.0.1 only, needs a fresh random bearer token each start, reads only inside the project folder, caps request bodies at 1 MB and input files at 1 MB.
- **Accountability**: every settlement, payment, refusal and audit is appended to `out/audit.jsonl`.
- **Secrets**: keys live only in `.env` (git-ignored). `npm run check:secrets` scans every tracked file before a push. Dependencies: `npm audit` reports 0 vulnerabilities.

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
| `npm run test:tools` | every tool and guard: draft audit, withheld poisoned text, wrong amount, double payment (also after re-settling), held payout, tie, folder outside the project, wrong token, oversized request | 20/20 |
| `npm run check:secrets` | no keys, tokens or `.env` in tracked files | clean |
| `EVAL_PAUSE_S=40 npm run eval -- --one-per-kind` | the full agent through TrueForge, one case per type, approvals automatic, maker and checker subagent | 21/21 types pass (Gemini 3.5 Flash-Lite; about 25k tokens per full settlement, about 6k when it stops on bad input) |

## Submission documents

- [docs/brief.pdf](docs/brief.pdf): one-page brief (user and task, TrueForge design, test results, models, limitations)
- [docs/slides.pdf](docs/slides.pdf): six slides
- Sources: `docs/brief.html`, `docs/slides.html` (re-render with Chrome's print to PDF after updating the numbers)

## Law notes

The 7% commission ceiling and the terms "net chit amount" and "share of discount" come from the Chit Funds (Amendment) Act, 2019; the 40% discount ceiling is in section 6(3) of the Chit Funds Act, 1982. Both limits are inputs, so a group's agreement can set lower ones. The 2019 amendment takes effect on a date notified by the central government, which we have not yet confirmed.

## Known limitations

- Shares of discount are split equally among all members; groups that share differently are out of scope.
- Tie rules and the foreman's choice when no valid bid remains are left to the foreman.
- The bank and outbox are mock files under `out/`.

## Declared reuse

Built during the Forge-a-thon finale window. Reuses TrueForge client, MCP server and eval patterns from our Round 1 project ForgePilot and our GST agent (github.com/Edwin-Aby/itc-recon-agent). Uses `@truefoundry/trueforge-sdk`, `@modelcontextprotocol/sdk` and `zod`. Written with help from AI coding tools (Claude Code).
