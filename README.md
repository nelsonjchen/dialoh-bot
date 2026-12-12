# Dialoh Bot

Serverless [grammy.js](https://grammy.dev/) bot to help me converse with Ukrainian-speaking friends.

Whitelisted to only respond to messages from a specific list of users.

Runs on Cloudflare Workers to take advantage of their reliable and scalable infrastructure.

Idea is to use the conversational data model to better translate *conversations* and not just phrases.

## Usage

Talk to DialohBot on Telegram. You can invite and/or kick the bot into a group chat, and it will respond to messages from the users in the whitelist to translate.

Commands:

* `/setLanguages <language>` - Set the language of the bot to the conversations inside. Make sure to include English if there's English!
* `/clearHistory` - Reset the conversation history in the bot. Sometimes the bot gets stuck or goes wild and needs a reset.
* `/whoami` - Shows your Telegram user ID and the chat ID (open to everyone, for whitelisting).
* `/allowGroup` / `/disallowGroup` - Admins only (`ADMIN_USERS` in `wrangler.toml`): run inside a group to turn translation on or off for everyone in it, no redeploy needed. The flag survives `/forceReset`.
* `/listGroups` - Admins only: lists groups allowed with `/allowGroup` (title, who, when) plus the ones in `WHITELISTED_GROUPS`.

Only whitelisted users (`WHITELISTED_USERS`), admins, and allowed groups (`WHITELISTED_GROUPS` or blessed with `/allowGroup`) get translations or can use the commands above.

## Deployment

Requires a Workers Paid plan to run on Cloudflare Workers. Once it's there though, it's pretty infinitely scalable.

Requires an OpenRouter OpenAI API compatible API base URL and API key to be set in the environment variables.
Uses whatever the best model is currently available.

Voice messages are transcribed with OpenAI `gpt-transcribe` (same API key), posted as a 🎙️ reply, then translated.

## Local testing

No Telegram needed:

* `pnpm test` - unit tests for the echo filter and formatting.
* `node --experimental-strip-types --env-file=.dev.vars scripts/eval.mjs` - runs sample messages (incl. Japanese/Italian/English) through the real prompt against OpenAI and checks no source-language echo.
* End to end, with a fake Telegram API that prints the bot's replies instead of sending them:
  1. `node scripts/fake-telegram.mjs`
  2. `npx wrangler dev --var TELEGRAM_API_ROOT:http://localhost:8788`
  3. `node scripts/send-update.mjs "/setLanguages Japanese, Italian, English"` then `node scripts/send-update.mjs "こんにちは"`
  4. Voice: `node scripts/send-update.mjs --voice ./clip.ogg` (e.g. `say -v Kyoko -o clip.aiff "こんにちは" && ffmpeg -i clip.aiff -c:a libopus clip.ogg`)

The worker logs `Translation usage` (prompt / cached / completion tokens) per request and `Compacted history` when old history is folded into a summary.
