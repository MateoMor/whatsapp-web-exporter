# WhatsApp Web Backup

**Back up your WhatsApp chats, with photos and voice notes, straight from WhatsApp Web.**
One userscript, no server, no phone access: everything stays in your browser and lands in your Downloads folder as ZIPs.

[![Install](https://img.shields.io/badge/Install-userscript-00a884?style=for-the-badge)](https://raw.githubusercontent.com/MateoMor/whatsapp-web-exporter/master/src/backup.user.js)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=for-the-badge)](LICENSE)

<img src="docs/panel.png" alt="The backup panel on WhatsApp Web: a list of chats with checkboxes, media and incremental options, and a backup in progress" width="380">

*The panel during a backup (demo chats).*

## Features

- **Messages and media:** text, replies, contact cards, polls, locations, deleted and edited markers, plus photos, voice notes, videos, documents and stickers, decrypted and saved as real files.
- **Incremental:** later runs save only what is new. Chats with nothing new are skipped at once.
- **Back up all chats** in one click, or pick some.
- **Read-only:** never sends messages, read receipts or typing status. Send functions are blocked while a backup runs.
- **Gentle on your account:** paces downloads like a person (short pauses, longer breaks, slows down after failures).
- **Sync-aware:** waits until WhatsApp Web is synced, pauses if the connection drops, cancels if WhatsApp reports a block.
- **Plain JSON output** you can read, search or import anywhere. One ZIP per chat, split above 500 MB.
- **Matches WhatsApp's light and dark themes.**

## How it compares

| | This script | Other userscripts | Chrome Web Store extensions |
| --- | --- | --- | --- |
| Open source | Yes (MIT) | Some | Mostly no |
| Media files | Yes, decrypted | Rarely | Often paid |
| All chats at once | Yes | Some | Some, often paid |
| Incremental backups | Yes | No | Rarely |
| Data leaves your browser | Never | Never | Depends on the vendor |

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) (or Violentmonkey; use only one of them).
   On recent Chrome versions, open `chrome://extensions`, then Tampermonkey's **Details**, and turn on **Allow User Scripts**.
2. Click **[Install the userscript](https://raw.githubusercontent.com/MateoMor/whatsapp-web-exporter/master/src/backup.user.js)**, then **Install** in Tampermonkey.
3. Open [web.whatsapp.com](https://web.whatsapp.com). A green **Backup** button appears at the bottom right.

Tampermonkey checks this repo for new versions automatically.

## Use

1. Click **Backup**. The top line says whether WhatsApp is **connected and synced**.
2. Choose **Media** (also download files) and **Only new since last backup**.
3. Click **Back up all**, or tick chats and click **Back up selected**. Keep the tab open; **Stop** ends the run at once.
4. Chrome may ask once to allow multiple downloads from web.whatsapp.com: allow it.

A first full backup with media can take hours: the script waits 1–3 s between files, takes a 30–90 s break every 20–40 files, and slows down for 2–3 min after 5 failures in a row. Text-only backups are fast, because messages are read from the browser's local database.

## Output

Each chat becomes `whatsapp-backup-<date>_<chat>.zip`. A run also writes `whatsapp-backup-<date>_chats.zip` with an index.

```
<chat>/
  messages.json
  media/2026-12-19_image_A539852F4B69.jpg
  media/2026-12-19_ptt_A55CB6BFD32F.ogg
```

`messages.json`:

```json
{
  "chat": { "id": "123456789@c.us", "title": "Ana", "isGroup": false },
  "exportedAt": "2026-12-20T18:00:00.000Z",
  "incremental": false,
  "after": null,
  "historyFrom": "2026-08-04",
  "parts": 1,
  "messages": [
    { "id": "false_123456789@c.us_3EB0...", "t": 1797710000, "time": "2026-12-19T19:53:20.000Z",
      "fromMe": false, "sender": "123456789@c.us", "senderName": "Ana", "type": "chat", "text": "See you at 8!" },
    { "id": "true_123456789@c.us_A539...", "t": 1797710100, "time": "2026-12-19T19:55:00.000Z",
      "fromMe": true, "sender": "987654321@c.us", "senderName": "me", "type": "image", "caption": "Here",
      "media": { "mimetype": "image/jpeg", "filename": null, "size": 124208, "file": "media/2026-12-19_image_A539852F4B69.jpg" } }
  ]
}
```

Messages are oldest first. Optional fields: `text`, `caption`, `replyTo`, `forwarded`, `edited`, `deleted`, `vcard`, `poll`, location, and `media`.
Media WhatsApp no longer has is marked `"missing": true`. `chats.json` lists each chat with its `historyFrom` and `newest` dates.

## Limits

- **History:** only what WhatsApp Web has synced from your phone, often a few months. New messages keep arriving, so regular backups build a longer archive over time.
- **Not restorable:** a backup can't be loaded back into WhatsApp. Keep WhatsApp's own phone backup on for that.
- **Unofficial tool:** WhatsApp's terms forbid unofficial tools, so there is a small risk to your account. Bans mostly target sending and spam, and this script never sends anything, but the risk is not zero. Stop using it after any warning or temporary ban.
- **WhatsApp updates** can break it until [WA-JS](https://github.com/wppconnect-team/wa-js) catches up. Please [open an issue](https://github.com/MateoMor/whatsapp-web-exporter/issues/new/choose).
- Progress lives in the page's `localStorage` (`wa-backup:state:v1`), per browser profile. Clearing site data makes the next run a full backup.

## Development

- `docs/demo.html`: the panel with made-up chats, no WhatsApp needed. Serve the repo (`python3 -m http.server 8765`) and open `http://127.0.0.1:8765/docs/demo.html` (add `?running` for a run in progress).
- From the console on WhatsApp Web: `window.__waBackup.backupChat(chat, { download: false })` returns the ZIP in memory.
- Built on [WA-JS](https://github.com/wppconnect-team/wa-js) and [JSZip](https://stuk.github.io/jszip/).

## License

[MIT](LICENSE)
