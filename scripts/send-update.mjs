// POST a fake Telegram text-message update to the local worker.
// Usage: node scripts/send-update.mjs "<text>" [chatId] [userId]
//        node scripts/send-update.mjs --voice <path-to-ogg> [chatId] [userId]
// userId (or chatId for groups) must be whitelisted in WHITELISTED_USERS / WHITELISTED_GROUPS.
import path from "node:path";

const args = process.argv.slice(2);
const voicePath = args[0] === "--voice" ? path.resolve(args.splice(0, 2)[1]) : undefined;
const [text = "", chatId = "-4221464926", userId = "1981626205"] = args;
const workerUrl = process.env.WORKER_URL || "http://localhost:8787";
const id = Math.floor(Math.random() * 1e9);

const isCommand = text.startsWith("/");
const update = {
  update_id: id,
  message: {
    message_id: id,
    date: Math.floor(Date.now() / 1000),
    chat: { id: Number(chatId), type: Number(chatId) < 0 ? "group" : "private", title: "Local test" },
    from: { id: Number(userId), is_bot: false, first_name: "Local", last_name: "Tester" },
    ...(voicePath
      ? { voice: { file_id: voicePath, file_unique_id: "v", duration: 5, mime_type: "audio/ogg" } }
      : { text }),
    ...(isCommand ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] } : {}),
  },
};

const res = await fetch(workerUrl, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(update),
});
console.log(res.status, await res.text());
