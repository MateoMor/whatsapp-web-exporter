# WhatsApp Web Backup

A Tampermonkey userscript that backs up your WhatsApp Web chats as JSON plus media files, one ZIP per chat.
It only reads: it never sends messages, read receipts or typing status.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) (or Violentmonkey; use only one of them).
2. Open `src/backup.user.js` from this repo in the browser (raw file URL, or serve the folder locally:
   `python3 -m http.server 8765` then open `http://127.0.0.1:8765/src/backup.user.js`), and click **Install**.
3. Open https://web.whatsapp.com. A green **Backup** button appears at the bottom right.

## Use

1. Click **Backup** and choose:
   - **Media**: also download photos, voice notes, videos, documents and stickers.
   - **Only new since last backup**: save only messages newer than the last backup of each chat.
2. Click **Back up all** for every chat, or tick some chats and click **Back up selected**.
   Keep the tab open; **Stop** ends the run at once (the chat in progress is saved next time).
3. Chrome may ask once to allow multiple downloads from web.whatsapp.com: allow it.

A first full backup with media can take hours: the script paces itself like a person (1–3 s between
files, a 30–90 s break every 20–40 files, a 2–3 min slowdown after 5 failures in a row). Chats with
nothing new are skipped at once. Later runs with **Only new** are quick.

Each chat becomes `whatsapp-backup-<date>_<chat>.zip` (split into `_part-N` above 500 MB of media).
A run also writes `whatsapp-backup-<date>_chats.zip` with an index (`chats.json`).

```
<chat>/
  messages.json
  media/2026-12-19_image_A539852F4B69.jpg
  media/2026-12-19_ptt_A55CB6BFD32F.ogg
```

The panel's top line shows WhatsApp's state: green "connected and synced", amber "syncing", red when
WhatsApp reports a block or conflict. A backup waits until WhatsApp is synced before it starts, pauses if
the connection drops mid-run, and cancels if WhatsApp reports a block.

`messages.json` holds `chat`, `exportedAt`, `incremental`, `after` (the last message of the previous backup),
`historyFrom` (the oldest message WhatsApp Web had for the chat when it was first backed up) and
`messages`, oldest first. `chats.json` lists each chat with its `historyFrom` and `newest` dates. Each message has `id`, `t` (Unix seconds), `time`, `fromMe`, `sender`,
`senderName`, `type`, and when present `text`, `caption`, `replyTo`, `forwarded`, `edited`, `deleted`,
`vcard`, `poll`, location, and `media` (`mimetype`, `filename`, `size`, `duration`, `file`).
Media that WhatsApp no longer has is marked `"missing": true`.

## Limits

- Only the history WhatsApp Web has synced is available (in testing, about 4–5 months back).
- A backup cannot be restored into WhatsApp; keep WhatsApp's own phone backup on for that.
- Unofficial tool: WhatsApp's terms forbid them, so there is a small risk to the account. The script
  pauses 1–3 s between media files and 1.5–4 s between chats to stay gentle. Stop using it after any
  temporary ban.
- Progress is stored in the page's `localStorage` (`wa-backup:state:v1`). Clearing site data makes the
  next run a full backup.

## Development

- `spike/test.user.js`: phase 0 check (list chats, load history, decrypt one image). Don't install it
  next to the main script.
- From the console: `window.__waBackup.backupChat(chat, { download: false })` returns the ZIP in memory.
- WhatsApp Web updates can break WA-JS: bump the `@require` version of `@wppconnect/wa-js`.
