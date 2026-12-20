// ==UserScript==
// @name         WhatsApp Web Backup
// @namespace    whatsapp-web-exporter
// @version      0.3.0
// @description  Backs up WhatsApp Web chats as JSON plus media, one ZIP per chat. Read-only, incremental.
// @author       MateoMor
// @license      MIT
// @homepageURL  https://github.com/MateoMor/whatsapp-web-exporter
// @supportURL   https://github.com/MateoMor/whatsapp-web-exporter/issues
// @updateURL    https://raw.githubusercontent.com/MateoMor/whatsapp-web-exporter/master/src/backup.user.js
// @downloadURL  https://raw.githubusercontent.com/MateoMor/whatsapp-web-exporter/master/src/backup.user.js
// @match        https://web.whatsapp.com/*
// @require      https://cdn.jsdelivr.net/npm/@wppconnect/wa-js@4.8.6/dist/wppconnect-wa.js
// @require      https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/* global WPP, JSZip */
(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------
  const CONFIG = {
    mediaPauseMs: [1000, 3000], // random pause between media downloads
    chatPauseMs: [1500, 4000], // random pause between chats that had something new
    breakEvery: [20, 40], // after this many media downloads (random in range) take a longer break...
    breakMs: [30_000, 90_000], // ...of this long, like someone looking through a gallery
    failStreak: 5, // after this many media failures in a row...
    failBackoffMs: [120_000, 180_000], // ...slow down for this long before going on
    partLimitBytes: 500 * 1024 * 1024, // start a new ZIP part above this much media
    stateKey: 'wa-backup:state:v1',
  };

  const log = (...args) => console.log('[wa-backup]', ...args);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const between = ([min, max]) => min + Math.random() * (max - min);
  const pause = (range) => sleep(between(range));
  const today = () => new Date().toISOString().slice(0, 10);
  const isoDate = (t) => (Number.isFinite(t) ? new Date(t * 1000).toISOString().slice(0, 10) : null);

  // ---------------------------------------------------------------------------
  // Saved state: the newest message saved for each chat, so later runs are incremental.
  // ---------------------------------------------------------------------------
  const state = {
    load() {
      try { return JSON.parse(localStorage.getItem(CONFIG.stateKey)) || { chats: {} }; } catch { return { chats: {} }; }
    },
    save(value) { localStorage.setItem(CONFIG.stateKey, JSON.stringify(value)); },
    markChat(chatId, newest, oldest) {
      const value = state.load();
      const before = value.chats[chatId];
      // firstT: the oldest message ever backed up for this chat, kept across incremental runs.
      const firstT = Math.min(before?.firstT ?? Infinity, oldest?.t ?? Infinity);
      value.chats[chatId] = { lastMsgId: newest.id, lastT: newest.t, firstT: Number.isFinite(firstT) ? firstT : null, savedAt: new Date().toISOString() };
      value.lastRun = new Date().toISOString();
      state.save(value);
    },
    reset() { localStorage.removeItem(CONFIG.stateKey); },
  };

  // ---------------------------------------------------------------------------
  // Safety: while a backup runs, refuse every WA-JS call that sends something.
  // ---------------------------------------------------------------------------
  const SENDING = /^(send|mark|forward|delete|archive|pin|mute|clear|star|react|edit|set|create|join|leave|block)/i;
  let guardInstalled = false;
  function installSendGuard() {
    if (guardInstalled) return;
    guardInstalled = true;
    for (const ns of ['chat', 'status', 'group', 'contact', 'privacy', 'profile', 'newsletter']) {
      const target = WPP[ns];
      if (!target) continue;
      for (const name of Object.keys(target)) {
        if (!SENDING.test(name) || typeof target[name] !== 'function') continue;
        const original = target[name];
        // WA-JS exports are configurable getters, so they are redefined rather than assigned.
        try {
          Object.defineProperty(target, name, {
            configurable: true,
            enumerable: true,
            writable: true,
            value: function (...args) {
              if (job.running) throw new Error(`wa-backup: blocked WPP.${ns}.${name} during backup`);
              return original.apply(this, args);
            },
          });
        } catch (error) { log(`could not guard WPP.${ns}.${name}`, error); }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Reading WhatsApp's data
  // ---------------------------------------------------------------------------
  const wid = (value) => (value && (value._serialized || String(value))) || null;

  function isBackupChat(chat) {
    const server = chat.id?.server;
    return server !== 'broadcast' && server !== 'newsletter' && chat.id?.user !== 'status';
  }

  function chatTitle(chat) {
    return chat.formattedTitle || chat.name || chat.contact?.name || chat.contact?.pushname || chat.id?.user || 'chat';
  }

  function contactName(id) {
    try {
      const contact = WPP.whatsapp.ContactStore.get(id);
      return contact?.name || contact?.pushname || contact?.verifiedName || null;
    } catch { return null; }
  }

  async function listChats() {
    const chats = await WPP.chat.list({ ignoreGroupMetadata: true });
    return chats.filter(isBackupChat).map((chat) => ({
      id: wid(chat.id),
      title: chatTitle(chat),
      isGroup: !!chat.isGroup,
      archived: !!chat.archive,
      lastT: chat.t || 0,
    }));
  }

  /** Loads all messages of a chat, or only those after `afterId`, oldest first. */
  async function loadMessages(chatId, afterId) {
    const options = afterId ? { id: afterId, direction: 'after', count: -1 } : { count: -1 };
    const msgs = await WPP.chat.getMessages(chatId, options);
    const seen = new Set();
    return msgs
      .filter((m) => m && m.id && !seen.has(wid(m.id)) && seen.add(wid(m.id)) && wid(m.id) !== afterId)
      .sort((a, b) => (a.t || 0) - (b.t || 0));
  }

  const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'ptt', 'document', 'sticker', 'gif', 'ptv']);
  const EXT = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
    'video/mp4': 'mp4', 'video/3gpp': '3gp', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
    'audio/aac': 'aac', 'application/pdf': 'pdf',
  };

  const hasMedia = (m) => MEDIA_TYPES.has(m.type);

  function mediaFileName(m) {
    const date = new Date((m.t || 0) * 1000).toISOString().slice(0, 10);
    const short = wid(m.id).split('_').pop().slice(0, 12);
    const fromName = m.filename && /\.[a-z0-9]{1,5}$/i.test(m.filename) ? m.filename.split('.').pop() : null;
    const mime = (m.mimetype || '').split(';')[0];
    const ext = fromName || EXT[mime] || mime.split('/')[1] || 'bin';
    return `media/${date}_${m.type}_${short}.${ext}`.replace(/[^\w./-]/g, '_');
  }

  /** A plain JSON copy of a message. Never copies `body` of media messages: it holds a thumbnail. */
  function serialize(m) {
    const id = wid(m.id);
    const sender = wid(m.author) || wid(m.from);
    const out = {
      id,
      t: m.t,
      time: m.t ? new Date(m.t * 1000).toISOString() : null,
      fromMe: !!m.id?.fromMe,
      sender,
      senderName: m.id?.fromMe ? 'me' : contactName(sender) || m.notifyName || null,
      type: m.type,
    };
    if (m.type === 'chat') out.text = m.body ?? '';
    if (m.caption) out.caption = m.caption;
    if (m.quotedStanzaID) out.replyTo = m.quotedStanzaID;
    if (m.isForwarded) out.forwarded = true;
    if (m.star) out.starred = true;
    if (m.isEdited || m.latestEditMsgKey) out.edited = true;
    if (m.type === 'revoked') out.deleted = true;
    if (m.type === 'location') Object.assign(out, { lat: m.lat, lng: m.lng, loc: m.loc || undefined });
    if (m.type === 'vcard' || m.type === 'multi_vcard') out.vcard = m.body ?? m.vcardList;
    if (m.type === 'poll_creation') out.poll = { name: m.pollName, options: (m.pollOptions || []).map((o) => o.name) };
    if (hasMedia(m)) {
      out.media = {
        mimetype: m.mimetype || null,
        filename: m.filename || null,
        size: m.size || null,
        duration: m.duration ? Number(m.duration) : undefined,
        file: mediaFileName(m),
      };
    }
    if (!out.text && !out.caption && !out.media && !out.vcard && !out.poll && m.type !== 'chat' && typeof m.body === 'string' && !hasMedia(m)) {
      out.text = m.body; // system and other text-like messages
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Writing ZIPs
  // ---------------------------------------------------------------------------
  const safeName = (s) => (s || 'chat').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'chat';

  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async function finishZip(zip, name, { download }) {
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    if (download) downloadBlob(blob, name);
    return { name, size: blob.size, blob: download ? undefined : blob };
  }

  // ---------------------------------------------------------------------------
  // One chat's backup
  // ---------------------------------------------------------------------------
  const job = { running: false, stop: false };

  /** Waits `ms`, waking early when the person presses Stop, with a countdown in the status. */
  async function wait(ms, label, onProgress) {
    const end = Date.now() + ms;
    while (!job.stop && Date.now() < end) {
      if (label) onProgress(`${label} (${Math.ceil((end - Date.now()) / 1000)} s)`);
      await sleep(Math.min(1000, end - Date.now()));
    }
  }

  /** Paces media downloads like a person: short pauses, longer breaks, slowing down after failures. */
  const pacer = {
    failures: 0,
    sinceBreak: 0,
    nextBreak: 0,
    reset() { Object.assign(pacer, { failures: 0, sinceBreak: 0, nextBreak: Math.round(between(CONFIG.breakEvery)) }); },
    async afterDownload(onProgress) {
      pacer.sinceBreak++;
      if (pacer.failures >= CONFIG.failStreak) {
        pacer.failures = 0;
        await wait(between(CONFIG.failBackoffMs), 'Several downloads failed in a row, slowing down', onProgress);
      } else if (pacer.sinceBreak >= pacer.nextBreak) {
        pacer.sinceBreak = 0;
        pacer.nextBreak = Math.round(between(CONFIG.breakEvery));
        await wait(between(CONFIG.breakMs), 'Taking a short break', onProgress);
      } else {
        await pause(CONFIG.mediaPauseMs);
      }
    },
  };

  async function backupChat(chat, { media = true, incremental = true, download = true, onProgress = () => {} } = {}) {
    const saved = incremental ? state.load().chats[chat.id] : null;
    const msgs = await loadMessages(chat.id, saved?.lastMsgId);
    const stats = { chat: chat.title, messages: msgs.length, media: 0, missing: 0, parts: [] };
    if (!msgs.length) return stats;

    const folder = safeName(chat.title);
    const base = `whatsapp-backup-${today()}_${folder}`;
    const messages = msgs.map(serialize);
    let part = 1;
    let partBytes = 0;
    let zip = new JSZip();

    if (media) {
      const withMedia = msgs.filter(hasMedia);
      for (let i = 0; i < withMedia.length; i++) {
        if (job.stop) throw new Error('stopped');
        const m = withMedia[i];
        const entry = messages.find((x) => x.id === wid(m.id));
        onProgress(`Media ${i + 1}/${withMedia.length}`);
        try {
          const blob = await WPP.chat.downloadMedia(wid(m.id));
          if (!(blob instanceof Blob) || !blob.size) throw new Error('empty');
          pacer.failures = 0;
          if (partBytes + blob.size > CONFIG.partLimitBytes && partBytes > 0) {
            stats.parts.push(await finishZip(zip, `${base}_part-${part}.zip`, { download }));
            zip = new JSZip();
            part++;
            partBytes = 0;
          }
          zip.file(`${folder}/${entry.media.file}`, blob);
          partBytes += blob.size;
          stats.media++;
        } catch (error) {
          entry.media.missing = true;
          entry.media.error = String(error?.message || error?.code || error);
          stats.missing++;
          pacer.failures++;
        }
        await pacer.afterDownload(onProgress);
      }
      if (stats.missing) log(`${chat.title}: ${stats.missing} media missing`);
    }

    // The messages JSON lives in the last part, so it carries every "missing" mark.
    zip.file(`${folder}/messages.json`, JSON.stringify({
      chat: { id: chat.id, title: chat.title, isGroup: chat.isGroup },
      exportedAt: new Date().toISOString(),
      incremental: !!saved,
      after: saved?.lastMsgId || null,
      // The oldest message WhatsApp Web had for this chat when it was first backed up.
      historyFrom: isoDate(Math.min(saved?.firstT ?? Infinity, messages[0].t)),
      parts: part,
      messages,
    }, null, 2));
    stats.parts.push(await finishZip(zip, part > 1 ? `${base}_part-${part}.zip` : `${base}.zip`, { download }));

    const newest = messages.at(-1);
    stats.oldestT = messages[0].t;
    stats.newestT = newest.t;
    if (download) state.markChat(chat.id, newest, messages[0]);
    stats.historyFromT = state.load().chats[chat.id]?.firstT ?? stats.oldestT;
    return stats;
  }

  // ---------------------------------------------------------------------------
  // WhatsApp's connection and sync state
  // ---------------------------------------------------------------------------
  /** WhatsApp's stream: mode MAIN with info NORMAL means connected with nothing left to sync. */
  function syncState() {
    try {
      const data = WPP.conn.getStreamData?.() || {};
      const mode = data.mode || 'UNKNOWN';
      const info = data.info || '';
      const blocked = /TOS_BLOCK|PROXYBLOCK|CONFLICT|DEPRECATED/.test(mode);
      const ready = mode === 'MAIN' && (!info || info === 'NORMAL') && WPP.conn.isMainReady?.() !== false;
      return { ready, blocked, mode, info };
    } catch {
      return { ready: false, blocked: false, mode: 'UNKNOWN', info: '' };
    }
  }

  function describeSync(s) {
    if (s.ready) return 'WhatsApp: connected and synced';
    if (s.blocked) return `WhatsApp: ${s.mode}. Do not run a backup now`;
    return `WhatsApp: syncing (${s.mode}${s.info ? ` / ${s.info}` : ''})`;
  }

  /** Waits until WhatsApp is connected and synced, so a backup never saves half-synced history. */
  async function waitForSync(onProgress) {
    const began = Date.now();
    for (let s = syncState(); !s.ready && !job.stop; s = syncState()) {
      if (s.blocked) throw new Error(`WhatsApp reports ${s.mode}; backup cancelled`);
      onProgress(`Waiting for WhatsApp to finish syncing (${s.mode}${s.info ? ` / ${s.info}` : ''}, ${Math.round((Date.now() - began) / 1000)} s)...`);
      await sleep(2000);
    }
  }

  // ---------------------------------------------------------------------------
  // A whole run
  // ---------------------------------------------------------------------------
  async function backup(chats, options = {}, onProgress = () => {}) {
    if (job.running) throw new Error('a backup is already running');
    installSendGuard();
    Object.assign(job, { running: true, stop: false });
    pacer.reset();
    const report = { chats: 0, messages: 0, media: 0, missing: 0, skipped: 0, errors: [], historyFrom: null };
    const began = Date.now();
    try {
      await waitForSync(onProgress);
      const index = [];
      for (let i = 0; i < chats.length; i++) {
        if (job.stop) break;
        const chat = chats[i];
        const progress = (detail) => onProgress(
          `Chat ${i + 1} of ${chats.length}: ${chat.title}\n${detail}\n` +
          `So far: ${report.messages} messages, ${report.media} media, ${report.chats} chats saved, ` +
          `${report.skipped} unchanged · ${Math.round((Date.now() - began) / 60000)} min`);
        try {
          // A connection drop mid-run pauses the backup instead of saving partial history.
          await waitForSync(progress);
          if (job.stop) break;
          progress('Loading messages...');
          const stats = await backupChat(chat, { ...options, onProgress: progress });
          if (!stats.messages) { report.skipped++; continue; }
          report.chats++;
          report.messages += stats.messages;
          report.media += stats.media;
          report.missing += stats.missing;
          const historyFrom = isoDate(stats.historyFromT);
          if (historyFrom && (!report.historyFrom || historyFrom < report.historyFrom)) report.historyFrom = historyFrom;
          index.push({
            id: chat.id, title: chat.title, historyFrom, newest: isoDate(stats.newestT),
            messages: stats.messages, media: stats.media, missing: stats.missing, files: stats.parts.map((p) => p.name),
          });
        } catch (error) {
          if (job.stop) break;
          if (syncState().blocked) { report.cancelled = String(error?.message || error); break; }
          report.errors.push({ chat: chat.title, error: String(error?.message || error) });
          log('chat failed', chat.title, error);
        }
        await wait(between(CONFIG.chatPauseMs), null, progress);
      }
      if (index.length && options.download !== false) {
        const zip = new JSZip();
        zip.file('chats.json', JSON.stringify({ exportedAt: new Date().toISOString(), historyFrom: report.historyFrom, chats: index }, null, 2));
        await finishZip(zip, `whatsapp-backup-${today()}_chats.zip`, { download: true });
      }
      report.stopped = job.stop;
      return report;
    } finally {
      job.running = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Panel
  // ---------------------------------------------------------------------------
  // WhatsApp's own palette; body.dark is WhatsApp's dark theme.
  const css = `
    #wab-panel,#wab-btn{--wab-bg:#fff;--wab-fg:#111b21;--wab-muted:#667781;--wab-line:#e9edef;--wab-field:#f0f2f5;--wab-accent:#00a884;--wab-hover:#f5f6f6}
    body.dark #wab-panel,body.dark #wab-btn{--wab-bg:#222e35;--wab-fg:#e9edef;--wab-muted:#8696a0;--wab-line:#313d45;--wab-field:#2a3942;--wab-hover:#2a3942}
    #wab-panel *{box-sizing:border-box;font-family:inherit}
    #wab-btn{position:fixed;right:16px;bottom:16px;z-index:99999;background:var(--wab-accent);color:#fff;border:0;border-radius:20px;padding:10px 18px;font:600 14px system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 8px #0004}
    #wab-panel{position:fixed;right:16px;bottom:68px;z-index:99999;width:390px;height:min(600px,calc(100vh - 96px));display:none;flex-direction:column;overflow:hidden;background:var(--wab-bg);color:var(--wab-fg);border-radius:12px;box-shadow:0 6px 28px #0006;font:14px/1.35 system-ui,sans-serif}
    #wab-panel.open{display:flex}
    #wab-panel>*{flex-shrink:0}
    #wab-head{display:flex;align-items:baseline;justify-content:space-between;padding:14px 16px 10px;font-weight:600;font-size:15px}
    #wab-head small{font-weight:400;font-size:12px;color:var(--wab-muted)}
    #wab-sync{display:flex;align-items:center;gap:8px;padding:0 16px 10px;font-size:12px;color:var(--wab-muted)}
    #wab-sync i{width:8px;height:8px;border-radius:50%;background:#f0b429;flex-shrink:0}
    #wab-sync.ok i{background:var(--wab-accent)}
    #wab-sync.bad i{background:#ea4335}
    #wab-panel .row{display:flex;gap:12px;align-items:center;padding:8px 16px}
    #wab-panel .row.line{border-top:1px solid var(--wab-line)}
    #wab-panel label{display:flex;gap:6px;align-items:center;cursor:pointer;white-space:nowrap}
    #wab-panel input[type=checkbox]{accent-color:var(--wab-accent);width:15px;height:15px;margin:0}
    #wab-panel input[type=search]{flex:1;min-width:0;padding:7px 10px;border:0;border-radius:8px;background:var(--wab-field);color:var(--wab-fg);font-size:14px;outline:none}
    #wab-list{flex:1 1 auto;min-height:0;overflow-y:auto;border-top:1px solid var(--wab-line);padding:4px 0}
    #wab-list label{padding:6px 16px;gap:10px}
    #wab-list label:hover{background:var(--wab-hover)}
    #wab-list .name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
    #wab-list small{color:var(--wab-muted);font-size:12px}
    #wab-panel button{padding:7px 14px;border-radius:18px;border:1px solid var(--wab-accent);background:var(--wab-accent);color:#fff;font-size:13px;white-space:nowrap;font-weight:600;cursor:pointer}
    #wab-panel button.secondary{background:transparent;color:var(--wab-accent)}
    #wab-panel button:disabled{opacity:.45;cursor:default}
    #wab-status{padding:10px 16px 14px;border-top:1px solid var(--wab-line);color:var(--wab-muted);font-size:13px;white-space:pre-wrap;max-height:110px;overflow-y:auto}
  `;

  function el(tag, { dataset, ...props } = {}, children = []) {
    const node = Object.assign(document.createElement(tag), props);
    if (dataset) Object.assign(node.dataset, dataset);
    for (const child of [].concat(children)) node.append(child);
    return node;
  }

  function buildPanel() {
    document.head.append(el('style', { textContent: css }));
    const status = el('div', { id: 'wab-status', textContent: 'Ready.' });
    const list = el('div', { id: 'wab-list' });
    const search = el('input', { type: 'search', placeholder: 'Filter chats' });
    const all = el('input', { type: 'checkbox' });
    const media = el('input', { type: 'checkbox', checked: true });
    const incremental = el('input', { type: 'checkbox', checked: true });
    const start = el('button', { textContent: 'Back up selected', className: 'secondary' });
    const everything = el('button', { textContent: 'Back up all', title: 'Back up every chat' });
    const stop = el('button', { textContent: 'Stop', className: 'secondary', disabled: true });
    const count = el('small', { textContent: '' });
    const syncText = el('span', { textContent: 'WhatsApp: checking...' });
    const sync = el('div', { id: 'wab-sync' }, [el('i'), syncText]);
    const panel = el('div', { id: 'wab-panel' }, [
      el('div', { id: 'wab-head' }, ['WhatsApp Web Backup', count]),
      sync,
      el('div', { className: 'row' }, [search, el('label', {}, [all, 'All'])]),
      list,
      el('div', { className: 'row line' }, [
        el('label', {}, [media, 'Media']),
        el('label', {}, [incremental, 'Only new since last backup']),
      ]),
      el('div', { className: 'row' }, [everything, start, stop]),
      status,
    ]);
    const button = el('button', { id: 'wab-btn', textContent: 'Backup' });
    document.body.append(panel, button);

    let chats = [];
    const setStatus = (text) => { status.textContent = text; };
    const boxes = () => [...list.querySelectorAll('input[type=checkbox]')];
    const updateCount = () => { count.textContent = `${boxes().filter((b) => b.checked).length} of ${chats.length} selected`; };
    list.addEventListener('change', updateCount);
    // Live connection and sync state, checked every 2 s (a local read, no network).
    const showSync = () => {
      const s = syncState();
      sync.className = s.ready ? 'ok' : s.blocked ? 'bad' : '';
      syncText.textContent = describeSync(s);
    };
    showSync();
    setInterval(showSync, 2000);

    async function refresh() {
      setStatus('Loading chats...');
      chats = (await listChats()).sort((a, b) => b.lastT - a.lastT);
      const saved = state.load().chats;
      const checked = new Set(boxes().filter((b) => b.checked).map((b) => b.value));
      list.replaceChildren(...chats.map((c) => el('label', { title: c.title, dataset: { title: c.title.toLowerCase() } }, [
        el('input', { type: 'checkbox', value: c.id, checked: checked.has(c.id) }),
        el('span', { className: 'name', textContent: `${c.title}${c.archived ? ' (archived)' : ''}` }),
        el('small', {
          textContent: saved[c.id] ? `saved ${saved[c.id].savedAt.slice(0, 10)}` : '',
          title: saved[c.id]?.firstT ? `History from ${isoDate(saved[c.id].firstT)}` : '',
        }),
      ])));
      updateCount();
      setStatus(`${chats.length} chats. Pick some and start.`);
    }

    search.addEventListener('input', () => {
      const q = search.value.toLowerCase();
      for (const label of list.children) label.style.display = label.dataset.title.includes(q) ? '' : 'none';
    });
    all.addEventListener('change', () => {
      for (const box of boxes()) if (box.parentElement.style.display !== 'none') box.checked = all.checked;
      updateCount();
    });
    button.addEventListener('click', () => {
      panel.classList.toggle('open');
      if (panel.classList.contains('open') && !chats.length) refresh().catch((e) => setStatus(`Error: ${e.message}`));
    });
    stop.addEventListener('click', () => { job.stop = true; setStatus('Stopping after the current file...'); });
    start.addEventListener('click', () => {
      const ids = new Set(boxes().filter((b) => b.checked).map((b) => b.value));
      const picked = chats.filter((c) => ids.has(c.id));
      if (!picked.length) return setStatus('Pick at least one chat, or use "Back up all".');
      run(picked);
    });
    everything.addEventListener('click', () => run(chats));
    // Closing or reloading the tab mid-run loses the chat in progress, so the browser asks first.
    window.addEventListener('beforeunload', (event) => { if (job.running) event.preventDefault(); });

    async function run(picked) {
      if (!picked.length) return;
      start.disabled = everything.disabled = true;
      stop.disabled = false;
      const began = Date.now();
      try {
        const r = await backup(picked, { media: media.checked, incremental: incremental.checked }, setStatus);
        const mins = ((Date.now() - began) / 60000).toFixed(1);
        setStatus(`${r.cancelled ? `Cancelled: ${r.cancelled}` : r.stopped ? 'Stopped' : 'Done'} in ${mins} min.\n` +
          `Chats saved: ${r.chats}, unchanged: ${r.skipped}\nMessages: ${r.messages}\nMedia saved: ${r.media}, missing: ${r.missing}` +
          (r.historyFrom ? `\nHistory from: ${r.historyFrom} (oldest message WhatsApp Web had)` : '') +
          (r.errors.length ? `\nErrors:\n${r.errors.map((e) => `- ${e.chat}: ${e.error}`).join('\n')}` : ''));
        await refresh().catch(() => {});
      } catch (error) {
        setStatus(`Error: ${error.message}`);
      } finally {
        start.disabled = everything.disabled = false;
        stop.disabled = true;
      }
    }
  }

  // For testing from the console: window.__waBackup.backupChat(chat, { download: false })
  window.__waBackup = { CONFIG, state, listChats, loadMessages, serialize, backupChat, backup, job };

  WPP.loader.onReady(() => {
    log('ready, WA-JS', WPP.version);
    buildPanel();
  });
})();
