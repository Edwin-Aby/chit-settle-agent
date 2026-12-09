// Runs one agent turn in a TrueForge session and handles pauses
// (tool approvals and ask-user questions) through a callback.
import { TrueForge, isEventDelta, mergeEventDelta } from "@truefoundry/trueforge-sdk";
import { TRUEFORGE_URL, MCP_NAME, AGENT_NAME, modelConfig, agentManifest } from "./env.mjs";

export const instructionFor = (folder) => `Settle the auction in ${folder}`;

// Models to try, best first: MODEL from .env, then the configured order, then anything else available.
export async function modelCandidates(tf) {
  const available = (await tf.models.list()).data.map((m) => m.name);
  const order = [process.env.MODEL, ...(modelConfig().order ?? []), ...available].filter((m) => m && available.includes(m));
  return [...new Set(order)];
}
export const pickModel = async (tf) => (await modelCandidates(tf))[0];

// A busy or rate-limited service may recover in seconds; a spent daily quota will not.
const TRANSIENT = /high demand|overloaded|unavailable|rate.?limit|\b429\b|\b5\d\d\b|timed? ?out|try again/i;
const DAILY_QUOTA = /per day|daily/i;

function resolveCalls(event, events) {
  return (event.toolCalls ?? []).map((ref) => {
    const msg = events.get(ref.sourceEventId);
    const call = msg?.toolCalls?.find((tc) => tc.id === ref.id);
    let args = {};
    try {
      args = JSON.parse(call?.function?.arguments || "{}");
    } catch {}
    let name = call?.toolInfo?.name ?? call?.function?.name ?? "unknown";
    if (name === "call_tool" && args.tool_name) {
      name = args.tool_name;
      args = args.arguments ?? args.args ?? {};
    }
    return { id: ref.id, threadId: event.threadId ?? "main", name, args, kind: event.type === "tool.approval_required" ? "approval" : "response" };
  });
}

// decide(call) -> { allow: boolean, reason?: string } for approvals, or { content: string } for questions.
// If a model stays unavailable after retries, the run continues in a new session on the next
// model. That is safe: settling is read-only, and the payment tools refuse to act twice.
export async function runAgent({ instruction, decide, onEvent }) {
  const tf = new TrueForge({ baseUrl: TRUEFORGE_URL, timeoutInSeconds: 900, maxRetries: 0 });
  const models = await modelCandidates(tf);
  if (!models.length) throw new Error("No model configured in TrueForge. Fill in .env and run npm start.");
  let res;
  for (let i = 0; i < models.length; i++) {
    res = await runSession(tf, models[i], { instruction, decide, onEvent });
    // Any model-side failure (outage, quota, rejected key) moves on to the next configured model.
    const down = res.status === "error" && (/\[Model Error\]/.test(res.message ?? "") || TRANSIENT.test(res.message ?? "") || DAILY_QUOTA.test(res.message ?? ""));
    if (!down || i === models.length - 1) break;
    onEvent?.({ type: "fallback", from: models[i], to: models[i + 1], reason: res.message });
  }
  return res;
}

async function runSession(tf, model, { instruction, decide, onEvent }) {
  const spec = agentManifest(model).manifest;
  const { data } = await tf.sessions.create({ agent: { spec } });
  const sessionId = data.id;
  onEvent?.({ type: "session", sessionId, url: `${TRUEFORGE_URL}/sessions/${sessionId}`, model });

  const events = new Map();
  const pending = [];
  let turnId, lastEventId;

  const consume = async (stream) => {
    for await (const ev of stream) {
      lastEventId = ev.id;
      if (ev.type === "turn.created") turnId = ev.turnId;
      if (isEventDelta(ev)) {
        const base = events.get(ev.id);
        if (base) mergeEventDelta(base, ev);
      } else events.set(ev.id, ev);
      onEvent?.(ev);
      if (ev.type === "tool.approval_required" || ev.type === "tool.response_required") pending.push(ev);
      if (ev.type === "turn.update" && ev.state?.status === "paused") return "paused";
      if (ev.type === "turn.done") {
        const st = ev.state ?? {};
        return { status: st.status === "done" ? "done" : st.status ?? "error", output: st.output?.content ?? "", message: st.message, metrics: st.metrics };
      }
    }
    return "paused";
  };

  const runTurn = async (content) => {
    let result = await consume(await tf.sessions.createTurnStream(sessionId, { input: [{ type: "user.message", content }] }, { timeoutInSeconds: 900 }));
    while (result === "paused") {
      const calls = pending.splice(0).flatMap((p) => resolveCalls(p, events));
      if (!calls.length) return { status: "error", message: "Turn paused for input this client cannot provide." };
      const answers = [];
      for (const call of calls) {
        const d = await decide(call);
        if (call.kind === "approval") {
          answers.push({ type: "user.tool_approval", threadId: call.threadId, toolCallId: call.id, approval: d.allow ? { status: "allow" } : { status: "deny", reason: d.reason ?? "Denied by the user." } });
        } else {
          answers.push({ type: "user.tool_response", threadId: call.threadId, toolCallId: call.id, content: d.content ?? "" });
        }
      }
      const resume = await tf.sessions.subscribeToTurn(sessionId, turnId, { afterEventId: lastEventId }, { timeoutInSeconds: 900 });
      await tf.sessions.createTurnEvents(sessionId, turnId, { events: answers });
      result = await consume(resume);
    }
    return result;
  };

  // A provider outage or rate limit ends the turn with an error. Continue the same session:
  // its history and tool results are kept, and the tools refuse to send or post twice.
  let result = await runTurn(instruction);
  for (let attempt = 1; attempt <= 3 && result.status === "error" && TRANSIENT.test(result.message ?? "") && !DAILY_QUOTA.test(result.message ?? ""); attempt++) {
    const wait = 4000 * attempt;
    onEvent?.({ type: "retry", attempt, wait, reason: result.message });
    await new Promise((r) => setTimeout(r, wait));
    result = await runTurn("The model service failed for a moment. Continue the task from where you stopped. Do not repeat actions that already succeeded.");
  }
  const toolCalls = [];
  for (const ev of events.values()) {
    if (ev.type !== "model.message") continue;
    for (const tc of ev.toolCalls ?? []) {
      let n = tc.toolInfo?.name ?? tc.function?.name;
      if (n === "call_tool") {
        try {
          n = JSON.parse(tc.function.arguments).tool_name ?? n;
        } catch {}
      }
      toolCalls.push(n);
    }
  }
  // Count tokens across every turn, retries included, so reported cost is never understated.
  let total_tokens = 0;
  for (const ev of events.values()) if (ev.type === "turn.done") total_tokens += ev.state?.metrics?.totalTokens ?? ev.state?.metrics?.total_tokens ?? 0;
  return { ...result, metrics: { ...(result.metrics ?? {}), total_tokens }, sessionId, url: `${TRUEFORGE_URL}/sessions/${sessionId}`, model, toolCalls };
}

export { MCP_NAME, AGENT_NAME };
