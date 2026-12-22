import { D1Database } from '@cloudflare/workers-types'
import OpenAI, { toFile } from 'openai';
import { Api, Bot, Context, Filter, GrammyError, matchFilter, webhookCallback } from "grammy";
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
  findTurn,
  splitText,
  toTelegramMessages,
  type Translation,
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
  // Users who can bless a group with /allowGroup. Comma-separated Telegram user IDs.
  ADMIN_USERS: string;
  // Local testing only: point grammY at a fake Telegram API (see scripts/fake-telegram.mjs).
  TELEGRAM_API_ROOT?: string;
  CHAT_DO: DurableObjectNamespace<ChatDurableObject>;
  QUEUE: Queue<QueueMessage>;
}

type ChatMessageParam = OpenAI.Chat.Completions.ChatCompletionMessageParam;


// Flavor the context type to include sessions.
type MyContext = Context

let botInfo: UserFromGetMe | undefined = undefined;

function idList(value: string | undefined): string[] {
  return (value || "").split(",").map((id) => id.trim()).filter(Boolean);
}

function isAdmin(env: Env, userId: number | undefined): boolean {
  return userId !== undefined && idList(env.ADMIN_USERS).includes(userId.toString());
}

function chatStub(env: Env, chatId: number) {
  return env.CHAT_DO.get(env.CHAT_DO.idFromName(chatId.toString()));
}

// One extra ChatDurableObject instance, never a real chat, that keeps the list of groups
// blessed with /allowGroup. Each group's own flag stays the source of truth for access.
function registryStub(env: Env) {
  return env.CHAT_DO.get(env.CHAT_DO.idFromName(REGISTRY_NAME));
}

// A message is handled if its sender is trusted, or its group is on the static list or
// was blessed by an admin with /allowGroup.
async function isAllowed(env: Env, ctx: Context): Promise<boolean> {
  const userId = ctx.from?.id;
  const chat = ctx.chat;
  if (!chat) return false;
  if (userId !== undefined && (isAdmin(env, userId) || idList(env.WHITELISTED_USERS).includes(userId.toString()))) {
    return true;
  }
  if (chat.type === "private") return false;
  if (idList(env.WHITELISTED_GROUPS).includes(chat.id.toString())) return true;
  return await chatStub(env, chat.id).isGroupAllowed();
}

// Telegram gives a group a new chat ID when it becomes a supergroup (e.g. when made public).
// Copies the old chat's settings over. Safe to run more than once for the same upgrade.
async function migrateChat(env: Env, oldId: number, newId: number, title: string | undefined): Promise<void> {
  const state = await chatStub(env, oldId).exportState();
  if (idList(env.WHITELISTED_GROUPS).includes(oldId.toString())) state[ALLOWED_KEY] = true;
  const newChat = chatStub(env, newId);
  await newChat.importState(oldId, state);
  await registryStub(env).moveAllowedGroup(oldId.toString(), newId.toString(), await newChat.isGroupAllowed(), title);
  console.log(`Migrated chat ${oldId} to ${newId}`);
}

// Telegram's ways of saying a message isn't there (any more).
function isGone(e: unknown): boolean {
  return e instanceof GrammyError && e.error_code === 400 &&
    /message (to \w+ )?not found|MESSAGE_ID_INVALID/i.test(e.description);
}

// Waits and retries when Telegram says "too many requests", so a busy chat doesn't lose replies.
async function retryRateLimit<T>(call: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await call();
    } catch (e) {
      const wait = e instanceof GrammyError ? e.parameters.retry_after : undefined;
      if (wait === undefined || i >= attempts) throw e;
      console.warn("Rate limited by Telegram, retrying", { seconds: wait });
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    }
  }
}

