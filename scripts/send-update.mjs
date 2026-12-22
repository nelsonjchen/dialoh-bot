// POST a fake Telegram text-message update to the local worker.
// Usage: node scripts/send-update.mjs "<text>" [chatId] [userId]
//        node scripts/send-update.mjs --voice <path-to-ogg> [chatId] [userId]
//        node scripts/send-update.mjs --migrate <oldChatId> <newChatId>   (group -> supergroup)
// Options before the text:
//   --id <messageId>        send with this message ID (default: random)
//   --edit <messageId>      send as an edit of that message
//   --reply-to <messageId>  send as a reply, e.g. "/delete"
// userId must be whitelisted/admin, or chatId an allowed group. Default user is the admin.
import path from "node:path";

const args = process.argv.slice(2);
const voicePath = args[0] === "--voice" ? path.resolve(args.splice(0, 2)[1]) : undefined;
const option = (name) => (args[0] === name ? Number(args.splice(0, 2)[1]) : undefined);
const editId = option("--edit");
const ownId = option("--id");
const replyTo = option("--reply-to");
const migrate = args[0] === "--migrate" ? args.splice(0, 3).slice(1).map(Number) : undefined;
if (migrate) args.push("", String(migrate[0]));
const [text = "", chatId = "-4221464926", userId = "1372260897"] = args;
const workerUrl = process.env.WORKER_URL || "http://localhost:8787";
const id = editId ?? ownId ?? Math.floor(Math.random() * 1e9);

const isCommand = text.startsWith("/");
const update = {
  update_id: Date.now(), // increasing, like on Telegram
  [editId ? "edited_message" : "message"]: {
    message_id: id,
    date: Math.floor(Date.now() / 1000),
    chat: { id: Number(chatId), type: Number(chatId) < 0 ? "group" : "private", title: "Local test" },
    ...(editId ? { edit_date: Math.floor(Date.now() / 1000) } : {}),
    ...(replyTo ? { reply_to_message: { message_id: replyTo, date: 1, chat: { id: Number(chatId), type: "group", title: "Local test" } } } : {}),
    from: { id: Number(userId), is_bot: false, first_name: "Local", last_name: "Tester" },
    ...(migrate ? { migrate_to_chat_id: migrate[1] } : voicePath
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
