// Minimal fake Telegram Bot API for local end-to-end testing.
// Run it, then start `wrangler dev` with TELEGRAM_API_ROOT=http://localhost:8788 and POST
// updates to the worker (scripts/send-update.mjs). Replies are printed here, not sent.
// Deletions: `curl localhost:8788/delete-message/<id>` marks a user's message as deleted, so the
// bot's deletion check (setMessageReaction) fails for it like on real Telegram.
// Voice: getFile returns the file_id as the path, and /file/bot<token>/<path> serves that
// local file, so `send-update.mjs --voice ./clip.ogg` works end to end.
import http from "node:http";
import fs from "node:fs";

const port = Number(process.env.FAKE_TG_PORT || 8788);
let nextId = 1000;
const deleted = new Set();

http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const fileMatch = req.url.match(/^\/file\/bot[^/]+\/(.+)$/);
      if (fileMatch) {
        const path = decodeURIComponent(fileMatch[1]);
        console.log(`(serving voice file ${path})`);
        res.setHeader("Content-Type", "audio/ogg");
        return fs.createReadStream(path).on("error", () => { res.statusCode = 404; res.end(); }).pipe(res);
      }
      const deleteMatch = req.url.match(/^\/delete-message\/(\d+)$/);
      if (deleteMatch) {
        deleted.add(Number(deleteMatch[1]));
        return res.end("ok\n");
      }
      const method = req.url.split("/").pop();
      const params = body ? JSON.parse(body) : {};
      let result = true;
      if (method === "getMe") {
        result = { id: 1, is_bot: true, first_name: "DialohBot", username: "dialoh_test_bot", can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false };
      } else if (method === "sendMessage" && [...(params.text || "")].length > 4096) {
        // Mirror Telegram's real limit so oversized replies fail locally too.
        console.log(`\n!!! sendMessage REJECTED: ${[...params.text].length} chars > 4096\n`);
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        return res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: message is too long" }));
      } else if (method === "sendMessage") {
        console.log(`\n>>> sendMessage to ${params.chat_id} (reply to ${params.reply_parameters?.message_id}):\n${params.text}\n`);
        result = { message_id: nextId++, date: Math.floor(Date.now() / 1000), chat: { id: params.chat_id, type: "group" }, text: params.text };
      } else if (method === "setMessageReaction") {
        if (deleted.has(params.message_id)) {
          res.statusCode = 400;
          res.setHeader("Content-Type", "application/json");
          return res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: message to react not found" }));
        }
      } else if (method === "editMessageText") {
        console.log(`\n>>> editMessageText ${params.message_id} in ${params.chat_id}:\n${params.text}\n`);
      } else if (method === "deleteMessage") {
        console.log(`\n>>> deleteMessage ${params.message_id} in ${params.chat_id}\n`);
      } else if (method === "getFile") {
        result = { file_id: params.file_id, file_unique_id: "u", file_path: encodeURIComponent(params.file_id) };
      } else if (method !== "sendChatAction") {
        console.log(`(unhandled ${method})`, params);
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, result }));
    });
  })
  .listen(port, () => console.log(`fake telegram on :${port}`));
