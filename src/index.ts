import { D1Database } from '@cloudflare/workers-types'
import OpenAI, { toFile } from 'openai';
import { Bot, Context, Filter, matchFilter, webhookCallback } from "grammy";
type UserFromGetMe = Bot["botInfo"];
import { autoQuote } from "@roziscoding/grammy-autoquote";
import { retry } from 'ts-retry-promise';
import { DurableObject } from "cloudflare:workers";
import {
  model,
  compactionModel,
  transcriptionModel,
  getTranscriptionPrompt,
  COMPACT_AT,
  KEEP_AFTER_COMPACT,
  getCompactionPrompt,
  getSystemPrompt,
  translationResponseFormat,
  parseTranslationResult,
  filterTranslations,
  splitText,
  toTelegramMessages,
} from "./translate";

interface QueueMessage {
  context: MyContext;
}

export interface Env {
  BOT_TOKEN: string;
  DB: D1Database;
  OPENAI_BASE_URL: string;
  OPENAI_API_KEY: string;
  WHITELISTED_USERS: string;
  WHITELISTED_GROUPS: string;
  // Local testing only: point grammY at a fake Telegram API (see scripts/fake-telegram.mjs).
  TELEGRAM_API_ROOT?: string;
  CHAT_DO: DurableObjectNamespace<ChatDurableObject>;
  QUEUE: Queue<QueueMessage>;
}

type ChatMessageParam = OpenAI.Chat.Completions.ChatCompletionMessageParam;


// Flavor the context type to include sessions.
type MyContext = Context

let botInfo: UserFromGetMe | undefined = undefined;

function telegramClientOptions(env: Env) {
  return env.TELEGRAM_API_ROOT ? { apiRoot: env.TELEGRAM_API_ROOT } : undefined;
}

