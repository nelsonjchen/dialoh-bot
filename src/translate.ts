// Pure translation helpers: prompt, output schema, and post-processing.
// Kept free of Workers/Telegram imports so they can be unit tested directly.

// gpt-6.1-terra: same quality as gpt-6.2-sol on scripts/eval.mjs at half the price and faster.
export const model = "gpt-6.1-terra";
// OpenAI speech-to-text for Telegram voice notes (OGG/Opus), $0.0045/min.
export const transcriptionModel = "gpt-transcribe";

// Short context hint for transcription: expected languages and conversation topic.
export function getTranscriptionPrompt(conversationLanguages: string, summary?: string): string {
  return [
    `Voice message in a group chat. Likely languages: ${conversationLanguages}.`,
    summary ? `Conversation context: ${summary}` : ``,
  ].filter(Boolean).join(" ");
}

// Cheap model used only to compact old history into a short context summary.
export const compactionModel = "gpt-6-luna";

// History grows to COMPACT_AT entries, then everything but the last KEEP_AFTER_COMPACT is
// folded into the summary. Trimming in batches (not one message per request) keeps the
// prompt prefix stable between compactions, so OpenAI's prompt cache keeps hitting.
export const COMPACT_AT = 40;
export const KEEP_AFTER_COMPACT = 10;

export function getCompactionPrompt(previousSummary: string | undefined): string {
  return [
    `Summarize this translated group-chat history as context for a translator, in English, under 120 words.`,
    `Keep: who the participants are, the topic, and recurring names, jargon or terms with how they were translated.`,
    `Output only the summary.`,
    previousSummary ? `Earlier summary to merge in:\n${previousSummary}` : ``,
  ].filter(Boolean).join("\n");
}

export interface Translation {
  language: string;
  text: string;
}

export interface TranslationResult {
  source_language: string;
  translations: Translation[];
}

export function getSystemPrompt(conversationLanguages: string, summary?: string): string {
  return [
    `You are a translator for a group chat. Configured languages: [${conversationLanguages}].`,
    `For each user message: detect its source language, then translate it into every configured language OTHER than the source language.`,
    `Never include a translation into the source language and never copy the original text.`,
    `If the source language is not one of the configured languages, translate it into all configured languages.`,
    `Only translate. Do not answer, comment on, or take part in the conversation. Earlier messages are context only.`,
    summary ? `Summary of earlier conversation (context only):\n${summary}` : ``,
  ].filter(Boolean).join("\n");
}

// Strict JSON schema so the model cannot return free-form text (where it used to echo the source).
export const translationResponseFormat = {
  type: "json_schema",
  json_schema: {
    name: "translations",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["source_language", "translations"],
      properties: {
        source_language: { type: "string" },
        translations: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["language", "text"],
            properties: {
              language: { type: "string" },
              text: { type: "string" },
            },
          },
        },
      },
    },
  },
} as const;

export function parseTranslationResult(content: string): TranslationResult {
  const parsed = JSON.parse(content);
  if (
    typeof parsed?.source_language !== "string" ||
    !Array.isArray(parsed?.translations)
  ) {
    throw new Error("Malformed translation result");
  }
  return parsed as TranslationResult;
}

function normalize(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

// Drops anything that is really just the original message: entries labelled with the
// source language, and entries whose text is the input unchanged. Also dedupes languages.
export function filterTranslations(
  original: string,
  result: TranslationResult,
): Translation[] {
  const source = normalize(result.source_language);
  const originalNorm = normalize(original);
  const seen = new Set<string>();
  return result.translations.filter((t) => {
    const lang = normalize(t.language);
    const text = t.text.trim();
    if (!text) return false;
    if (lang === source) return false;
    if (originalNorm && normalize(text) === originalNorm) return false;
    if (seen.has(lang)) return false;
    seen.add(lang);
    return true;
  });
}

// Index of the user turn for `text` in the history (its translation is the next entry), or -1.
// Searches from the end, so a repeated message matches its latest occurrence.
export function findTurn(history: { role: string; content?: unknown; name?: string }[], text: string, name?: string): number {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === "user" && m.content === text && m.name === name) return i;
  }
  return -1;
}

const SEPARATOR = "\n\n---\n\n";

export function formatTranslations(translations: Translation[]): string {
  return translations.map((t) => t.text.trim()).join(SEPARATOR);
}

// Telegram rejects messages over 4096 characters (UTF-16 code units).
export const TELEGRAM_MAX_LENGTH = 4096;

// Splits text into pieces that each fit in one Telegram message, preferring paragraph,
// then line, then sentence/word boundaries; hard-cuts only when nothing else fits.
export function splitText(text: string, limit = TELEGRAM_MAX_LENGTH): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = -1;
    for (const sep of ["\n\n", "\n", "。", ". ", "! ", "? ", " "]) {
      const i = window.lastIndexOf(sep);
      if (i > limit / 2) {
        cut = i + sep.length;
        break;
      }
    }
    if (cut === -1) {
      cut = limit;
      // Don't split a surrogate pair (emoji etc.).
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut--;
    }
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

// Packs translations into as few Telegram messages as possible: short replies look exactly
// as before (one message, "---" between languages); long ones are split across messages.
export function toTelegramMessages(translations: Translation[], limit = TELEGRAM_MAX_LENGTH): string[] {
  const messages: string[] = [];
  let current = "";
  for (const t of translations) {
    for (const piece of splitText(t.text, limit)) {
      const joined = current ? current + SEPARATOR + piece : piece;
      if (joined.length <= limit) {
        current = joined;
      } else {
        if (current) messages.push(current);
        current = piece;
      }
    }
  }
  if (current) messages.push(current);
  return messages;
}
