// ==UserScript==
// @name         WhatsApp Web Backup: phase 0 test
// @namespace    whatsapp-web-exporter
// @version      0.1.0
// @description  Checks that WA-JS can list chats, load older messages and decrypt media. Read-only.
// @match        https://web.whatsapp.com/*
// @require      https://cdn.jsdelivr.net/npm/@wppconnect/wa-js@4.8.6/dist/wppconnect-wa.js
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/* global WPP */
(function () {
  'use strict';

  const log = (...args) => console.log('[wa-backup-test]', ...args);

  // Results are kept on window so a person (or a test driver) can read them from the console.
  const results = (window.__waBackupTest = { ready: false, steps: {} });

  async function run({ chatId, sampleCount = 200 } = {}) {
    const steps = (results.steps = {});

    // 1. List chats.
    const chats = await WPP.chat.list({ ignoreGroupMetadata: true });
    steps.list = { ok: chats.length > 0, count: chats.length };
    log('chats:', chats.length);

    // 2. Load older messages for one chat (the given one, or the most recent with history).
    const chat = chatId ? chats.find((c) => c.id._serialized === chatId) : chats[0];
    if (!chat) throw new Error('no chat to test');
    const inMemoryBefore = chat.msgs.length;
    const msgs = await WPP.chat.getMessages(chat.id._serialized, { count: sampleCount });
    steps.history = {
      ok: msgs.length > 0,
      inMemoryBefore,
      loaded: msgs.length,
      oldest: msgs.length ? new Date(msgs[0].t * 1000).toISOString() : null,
      newest: msgs.length ? new Date(msgs.at(-1).t * 1000).toISOString() : null,
    };
    log('history:', steps.history);

    // 3. Download and decrypt one image from that chat (or any chat in the first 10).
    let image = msgs.find((m) => m.type === 'image');
    if (!image) {
      for (const c of chats.slice(0, 10)) {
        const found = await WPP.chat.getMessages(c.id._serialized, { count: 50, media: 'image' });
        if (found.length) { image = found.at(-1); break; }
      }
    }
    if (!image) {
      steps.media = { ok: false, reason: 'no image message found in the first 10 chats' };
    } else {
      try {
        const blob = await WPP.chat.downloadMedia(image.id._serialized);
        const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
        const isJpegOrPng = (head[0] === 0xff && head[1] === 0xd8) || (head[0] === 0x89 && head[1] === 0x50);
        steps.media = { ok: blob instanceof Blob && blob.size > 0 && isJpegOrPng, type: blob.type, size: blob.size, isJpegOrPng };
      } catch (error) {
        steps.media = { ok: false, error: String(error?.message || error?.code || error) };
      }
    }
    log('media:', steps.media);

    results.passed = Object.values(steps).every((s) => s.ok);
    log(results.passed ? 'ALL PASSED' : 'SOME FAILED', steps);
    return steps;
  }

  results.run = run;
  WPP.loader.onReady(() => {
    results.ready = true;
    log('WA-JS ready, version', WPP.version, '- run window.__waBackupTest.run()');
  });
})();