// For edits and deletes of the bot's own replies: a reply someone already removed, or one whose
// text didn't change, is not an error.
async function ignoreGone(call: Promise<unknown>): Promise<void> {
  try {
    await call;
  } catch (e) {
    if (!isGone(e) && !(e instanceof GrammyError && /message is not modified/i.test(e.description))) throw e;
  }
}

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

      // Open to everyone so people can find their ID to be whitelisted.
      bot.command("whoami", (ctx) => ctx.reply(
        `User ID: ${ctx.from?.id}\nChat ID: ${ctx.chat.id}` +
        (isAdmin(env, ctx.from?.id) ? "\nYou are a bot admin." : "")
      ));

      bot.command(["allowGroup", "disallowGroup"], async (ctx) => {
        if (!isAdmin(env, ctx.from?.id)) {
          await ctx.reply("Only bot admins can do that.");
          return;
        }
        if (ctx.chat.type === "private") {
          await ctx.reply("Run this inside the group you want to change.");
          return;
        }
        const allow = ctx.message?.text?.startsWith("/allowGroup") ?? false;
        await chatStub(env, ctx.chat.id).setGroupAllowed(allow);
        const registry = registryStub(env);
        if (allow) {
          await registry.recordAllowedGroup(ctx.chat.id.toString(), {
            title: "title" in ctx.chat ? ctx.chat.title : undefined,
            allowedBy: ctx.from?.id ?? 0,
            allowedAt: new Date().toISOString(),
          });
        } else {
          await registry.removeAllowedGroup(ctx.chat.id.toString());
        }
        await ctx.reply(allow
          ? "This group is now allowed. I'll translate everyone's messages here."
          : "This group is no longer allowed. I'll only translate whitelisted users here.");
      });

      bot.command("listGroups", async (ctx) => {
        if (!isAdmin(env, ctx.from?.id)) {
          await ctx.reply("Only bot admins can do that.");
          return;
        }
        const allowed = await registryStub(env).getAllowedGroups();
        const lines = Object.entries(allowed).map(([id, g]) =>
          `• ${g.title ?? "(no title)"} (${id}), allowed ${g.allowedAt.slice(0, 10)} by ${g.allowedBy}`);
        const configured = idList(env.WHITELISTED_GROUPS);
        const text = [
          `Allowed with /allowGroup (${lines.length}):`,
          ...(lines.length ? lines : ["• none"]),
          "",
          `Configured in WHITELISTED_GROUPS (${configured.length}):`,
          ...(configured.length ? configured.map((id) => `• ${id}`) : ["• none"]),
        ].join("\n");
        for (const chunk of splitText(text)) await ctx.reply(chunk);
      });

      // Telegram announces an upgrade in both the old and the new chat; either one is enough.
      // Not gated on isAllowed: the new chat has no permissions until this has run.
      bot.on("message:migrate_to_chat_id", (ctx) =>
        migrateChat(env, ctx.chat.id, ctx.message.migrate_to_chat_id, ctx.chat.title));
      bot.on("message:migrate_from_chat_id", (ctx) =>
        migrateChat(env, ctx.message.migrate_from_chat_id, ctx.chat.id, ctx.chat.title));

      // Everything below is only for trusted users and allowed groups.
      const trusted = bot.filter((ctx) => isAllowed(env, ctx));

      // This runs fast enough to not need to be queued
      trusted.command("clearHistory", async (ctx) => {
        const oldLength = await chatStub(env, ctx.chat.id).clearHistory();
        await ctx.reply("History cleared! Previous length: " + oldLength);
      });

      // This runs fast enough to not need to be queued
      trusted.command("forceReset", async (ctx) => {
        await chatStub(env, ctx.chat.id).deleteAll();
        await ctx.reply("Forcing Delete All!");
      });

      trusted.command("setLanguages", async (ctx) => {
        const languages = ctx.match
        if (!languages) {
          await ctx.reply("Please provide languages separated with a comma!");
          return;
        }
        await chatStub(env, ctx.chat.id).setConversationLanguages(languages);
        const single = languages.split(",").filter((l) => l.trim()).length < 2;
        await ctx.reply("Languages set to: " + languages + (single
          ? "\n\n⚠️ That's only one language, so messages written in it won't be translated. " +
            "List every language used here, e.g. /setLanguages Japanese, English"
          : ""));
      });

      // Bots aren't told about deletions, so this is the manual way to take a translation down.
      // Works as a reply to either the original message or the bot's translation.
      trusted.command("delete", async (ctx) => {
        const target = ctx.message?.reply_to_message;
        const chat = chatStub(env, ctx.chat.id);
        const record = target && await chat.findTranslated(target.message_id);
        if (!record) {
          await ctx.reply("Reply with /delete to a message I translated, or to my translation.");
          return;
        }
        if (record.authorId !== ctx.from?.id && !isAdmin(env, ctx.from?.id)) {
          await ctx.reply("Only the author or a bot admin can delete that translation.");
          return;
        }
        if (!(await chat.removeTranslation(record.messageId))) {
          await ctx.reply("Telegram wouldn't let me delete that. Bots can't delete messages older than 48 hours.");
          return;
        }
        // Tidy up the command too; only works if the bot may delete messages in this group.
        await ctx.deleteMessage().catch(() => undefined);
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

      bot.on(["edited_message:text", "edited_message:caption"], async (ctx) => {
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

    const handleSendLongChat = async (ctx: Filter<MyContext, "message">, message: string, sent: number[] = []) => {
      await ctx.replyWithChatAction("typing");
      const interval = setInterval(async () => {
        await ctx.replyWithChatAction("typing");
      }, 4000);
      try {
        await handleChat(ctx, message, sent);
      } finally {
        clearInterval(interval);
      }
    };

    // Sends each chunk as a reply to the original message, in order, adding the new IDs to `sent`.
    const replyInChunks = async (ctx: MyContext, chunks: string[], sent: number[]) => {
      for (const chunk of chunks) {
        const reply = await retryRateLimit(() => ctx.reply(chunk, {
          reply_parameters: {
            message_id: ctx.msgId!,
          },
        }));
        sent.push(reply.message_id);
      }
    };

    const translate = async (
      chatId: number,
      userMessage: ChatMessageParam & { content: string },
      { languages, summary, history }: { languages: string; summary?: string; history: ChatMessageParam[] },
    ): Promise<{ translations: Translation[]; turn: ChatMessageParam[] }> => {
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
          prompt_cache_key: `dialoh-${chatId}`,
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

      const translations = filterTranslations(userMessage.content, result);
      if (translations.length !== result.translations.length) {
        console.warn("Dropped echoed/duplicate translations", { result });
      }
      if (translations.length === 0) {
        console.log("Nothing to translate", { languages, result });
      }
      return {
        translations,
        turn: [
          userMessage,
          { role: "assistant", content: JSON.stringify({ source_language: result.source_language, translations }) },
        ],
      };
    };

    // `sent` collects the bot's reply IDs; a voice message already has its transcription in there.
    const handleChat = async (ctx: Filter<MyContext, "message">, transcribedText: string | undefined, sent: number[]) => {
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
      const userMessage = { role: "user" as const, content: message, name: fullName || undefined };
      const record: TranslatedMessage = {
        messageId: ctx.message.message_id,
        chatId: ctx.chat.id,
        authorId: ctx.message.from.id,
        text: message,
        name: userMessage.name,
        replyIds: sent,
        updateId: ctx.update.update_id,
        startedAt: Date.now(),
        pending: true,
        voice: ctx.message.voice !== undefined,
      };
      // Saved before translating so an edit that arrives meanwhile knows to wait.
      await doInstance.saveTranslated(record);
      const { translations, turn } = await translate(ctx.chat.id, userMessage, await doInstance.getTranslationContext());

      // Store the cleaned result, so a bad output never becomes an example for the next request.
      const historyLength = await doInstance.pushMessages(turn);

      try {
        await replyInChunks(ctx, toTelegramMessages(translations), sent);
      } catch (e) {
        console.error("Error sending message: ", e);
      }
      await doInstance.saveTranslated({ ...record, replyIds: sent, pending: false });
      if (sent.length > 0) await doInstance.watchForDeletion(record.messageId);

      if (historyLength >= COMPACT_AT) {
        try {
          await compactHistory(doInstance);
        } catch (e) {
          // Not fatal: history stays as is and compaction is retried on the next message.
          console.error("Error compacting history: ", e);
        }
      }
    }

    // Updates the bot's replies in place after the original message was edited.
    // Returns false if the original is still being translated and this should be tried again.
    const handleEdit = async (ctx: Filter<MyContext, "edited_message">): Promise<boolean> => {
      const text = ctx.editedMessage.text ?? ctx.editedMessage.caption;
      const chat = chatStub(env, ctx.chat.id);
      const messageId = ctx.editedMessage.message_id;
      const updateId = ctx.update.update_id;
      const record = await chat.getTranslated(messageId);
      // Unknown: sent before edits were supported, or never accepted for translation.
      if (!text || !record || record.voice) return true;
      if (record.pending && Date.now() - record.startedAt < PENDING_TIMEOUT_MS) return false;
      // Telegram also reports "edits" that don't touch the text, e.g. when a link preview loads.
      if (updateId <= record.updateId || text === record.text) return true;

      const context = await chat.getTranslationContext();
      const at = findTurn(context.history, record.text, record.name);
      const history = at === -1 ? context.history : context.history.slice(0, at);
      const { translations, turn } = await translate(
        ctx.chat.id, { role: "user", content: text, name: record.name }, { ...context, history });

      // Translating takes seconds: stop if it was deleted or edited again in the meantime.
      const latest = await chat.getTranslated(messageId);
      if (!latest || latest.updateId >= updateId) return true;

      const chunks = toTelegramMessages(translations);
      const replyIds = record.replyIds.slice(0, chunks.length);
      for (const [i, id] of replyIds.entries()) {
        await ignoreGone(ctx.api.editMessageText(ctx.chat.id, id, chunks[i]));
      }
      for (const id of record.replyIds.slice(chunks.length)) {
        await ignoreGone(ctx.api.deleteMessage(ctx.chat.id, id));
      }
      await replyInChunks(ctx, chunks.slice(replyIds.length), replyIds);
      await chat.replaceTurn(record.text, record.name, turn);
      await chat.saveTranslated({ ...record, text, replyIds, updateId, pending: false });
      if (replyIds.length > 0 && record.replyIds.length === 0) await chat.watchForDeletion(messageId);
      return true;
    };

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
      const sent: number[] = [];
      await replyInChunks(ctx, splitText(`🎙️: ${messageText}`), sent);
      await handleSendLongChat(ctx, messageText, sent);
    }

    const messageFilter = matchFilter(["message", "edited_message"]);
    const editFilter = matchFilter("edited_message");

    for (let message of batch.messages) {
      const contextJson = message.body.context;
      // Rehydrate Context
      const context = new Context(
        contextJson.update,
        bot.api,
        contextJson.me,
      );
      if (messageFilter(context) && !(await isAllowed(env, context))) {
        console.log("User and group not allowed, ignoring", {
          from: context.from,
          chat: context.chat,
        });
        continue;
      }
      if (editFilter(context)) {
        if (!(await handleEdit(context))) message.retry({ delaySeconds: 5 });
        continue;
      }
      // One failure makes the queue redeliver the whole batch; skip what was already translated.
      if (messageFilter(context)) {
        const done = await chatStub(env, context.chat.id).getTranslated(context.msg.message_id);
        if (done && !done.pending) continue;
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
const ALLOWED_KEY = "group_allowed";
const MIGRATED_FROM_KEY = "migrated_from";
type ChatStateValue = string | boolean | ChatMessageParam[];
type ChatState = Record<string, ChatStateValue>;
// Everything that follows a group to its new chat ID.
const MIGRATED_KEYS = [
  "conversation_languages", "from_language", "to_language", HISTORY_KEY, SUMMARY_KEY, ALLOWED_KEY,
];
const REGISTRY_NAME = "__allowed_groups_registry__";
const REGISTRY_KEY = "allowed_groups";

// One entry per translated message, linking it to the bot's replies.
const TRANSLATED_PREFIX = "translated:";
const MAX_TRANSLATED = 500;
const PENDING_TIMEOUT_MS = 2 * 60 * 1000;

// Deletion check: one timer per chat probes recently translated messages, often at first and
// then less so. Ticks sit on a fixed clock grid, so all messages in a chat share them.
const WATCH_KEY = "watching";
const WATCH_INTERVAL_MS = 10 * 1000;
const WATCH_OFTEN_FOR_MS = 60 * 1000;
const WATCH_SLOW_INTERVAL_MS = 30 * 1000; // a multiple of WATCH_INTERVAL_MS
const WATCH_FOR_MS = 5 * 60 * 1000;
const WATCH_MAX_PER_TICK = 20; // stays well under Telegram's ~30 requests per second

// The first grid point at least `delay` from now.
function nextTick(interval: number, delay = 0): number {
  return (Math.floor((Date.now() + delay) / interval) + 1) * interval;
}

// `expiresAt` is what the watch list stores; recent messages are checked on every tick.
function isRecent(expiresAt: number): boolean {
  return Date.now() < expiresAt - WATCH_FOR_MS + WATCH_OFTEN_FOR_MS;
}

interface TranslatedMessage {
  messageId: number;
  chatId: number;
  authorId: number;
  text: string;
  name?: string;
  replyIds: number[];
  updateId: number; // latest Telegram update applied, so late or repeated edits are ignored
  startedAt: number;
  pending: boolean;
  voice: boolean;
}

interface AllowedGroup {
  title?: string;
  allowedBy: number;
  allowedAt: string;
}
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

  async isGroupAllowed(): Promise<boolean> {
    return (await this.ctx.storage.get<boolean>(ALLOWED_KEY)) === true;
  }

  async setGroupAllowed(allowed: boolean): Promise<void> {
    if (allowed) {
      await this.ctx.storage.put(ALLOWED_KEY, true);
    } else {
      await this.ctx.storage.delete(ALLOWED_KEY);
    }
  }

  private translatedKey(messageId: number): string {
    return TRANSLATED_PREFIX + messageId.toString().padStart(16, "0"); // sorts oldest first
  }

  async getTranslated(messageId: number): Promise<TranslatedMessage | undefined> {
    return await this.ctx.storage.get<TranslatedMessage>(this.translatedKey(messageId));
  }

  async saveTranslated(record: TranslatedMessage): Promise<void> {
    await this.ctx.storage.put(this.translatedKey(record.messageId), record);
    if (record.messageId % 50 !== 0) return; // prune now and then, not on every message
    const keys = [...(await this.ctx.storage.list({ prefix: TRANSLATED_PREFIX })).keys()];
    for (const key of keys.slice(0, -MAX_TRANSLATED)) await this.ctx.storage.delete(key);
  }

  // Finds a record by the original message's ID or by one of the bot's reply IDs.
  async findTranslated(id: number): Promise<TranslatedMessage | undefined> {
    const direct = await this.getTranslated(id);
    if (direct) return direct;
    const all = await this.ctx.storage.list<TranslatedMessage>({ prefix: TRANSLATED_PREFIX });
    return [...all.values()].find((r) => r.replyIds.includes(id));
  }

  // Swaps a turn (message and its translation) in the history for `turn`; [] removes it.
  // Does nothing if the turn has already been folded into the summary.
  async replaceTurn(text: string, name: string | undefined, turn: ChatMessageParam[]): Promise<void> {
    const history = await this.getHistory();
    const at = findTurn(history, text, name);
    if (at === -1) return;
    history.splice(at, 2, ...turn);
    await this.ctx.storage.put(HISTORY_KEY, history);
  }

  // Deletes the bot's replies to a message and forgets it. Returns false if Telegram refused.
  async removeTranslation(messageId: number): Promise<boolean> {
    const record = await this.getTranslated(messageId);
    if (!record) return true;
    const api = new Api(this.env.BOT_TOKEN, telegramClientOptions(this.env));
    try {
      for (const id of record.replyIds) await ignoreGone(api.deleteMessage(record.chatId, id));
    } catch (e) {
      console.error("Error deleting translation: ", e);
      return false;
    }
    await this.replaceTurn(record.text, record.name, []);
    await this.ctx.storage.delete(this.translatedKey(messageId));
    return true;
  }

  async watchForDeletion(messageId: number): Promise<void> {
    const watching = (await this.ctx.storage.get<Record<string, number>>(WATCH_KEY)) || {};
    watching[messageId] = Date.now() + WATCH_FOR_MS;
    await this.ctx.storage.put(WATCH_KEY, watching);
    // Also brings a slow timer forward for the new message.
    const next = nextTick(WATCH_INTERVAL_MS);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > next) await this.ctx.storage.setAlarm(next);
  }

  // Telegram doesn't tell bots about deletions, so ask. Clearing the bot's (nonexistent) reaction
  // changes nothing on a live message and fails on a deleted one. Only a clear "not found" counts.
  async alarm(): Promise<void> {
    const watching = (await this.ctx.storage.get<Record<string, number>>(WATCH_KEY)) || {};
    const api = new Api(this.env.BOT_TOKEN, telegramClientOptions(this.env));
    const finished: string[] = [];
    let delay = 0;
    const slowTick = Math.floor(Date.now() / WATCH_INTERVAL_MS) % (WATCH_SLOW_INTERVAL_MS / WATCH_INTERVAL_MS) === 0;
    // Newest first: those are the likeliest to be deleted.
    const ids = Object.keys(watching)
      .filter((id) => slowTick || isRecent(watching[id]) || watching[id] <= Date.now())
      .sort((a, b) => watching[b] - watching[a]);
    await Promise.all(ids.map(async (id, i) => {
      const expired = watching[id] <= Date.now();
      // An expiring message always gets its final check.
      if (i < WATCH_MAX_PER_TICK || expired) {
        const record = await this.getTranslated(Number(id));
        if (!record) {
          finished.push(id);
          return;
        }
        try {
          await api.setMessageReaction(record.chatId, record.messageId, []);
        } catch (e) {
          if (isGone(e)) {
            console.log("Original deleted, removing translation", { messageId: id });
            if (await this.removeTranslation(record.messageId)) finished.push(id);
          } else if (e instanceof GrammyError && e.parameters.retry_after) {
            delay = Math.max(delay, e.parameters.retry_after * 1000);
          } else {
            console.warn("Deletion check failed", { messageId: id, error: String(e) });
          }
        }
      }
      if (expired) finished.push(id);
    }));
    // Re-read: messages may have been added while the checks were running.
    const current = (await this.ctx.storage.get<Record<string, number>>(WATCH_KEY)) || {};
    for (const id of finished) delete current[id];
    if (finished.length > 0) await this.ctx.storage.put(WATCH_KEY, current);
    const left = Object.values(current);
    if (left.length > 0) {
      const interval = left.some(isRecent) ? WATCH_INTERVAL_MS : WATCH_SLOW_INTERVAL_MS;
      await this.ctx.storage.setAlarm(nextTick(interval, delay));
    }
  }

  async exportState(): Promise<ChatState> {
    return Object.fromEntries(await this.ctx.storage.get<ChatStateValue>(MIGRATED_KEYS));
  }

  // Runs once per old chat, and never overwrites something already set in this chat.
  async importState(oldId: number, state: ChatState): Promise<void> {
    if ((await this.ctx.storage.get<number>(MIGRATED_FROM_KEY)) === oldId) return;
    const existing = await this.ctx.storage.get(MIGRATED_KEYS);
    const missing = Object.entries(state).filter(([key]) => !existing.has(key));
    await this.ctx.storage.put({ ...Object.fromEntries(missing), [MIGRATED_FROM_KEY]: oldId });
  }

  // Registry instance only (see registryStub).
  async getAllowedGroups(): Promise<Record<string, AllowedGroup>> {
    return (await this.ctx.storage.get<Record<string, AllowedGroup>>(REGISTRY_KEY)) || {};
  }

  async recordAllowedGroup(chatId: string, group: AllowedGroup): Promise<void> {
    const groups = await this.getAllowedGroups();
    groups[chatId] = group;
    await this.ctx.storage.put(REGISTRY_KEY, groups);
  }

  async moveAllowedGroup(oldId: string, newId: string, allowed: boolean, title?: string): Promise<void> {
    const groups = await this.getAllowedGroups();
    const old = groups[oldId];
    delete groups[oldId];
    if (allowed && !groups[newId]) {
      groups[newId] = old ?? { title, allowedBy: 0, allowedAt: new Date().toISOString() };
    }
    await this.ctx.storage.put(REGISTRY_KEY, groups);
  }

  async removeAllowedGroup(chatId: string): Promise<void> {
    const groups = await this.getAllowedGroups();
    delete groups[chatId];
    await this.ctx.storage.put(REGISTRY_KEY, groups);
  }

  // Wipes history and settings but keeps the group's admin-granted access.
  async deleteAll(): Promise<void> {
    const allowed = await this.isGroupAllowed();
    await this.ctx.storage.deleteAll();
    if (allowed) await this.ctx.storage.put(ALLOWED_KEY, true);
  }
}
