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

export function formatTranslations(translations: Translation[]): string {
  return translations.map((t) => t.text.trim()).join("\n\n---\n\n");
}
