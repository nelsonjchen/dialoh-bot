// POST a fake Telegram text-message update to the local worker.
// Usage: node scripts/send-update.mjs "<text>" [chatId] [userId]
// userId (or chatId for groups) must be whitelisted in WHITELISTED_USERS / WHITELISTED_GROUPS.
const [text, chatId = "-4221464926", userId = "1981626205"] = process.argv.slice(2);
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
    text,
    ...(isCommand ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] } : {}),
  },
};

const res = await fetch(workerUrl, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(update),
});
console.log(res.status, await res.text());