export default {
  async fetch(request: Request, env: Env) {
    try {


      const bot = new Bot<MyContext>(env.BOT_TOKEN, { botInfo, client: telegramClientOptions(env) });
      bot.use(autoQuote());

      if (botInfo === undefined) {
        await bot.init();
        botInfo = bot.botInfo;
      }

      bot.command("start", (ctx) => ctx.reply(
        "Hello! I'm here to translate! Default language is \"English, Ukranian\". Use /setLanguages to change that."
      ));

      // This runs fast enough to not need to be queued
      bot.command("clearHistory", async (ctx) => {
        // Asking DO to clear the history for this chat.
        const doId = env.CHAT_DO.idFromName(ctx.chat.id.toString());
        // Pass it in the context
        const oldLength = await env.CHAT_DO.get(doId).clearHistory();
        await ctx.reply("History cleared! Previous length: " + oldLength);
      });

      // This runs fast enough to not need to be queued
      bot.command("forceReset", async (ctx) => {
        // Force delete the DO
        const doId = env.CHAT_DO.idFromName(ctx.chat.id.toString());
        // Pass it in the context
        await env.CHAT_DO.get(doId).deleteAll();
        await ctx.reply("Forcing Delete All!");
      });

      bot.command("setLanguages", async (ctx) => {
        const languages = ctx.match
        if (!languages) {
          await ctx.reply("Please provide languages separated with a comma!");
          return;
        }
        const chatDo = await env.CHAT_DO.get(env.CHAT_DO.idFromName(ctx.chat.id.toString()));
        await chatDo.setConversationLanguages(languages);
        await ctx.reply("Languages set to: " + languages);
      });

      // Handle messages in queue
      bot.on("message:text", async (ctx) => {
        await env.QUEUE.send({ context: ctx });
      });
      bot.on("message:media", async (ctx) => {
        await env.QUEUE.send({ context: ctx });
      });
      bot.on("message:voice", async (ctx) => {
        await env.QUEUE.send({ context: ctx });
      });

      const cb = webhookCallback(bot, "cloudflare-mod", "throw", 30000);
      return await cb(request);
    } catch (e: any) {
      console.error(e);
      return new Response(e.message);
    }
  },

  async queue(
    batch: MessageBatch<QueueMessage>,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {

    const whitelisted_users = env.WHITELISTED_USERS.split(",");
    const whitelisted_groups = env.WHITELISTED_GROUPS.split(",");

    const openai = new OpenAI({
      baseURL: env.OPENAI_BASE_URL,
      apiKey: env.OPENAI_API_KEY,
      defaultHeaders: {
        "X-Title": "DialohBot",
      },
    })

    // Create bot
    const bot = new Bot<MyContext>(env.BOT_TOKEN, { botInfo, client: telegramClientOptions(env) });

    // Initialize the bot
    if (botInfo === undefined) {
      await bot.init();
      botInfo = bot.botInfo;
    }

    const handleSendLongChat = async (ctx: Filter<MyContext, "message">, message: string) => {
      await ctx.replyWithChatAction("typing");
      const interval = setInterval(async () => {
        await ctx.replyWithChatAction("typing");
      }, 4000);
      try {
        await handleChat(ctx, message);
      } finally {
        clearInterval(interval);
      }
    };

    // Sends each chunk as a reply to the original message, in order.
    const replyInChunks = async (ctx: Filter<MyContext, "message">, chunks: string[]) => {
      for (const chunk of chunks) {
        await ctx.reply(chunk, {
          reply_parameters: {
            message_id: ctx.message.message_id,
          },
        });
      }
    };

    const handleChat = async (ctx: Filter<MyContext, "message">, transcribedText: string | undefined) => {
      let message: string;
      if (transcribedText) {
        message = transcribedText;
      } else {
        if (ctx.message?.text) {
          message = ctx.message.text;
        } else {
          throw new Error("No message found");
        }
      }
      if (!ctx.message) {
        throw new Error("No base message found");
      }

      // Add the user message to session
      const firstName = ctx.message.from.first_name;
      let fullName = firstName;
      if (ctx.message.from.last_name) {
        fullName = `${firstName}_${ctx.message.from.last_name}`;
      }

      // OpenAI requires `name` to match ^[^\s<|\\/>]+$ and be <= 64 long. Unicode is fine, so
      // Cyrillic/Japanese names are kept (stripping them made those speakers indistinguishable).
      fullName = Array.from(fullName.replace(/[\s<|\\/>]+/g, "_")).slice(0, 32).join(""); // 32 code points stays <= 64 UTF-16 units even for emoji

      const doId = env.CHAT_DO.idFromName(ctx.chat.id.toString());
      const doInstance = env.CHAT_DO.get(doId);
      const userMessage: ChatMessageParam = { role: "user", content: message, name: fullName || undefined };
      const { languages, summary, history } = await doInstance.getTranslationContext();
      const cacheKey = `dialoh-${ctx.chat.id}`;
      const messages: ChatMessageParam[] = [
        { role: "system", content: getSystemPrompt(languages, summary) },
        ...history,
        userMessage,
      ];

      // Retries cover both API errors and unparseable output.
      const result = await retry(async () => {
        const completion = await openai.chat.completions.create({
          model,
          messages,
          reasoning_effort: "low",
          response_format: translationResponseFormat,
          prompt_cache_key: cacheKey,
        });
        const content = completion.choices?.[0]?.message?.content;
        if (!content) {
          throw new Error("No content in completion");
        }
        const parsed = parseTranslationResult(content);
        console.log("Translation usage", {
          prompt: completion.usage?.prompt_tokens,
          cached: completion.usage?.prompt_tokens_details?.cached_tokens,
          completion: completion.usage?.completion_tokens,
        });
        return parsed;
      }, { retries: 3 });

      const translations = filterTranslations(message, result);
      if (translations.length !== result.translations.length) {
        console.warn("Dropped echoed/duplicate translations", { result });
      }

      // Store the cleaned result, so a bad output never becomes an example for the next request.
      const historyLength = await doInstance.pushMessages([
        userMessage,
        {
          role: "assistant",
          content: JSON.stringify({ source_language: result.source_language, translations }),
        },
      ]);

      if (translations.length === 0) {
        console.log("Nothing to translate", { result });
        return;
      }
      try {
        await replyInChunks(ctx, toTelegramMessages(translations));
      } catch (e) {
        console.error("Error sending message: ", e);
      }

      if (historyLength >= COMPACT_AT) {
        try {
          await compactHistory(doInstance);
        } catch (e) {
          // Not fatal: history stays as is and compaction is retried on the next message.
          console.error("Error compacting history: ", e);
        }
      }
    }

    const compactHistory = async (doInstance: DurableObjectStub<ChatDurableObject>) => {
      const { summary, history } = await doInstance.getTranslationContext();
      const toCompact = history.slice(0, history.length - KEEP_AFTER_COMPACT);
      if (toCompact.length === 0) {
        return;
      }
      const transcript = toCompact
        .map((m) => `${m.role === "user" ? (m.name || "user") : "translator"}: ${m.content}`)
        .join("\n");
      const completion = await openai.chat.completions.create({
        model: compactionModel,
        reasoning_effort: "low",
        messages: [
          { role: "system", content: getCompactionPrompt(summary) },
          { role: "user", content: transcript },
        ],
      });
      const newSummary = completion.choices?.[0]?.message?.content?.trim();
      if (!newSummary) {
        throw new Error("Empty compaction summary");
      }
      await doInstance.applyCompaction(newSummary, toCompact.length);
      console.log("Compacted history", { removed: toCompact.length, summary: newSummary });
    }

    const textFilter = matchFilter("message:text");
    const handleText = async (ctx: Filter<MyContext, "message:text">) => {
      console.log("Received text message", {
        message: ctx.msg.text,
        from: ctx.msg.from,
      });
      await handleSendLongChat(ctx, ctx.msg.text);
    }

    const mediaFilter = matchFilter("message:media");
    const handleMedia = async (ctx: Filter<MyContext, "message:media">) => {
      console.log("Received media message", {
        message: ctx.msg.caption,
        from: ctx.msg.from,
      });
      // if there's a caption, use that as the message
      if (ctx.msg.caption) {
        await handleSendLongChat(ctx, ctx.msg.caption);
      }
    }

    const voiceFilter = matchFilter("message:voice");
    const handleVoice = async (ctx: Filter<MyContext, "message:voice">) => {
      console.log("Received voice message", {
        message: ctx.msg.voice,
        from: ctx.msg.from,
      });
      // Send a typing action
      await ctx.replyWithChatAction("typing");
      const file = await ctx.api.getFile(ctx.msg.voice.file_id);
      if (!file.file_path) {
        throw new Error("No file path found");
      }
      // Don't log this URL: it contains the bot token.
      const fileUrl = `${env.TELEGRAM_API_ROOT || "https://api.telegram.org"}/file/bot${env.BOT_TOKEN}/${file.file_path}`;
      const audioRes = await fetch(fileUrl);
      if (!audioRes.ok) {
        throw new Error(`Voice download failed: ${audioRes.status}`);
      }
      const audio = await audioRes.arrayBuffer();

      // Hint the transcriber with the chat's languages and context summary.
      const doInstance = env.CHAT_DO.get(env.CHAT_DO.idFromName(ctx.chat.id.toString()));
      const { languages, summary } = await doInstance.getTranslationContext();
      const transcription = await retry(async () => openai.audio.transcriptions.create({
        model: transcriptionModel,
        file: await toFile(audio, "voice.ogg", { type: "audio/ogg" }),
        prompt: getTranscriptionPrompt(languages, summary),
      }), { retries: 3 });

      const messageText = transcription.text.trim();
      if (!messageText) {
        console.log("Empty transcription");
        return;
      }
      console.log("Transcribed text: ", messageText);
      // Reply with transcription, prefixed with 🎙️
      await replyInChunks(ctx, splitText(`🎙️: ${messageText}`));
      await handleSendLongChat(ctx, messageText);
    }

    const messageFilter = matchFilter("message");

    for (let message of batch.messages) {
      const contextJson = message.body.context;
      // Rehydrate Context
      const context = new Context(
        contextJson.update,
        bot.api,
        contextJson.me,
      );
      // check if the whitelist user is in the list
      if (messageFilter(context)) {
        const isUserWhitelisted = whitelisted_users.includes(context.from.id.toString());
        const isGroupWhitelisted = context.chat.type !== 'private' ? whitelisted_groups.includes(context.chat.id.toString()) : false;

        if (!isUserWhitelisted && !isGroupWhitelisted) {
          console.log("User and group not whitelisted, ignoring", {
            from: context.message.from,
            chat: context.chat,
          });
          continue;
        }
      }
      if (textFilter(context)) {
        await handleText(context);
      } else if (mediaFilter(context)) {
        await handleMedia(context);
      } else if (voiceFilter(context)) {
        await handleVoice(context);
      }
    }
  },
}

// Handles configuration and state of the Telegram chat.
// History holds only user/assistant turns; the system prompt is built fresh per request,
// so prompt or language changes apply immediately.
const HISTORY_KEY = "history_v2";
const SUMMARY_KEY = "summary_v2";
const LEGACY_HISTORY_KEY = "messages";
// Hard cap in case compaction keeps failing.
const MAX_HISTORY = COMPACT_AT * 2;

export class ChatDurableObject extends DurableObject<Env> {
  async clearHistory(): Promise<number> {
    const history = await this.getHistory();
    await this.ctx.storage.delete([HISTORY_KEY, SUMMARY_KEY, LEGACY_HISTORY_KEY]);
    return history.length;
  }

  async getHistory(): Promise<ChatMessageParam[]> {
    return (await this.ctx.storage.get<ChatMessageParam[]>(HISTORY_KEY)) || [];
  }

  async getTranslationContext(): Promise<{ languages: string; summary?: string; history: ChatMessageParam[] }> {
    return {
      languages: await this.getConversationLanguages(),
      summary: await this.ctx.storage.get<string>(SUMMARY_KEY),
      history: await this.getHistory(),
    };
  }

  // Returns the new history length so the caller can decide whether to compact.
  async pushMessages(newMessages: ChatMessageParam[]): Promise<number> {
    const history = [...(await this.getHistory()), ...newMessages].slice(-MAX_HISTORY);
    await this.ctx.storage.put(HISTORY_KEY, history);
    // Old free-text history contains echoed translations; drop it rather than reuse it.
    await this.ctx.storage.delete(LEGACY_HISTORY_KEY);
    return history.length;
  }

  // Replaces the oldest `removedCount` entries with `summary`. Counting from the front keeps
  // messages that arrived while the summary was being generated.
  async applyCompaction(summary: string, removedCount: number): Promise<void> {
    const history = await this.getHistory();
    await this.ctx.storage.put(HISTORY_KEY, history.slice(removedCount));
    await this.ctx.storage.put(SUMMARY_KEY, summary);
  }

  async getConversationLanguages(): Promise<string> {
    const clang = await this.ctx.storage.get<string>("conversation_languages");
    if (clang) {
      return clang;
    }
    // Fall back to the previous from/to schema.
    const fromLanguage = await this.getFromLanguage();
    const toLanguage = await this.getToLanguage();
    return `${fromLanguage}, ${toLanguage}`;
  }

  async setConversationLanguages(languages: string): Promise<void> {
    await this.ctx.storage.put("conversation_languages", languages);
    await this.clearHistory();
  }

  async getToLanguage(): Promise<string> {
    return await this.ctx.storage.get<string>("to_language") || "Ukranian";
  }

  async getFromLanguage(): Promise<string> {
    return await this.ctx.storage.get<string>("from_language") || "English";
  }

  async deleteAll(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
