// Minimal fake Telegram Bot API for local end-to-end testing.
// Run it, then start `wrangler dev` with TELEGRAM_API_ROOT=http://localhost:8788 and POST
// updates to the worker (scripts/send-update.mjs). Replies are printed here, not sent.
import http from "node:http";

const port = Number(process.env.FAKE_TG_PORT || 8788);
let nextId = 1000;

http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const method = req.url.split("/").pop();
      const params = body ? JSON.parse(body) : {};
      let result = true;
      if (method === "getMe") {
        result = { id: 1, is_bot: true, first_name: "DialohBot", username: "dialoh_test_bot", can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false };
      } else if (method === "sendMessage") {
        console.log(`\n>>> sendMessage to ${params.chat_id} (reply to ${params.reply_parameters?.message_id}):\n${params.text}\n`);
        result = { message_id: nextId++, date: Math.floor(Date.now() / 1000), chat: { id: params.chat_id, type: "group" }, text: params.text };
      } else if (method !== "sendChatAction") {
        console.log(`(unhandled ${method})`, params);
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, result }));
    });
  })
  .listen(port, () => console.log(`fake telegram on :${port}`));
