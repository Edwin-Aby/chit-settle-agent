// Run before every push: `npm run check:secrets`. Fails if a key, token or .env
// file is tracked by git or staged for commit.
import { execSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

const files = [...new Set(execSync("git ls-files --cached --others --exclude-standard", { encoding: "utf8" }).split("\n").filter(Boolean))];
const PATTERNS = [
  ["Google API key", /AIza[0-9A-Za-z_-]{30,}/],
  ["OpenAI-style key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ["Private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["Bearer token", /Bearer\s+[A-Za-z0-9._-]{30,}/],
  ["Key assignment", /^[A-Z0-9_]*(API_KEY|SECRET|TOKEN)[ \t]*=[ \t]*[^\s#]{8,}/m],
];
const problems = [];
for (const f of files) {
  if (/(^|\/)\.env$/.test(f)) problems.push(`${f}: a .env file must never be committed`);
  if (!existsSync(f) || /\.(png|jpg|pdf|lock)$/.test(f) || f === "package-lock.json") continue;
  const text = readFileSync(f, "utf8");
  for (const [label, re] of PATTERNS) if (re.test(text)) problems.push(`${f}: looks like a ${label}`);
}
if (problems.length) {
  console.error("Possible secrets found:\n" + problems.map((p) => "  " + p).join("\n"));
  process.exit(1);
}
console.log(`No secrets found in ${files.length} files.`);
