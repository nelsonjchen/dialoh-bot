// Live check of the translation prompt against OpenAI, no Telegram involved.
// Usage: node --experimental-strip-types --env-file=.dev.vars scripts/eval.mjs
// Uses the real prompt/schema/filter from src/translate.ts.
import {
  model,
  getSystemPrompt,
  translationResponseFormat,
  parseTranslationResult,
  filterTranslations,
} from "../src/translate.ts";

const cases = [
  {
    languages: "Japanese, Italian, English",
    text: "なるほど、ありがとうございます！ダッシュボードの標識表示がSLAの目標速度そのものなんですね。\nそれなら、加速が起きる瞬間に表示がどう変わるかで、SLA起因かどうか切り分けできますね。走行時に確認してみます。",
    expect: ["italian", "english"],
  },
  { languages: "Japanese, Italian, English", text: "Perfetto, fammi sapere come va!", expect: ["japanese", "english"] },
  { languages: "English, Ukranian", text: "Is the SLA speed shown on the dashboard?", expect: ["ukranian"] },
  { languages: "English, Ukranian", text: "Привіт! Як справи?", expect: ["english"] },
  // Source language not configured at all: must translate into every configured language.
  { languages: "English, Italian", text: "なるほど、ありがとうございます！走行時に確認してみます。", expect: ["english", "italian"] },
];

const base = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
let failures = 0;
let totals = { prompt: 0, cached: 0, completion: 0 };

const started = Date.now();
for (const c of cases) {
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: process.env.MODEL || model,
      // Older non-reasoning models (gpt-4o, gpt-4.1) reject reasoning_effort.
      ...(/^gpt-4/.test(process.env.MODEL || model) ? {} : { reasoning_effort: process.env.EFFORT || "low" }),
      response_format: translationResponseFormat,
      prompt_cache_key: "dialoh-eval",
      messages: [
        { role: "system", content: getSystemPrompt(c.languages) },
        { role: "user", name: "Tester", content: c.text },
      ],
    }),
  });
  const data = await res.json();
  if (data.error) throw new Error(JSON.stringify(data.error));
  const raw = parseTranslationResult(data.choices[0].message.content);
  const kept = filterTranslations(c.text, raw);
  const langs = kept.map((t) => t.language.toLowerCase());
  const echoed = raw.translations.length !== kept.length;
  const ok = !echoed && c.expect.every((l) => langs.some((x) => x.startsWith(l.slice(0, 4)))) && langs.length === c.expect.length;
  if (!ok) failures++;
  totals.prompt += data.usage.prompt_tokens;
  totals.cached += data.usage.prompt_tokens_details?.cached_tokens ?? 0;
  totals.completion += data.usage.completion_tokens;
  console.log(`${ok ? "PASS" : "FAIL"} [${c.languages}] src=${raw.source_language} -> ${langs.join(", ")}${echoed ? " (model echoed; filtered)" : ""}`);
  for (const t of kept) console.log(`    ${t.language}: ${t.text.replace(/\n/g, " ")}`);
}
console.log("model", process.env.MODEL || model, "usage", totals, "avg_ms", Math.round((Date.now() - started) / cases.length));
process.exit(failures ? 1 : 0);
