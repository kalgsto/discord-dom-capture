// ==UserScript==
// @name         Discord DOM Scroll Capture
// @namespace    https://github.com/kalgsto/discord-dom-capture
// @version      2.0.1
// @description  Captures visible Discord DM and server messages from the live DOM as you scroll (zero API calls, no tokens) and exports AI-ready Markdown or true-to-Discord offline HTML.
// @author       FearTheReaper
// @homepageURL  https://github.com/RealFearTheReaper/discord-dom-capture
// @supportURL   https://github.com/RealFearTheReaper/discord-dom-capture/issues
// @downloadURL  https://raw.githubusercontent.com/RealFearTheReaper/discord-dom-capture/main/discord-dom-capture.user.js
// @updateURL    https://raw.githubusercontent.com/RealFearTheReaper/discord-dom-capture/main/discord-dom-capture.user.js
// @license      MIT
// @match        https://discord.com/channels/*
// @match        https://ptb.discord.com/channels/*
// @match        https://canary.discord.com/channels/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';

    if (window.__discordDomCaptureLoaded) {
        return;
    }
    window.__discordDomCaptureLoaded = true;

    const STORAGE_POS_KEY = 'discord_dom_capture_pos_v2';
    const STORAGE_PREFS_KEY = 'discord_dom_capture_prefs_v1';
    const LEGACY_LINK_CACHE_KEY = 'discord_dom_capture_links_v1';
    const IDB_NAME = 'discord_dom_capture_fs_v1';
    const IDB_VERSION = 2;
    const IDB_STORE = 'handles';
    const IDB_LINKS_STORE = 'link_cache';
    const IDB_DIR_KEY = 'drop_directory';
    const IDB_LINKS_KEY = 'guild_links_v2';
    const MAX_CACHED_GUILDS = 20;
    const MAX_CACHED_CHANNELS_PER_GUILD = 1500;
    const MAX_CACHED_USERS_PER_GUILD = 5000;
    const LINK_HARVEST_INTERVAL_MS = 2500;
    const LINK_SAVE_DEBOUNCE_MS = 1500;
    const SCAN_THROTTLE_MS = 80;

    function loadPrefs() {
        const defaults = {
            redactSecrets: true,
            autoResetAfterDrop: true,
            includeHtmlOnDrop: false
        };
        try {
            const raw = JSON.parse(localStorage.getItem(STORAGE_PREFS_KEY) || 'null');
            if (raw && typeof raw === 'object') {
                if (typeof raw.redactSecrets === 'boolean') defaults.redactSecrets = raw.redactSecrets;
                if (typeof raw.autoResetAfterDrop === 'boolean') defaults.autoResetAfterDrop = raw.autoResetAfterDrop;
                if (typeof raw.includeHtmlOnDrop === 'boolean') defaults.includeHtmlOnDrop = raw.includeHtmlOnDrop;
            }
        } catch {
            // Keep defaults
        }
        return defaults;
    }

    function savePrefs() {
        try {
            localStorage.setItem(STORAGE_PREFS_KEY, JSON.stringify({
                redactSecrets: state.redactSecrets,
                autoResetAfterDrop: state.autoResetAfterDrop,
                includeHtmlOnDrop: state.includeHtmlOnDrop
            }));
        } catch {
            // Ignore storage errors
        }
    }

    const prefs = loadPrefs();

    const state = {
        capturing: false,
        dropping: false,
        redactSecrets: prefs.redactSecrets,
        autoResetAfterDrop: prefs.autoResetAfterDrop,
        includeHtmlOnDrop: prefs.includeHtmlOnDrop,
        menuOpen: false,
        messages: new Map(), // messageId (string snowflake) -> record
        lastCompletedSnapshot: null, // { channelTitle, channelUrl, messages: Map } preserved after Drop auto-reset
        channelUrl: location.href,
        capturedChannelUrl: '',
        channelTitle: '',
        dropDirHandle: null,
        observer: null,
        observedTarget: null,
        scanTimer: null,
        toastTimer: null,
        urlPollTimer: null,
        lastLinkHarvestAt: 0,
        linkSaveTimer: null,
        scannedLiFingerprints: new WeakMap(),
        lastActiveTooltipTarget: null,
        tooltipOpenSince: 0,
        tooltipShowTimer: null
    };

    // In-memory link cache across guilds (persisted asynchronously to IndexedDB, never thrashing localStorage)
    const linkStore = {
        loaded: false,
        loadingPromise: null,
        dirty: false,
        guilds: Object.create(null) // guildId -> { channels: {}, users: {}, updatedAt: number }
    };

    // --- IndexedDB Persistence for Directory Handle & Guild Link Cache ---
    function openHandleDb() {
        return new Promise((resolve, reject) => {
            if (!window.indexedDB) {
                reject(new Error('IndexedDB unavailable'));
                return;
            }
            const req = window.indexedDB.open(IDB_NAME, IDB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(IDB_STORE)) {
                    db.createObjectStore(IDB_STORE);
                }
                if (!db.objectStoreNames.contains(IDB_LINKS_STORE)) {
                    db.createObjectStore(IDB_LINKS_STORE);
                }
            };
            req.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another tab'));
            req.onsuccess = () => {
                const db = req.result;
                db.onversionchange = () => {
                    try { db.close(); } catch { /* ignore */ }
                };
                resolve(db);
            };
            req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
        });
    }

    async function withIdbStore(storeName, mode, fn) {
        const db = await openHandleDb();
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(storeName, mode);
                let resultVal;
                const req = fn(tx.objectStore(storeName));
                if (req && typeof req === 'object' && 'onsuccess' in req) {
                    req.onsuccess = () => { resultVal = req.result; };
                    req.onerror = () => reject(req.error);
                }
                tx.oncomplete = () => resolve(resultVal);
                tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
                tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
            });
        } finally {
            try { db.close(); } catch { /* ignore */ }
        }
    }

    async function loadSavedDropDirHandle() {
        try {
            return (await withIdbStore(IDB_STORE, 'readonly', (s) => s.get(IDB_DIR_KEY))) || null;
        } catch {
            return null;
        }
    }

    async function saveDropDirHandle(handle) {
        try {
            await withIdbStore(IDB_STORE, 'readwrite', (s) => s.put(handle, IDB_DIR_KEY));
        } catch {
            // Non-fatal: handle still works for the current session
        }
    }

    async function clearSavedDropDirHandle() {
        state.dropDirHandle = null;
        try {
            await withIdbStore(IDB_STORE, 'readwrite', (s) => s.delete(IDB_DIR_KEY));
        } catch {
            // Ignore cleanup errors
        }
        updateHud();
    }

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function unescapeHtml(str) {
        return String(str || '')
            .replace(/&#39;/g, "'")
            .replace(/&quot;/g, '"')
            .replace(/&gt;/g, '>')
            .replace(/&lt;/g, '<')
            .replace(/&amp;/g, '&');
    }

    function safeHttpUrl(url) {
        const trimmed = String(url || '').trim();
        if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
            return '';
        }
        return /^https?:\/\//i.test(trimmed) ? trimmed : '';
    }

    function isSafeHttpUrl(url) {
        return Boolean(safeHttpUrl(url));
    }

    function sanitizeCssColor(val) {
        const c = String(val || '').trim();
        if (!c || c.length > 96 || /[;{}\\"'<>()]/.test(c.replace(/\([^()]*\)/g, ''))) {
            return '';
        }
        if (/^#[0-9a-f]{3,8}$/i.test(c)) {
            return c;
        }
        if (/^(?:rgba?|hsla?|oklab|oklch)\(\s*[0-9.+%-]+(?:\s*[,\s]\s*[0-9.+%-]+){2}(?:\s*[,/]\s*[0-9.+%-]+)?\s*\)$/i.test(c)) {
            return c;
        }
        return '';
    }

    function sanitizeCssGradient(val) {
        const g = String(val || '').trim();
        if (!g || g.length > 512) {
            return '';
        }
        if (/[;{}\\"'<>]|url\s*\(|expression\s*\(|@import|var\s*\(|image\s*\(/i.test(g)) {
            return '';
        }
        if (!/^(?:repeating-)?(?:linear|radial|conic)-gradient\([0-9a-zA-Z\s,.%+\-/()]+\)$/.test(g)) {
            return '';
        }
        // Verify balanced parentheses and ensure a single gradient expression (depth hits 0 only at end)
        let depth = 0;
        for (let i = 0; i < g.length; i++) {
            const ch = g[i];
            if (ch === '(') {
                depth++;
            } else if (ch === ')') {
                depth--;
                if (depth < 0 || (depth === 0 && i !== g.length - 1)) {
                    return '';
                }
            }
        }
        if (depth !== 0) {
            return '';
        }
        // Only allow standard CSS color functions inside the gradient arguments
        const innerArgs = g.slice(g.indexOf('(') + 1, -1);
        const fnMatches = innerArgs.match(/[a-zA-Z_-]+\s*\(/g) || [];
        for (const fn of fnMatches) {
            if (!/^(?:rgba?|hsla?|oklab|oklch)\s*\($/i.test(fn)) {
                return '';
            }
        }
        return g;
    }

    function getChannelLabel() {
        const rawTitle = (document.title || '').replace(/^(\(\d+\)\s*)?Discord\s*\|\s*/i, '').trim();
        if (rawTitle) {
            return rawTitle;
        }
        const h1 = document.querySelector('main h1, header h1');
        if (h1 && h1.textContent) {
            return h1.textContent.trim();
        }
        return 'Discord Conversation';
    }

    function toSafeSlug(text) {
        return (text || 'discord')
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 48) || 'discord';
    }

    function stripServerTagNoise(text) {
        if (!text) {
            return '';
        }
        return text
            .replace(/\u00A0/g, ' ')
            .replace(/\u2060/g, '')
            .replace(/\s*\[([^\]]{1,12})\]\s*,?\s*Server Tag:\s*\1(?:\s*\1)?\s*:?/gi, ' ')
            .replace(/\s*Server Tag:\s*[A-Za-z0-9_-]{1,12}\b/gi, ' ')
            .replace(/\s*I['\u2019]m new here,\s*say hi!?\s*/gi, ' ')
            .replace(/\s*\(edited\)\s*[A-Za-z]+,\s+[A-Za-z]+\s+\d{1,2},\s+\d{4}\s+at\s+\d{1,2}:\d{2}\s*[AP]M/gi, ' (edited)')
            .replace(/\s{2,}/g, ' ')
            .trim();
    }

    function canonicalMediaKey(url) {
        if (!url) {
            return '';
        }
        return String(url)
            .split('?')[0]
            .replace(/^https?:\/\/media\.discordapp\.net\//i, 'https://cdn.discordapp.com/')
            .toLowerCase();
    }

    function resolveDiscordUrl(href) {
        if (!href) {
            return '';
        }
        const trimmed = String(href).trim();
        if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
            return '';
        }
        if (trimmed.startsWith('/channels/')) {
            return safeHttpUrl('https://discord.com' + trimmed);
        }
        return safeHttpUrl(trimmed);
    }

    function getChannelBaseUrl(urlOverride) {
        const src = urlOverride || state.capturedChannelUrl || state.channelUrl || location.href || '';
        const m = String(src).match(/^(https:\/\/(?:(?:ptb|canary)\.)?discord\.com\/channels\/(?:@me|\d+)\/\d+)/i);
        return m ? m[1] : '';
    }

    function getCurrentGuildId(urlOverride) {
        const src = urlOverride || state.capturedChannelUrl || state.channelUrl || location.href || '';
        const m = String(src).match(/\/channels\/(\d+|@me)\//i);
        return m ? m[1] : 'global';
    }

    function extractUserIdFromAvatarUrl(url) {
        if (!url) {
            return '';
        }
        const m = String(url).match(/\/(?:avatars|users)\/(\d{15,22})\//);
        return m ? m[1] : '';
    }

    function normalizeChannelKey(name) {
        return String(name || '')
            .replace(/\u2060/g, '')
            .replace(/^#/, '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }

    function getOrCreateGuildCache(guildId) {
        const gid = guildId || getCurrentGuildId();
        let entry = linkStore.guilds[gid];
        if (!entry || typeof entry !== 'object') {
            entry = { channels: Object.create(null), users: Object.create(null), updatedAt: Date.now() };
            linkStore.guilds[gid] = entry;
        } else {
            if (!entry.channels || typeof entry.channels !== 'object') entry.channels = Object.create(null);
            if (!entry.users || typeof entry.users !== 'object') entry.users = Object.create(null);
        }
        return entry;
    }

    function pruneLinkStoreLimits() {
        const gids = Object.keys(linkStore.guilds);
        if (gids.length > MAX_CACHED_GUILDS) {
            gids.sort((a, b) => (linkStore.guilds[b].updatedAt || 0) - (linkStore.guilds[a].updatedAt || 0));
            for (let i = MAX_CACHED_GUILDS; i < gids.length; i++) {
                delete linkStore.guilds[gids[i]];
            }
        }
        for (const gid of Object.keys(linkStore.guilds)) {
            const g = linkStore.guilds[gid];
            const chKeys = Object.keys(g.channels);
            if (chKeys.length > MAX_CACHED_CHANNELS_PER_GUILD) {
                for (let i = 0; i < chKeys.length - MAX_CACHED_CHANNELS_PER_GUILD; i++) {
                    delete g.channels[chKeys[i]];
                }
            }
            const uKeys = Object.keys(g.users);
            if (uKeys.length > MAX_CACHED_USERS_PER_GUILD) {
                for (let i = 0; i < uKeys.length - MAX_CACHED_USERS_PER_GUILD; i++) {
                    delete g.users[uKeys[i]];
                }
            }
        }
    }

    function mergeGuildEntries(rawAll) {
        if (!rawAll || typeof rawAll !== 'object') {
            return;
        }
        for (const [gid, entry] of Object.entries(rawAll)) {
            if (!entry || typeof entry !== 'object') continue;
            const target = getOrCreateGuildCache(gid);
            if (entry.channels && typeof entry.channels === 'object') {
                for (const [k, v] of Object.entries(entry.channels)) {
                    const safe = safeHttpUrl(v);
                    if (k && safe && !target.channels[k]) {
                        target.channels[k] = safe;
                    }
                }
            }
            if (entry.users && typeof entry.users === 'object') {
                for (const [k, v] of Object.entries(entry.users)) {
                    const safe = safeHttpUrl(v);
                    if (k && safe && !target.users[k]) {
                        target.users[k] = safe;
                    }
                }
            }
            if (typeof entry.updatedAt === 'number' && entry.updatedAt > (target.updatedAt || 0)) {
                target.updatedAt = entry.updatedAt;
            }
        }
        pruneLinkStoreLimits();
    }

    function initLinkCache() {
        if (linkStore.loaded) {
            return Promise.resolve();
        }
        if (linkStore.loadingPromise) {
            return linkStore.loadingPromise;
        }
        linkStore.loadingPromise = (async () => {
            // One-time migration off localStorage to avoid competing with Discord's 5 MB origin quota
            let migratedLegacy = false;
            try {
                const legacyRaw = localStorage.getItem(LEGACY_LINK_CACHE_KEY);
                if (legacyRaw) {
                    mergeGuildEntries(JSON.parse(legacyRaw));
                    localStorage.removeItem(LEGACY_LINK_CACHE_KEY);
                    migratedLegacy = true;
                }
            } catch {
                // Ignore legacy storage errors
            }
            try {
                const saved = await withIdbStore(IDB_LINKS_STORE, 'readonly', (s) => s.get(IDB_LINKS_KEY));
                if (saved && typeof saved === 'object') {
                    mergeGuildEntries(saved);
                }
            } catch {
                // Non-fatal: in-memory cache still operates normally
            }
            linkStore.loaded = true;
            if (migratedLegacy) {
                linkStore.dirty = true;
                scheduleLinkCacheFlush();
            }
        })();
        return linkStore.loadingPromise;
    }

    function scheduleLinkCacheFlush() {
        if (!linkStore.dirty) {
            return;
        }
        if (state.linkSaveTimer) {
            return;
        }
        state.linkSaveTimer = window.setTimeout(() => {
            state.linkSaveTimer = null;
            if (!linkStore.dirty) {
                return;
            }
            linkStore.dirty = false;
            pruneLinkStoreLimits();
            const plainCopy = {};
            for (const [gid, g] of Object.entries(linkStore.guilds)) {
                plainCopy[gid] = {
                    channels: Object.assign({}, g.channels),
                    users: Object.assign({}, g.users),
                    updatedAt: g.updatedAt || Date.now()
                };
            }
            withIdbStore(IDB_LINKS_STORE, 'readwrite', (s) => s.put(plainCopy, IDB_LINKS_KEY)).catch(() => {
                // Non-fatal persistence failure
            });
        }, LINK_SAVE_DEBOUNCE_MS);
    }

    function putCachedChannel(cache, rawName, url) {
        const k = normalizeChannelKey(rawName);
        const safe = safeHttpUrl(url);
        if (!k || !safe) {
            return false;
        }
        let changed = false;
        if (cache.channels[k] !== safe) {
            cache.channels[k] = safe;
            changed = true;
        }
        // Also index emoji-stripped alias (e.g. "announcements" for "📢announcements")
        const ascii = k.replace(/^[^\w-]+/, '').trim();
        if (ascii && ascii !== k && !cache.channels[ascii]) {
            cache.channels[ascii] = safe;
            changed = true;
        }
        if (changed) {
            cache.updatedAt = Date.now();
            linkStore.dirty = true;
        }
        return changed;
    }

    function putCachedUser(cache, rawName, userId) {
        const k = String(rawName || '').replace(/^@/, '').trim().toLowerCase();
        if (!k || !userId || !/^\d{15,22}$/.test(userId)) {
            return false;
        }
        const url = 'https://discord.com/users/' + userId;
        if (cache.users[k] !== url) {
            cache.users[k] = url;
            cache.updatedAt = Date.now();
            linkStore.dirty = true;
            return true;
        }
        return false;
    }

    function indexUserFromRecord(rec, guildId) {
        if (!rec || !rec.author || !rec.avatarUrl) {
            return;
        }
        const uid = extractUserIdFromAvatarUrl(rec.avatarUrl);
        if (!uid) {
            return;
        }
        const cache = getOrCreateGuildCache(guildId);
        if (putCachedUser(cache, rec.author, uid)) {
            scheduleLinkCacheFlush();
        }
    }

    function harvestDomLinks(force) {
        const guildId = getCurrentGuildId();
        const cache = getOrCreateGuildCache(guildId);
        const now = Date.now();
        if (!force && (now - state.lastLinkHarvestAt) < LINK_HARVEST_INTERVAL_MS) {
            return cache;
        }
        state.lastLinkHarvestAt = now;
        let changed = false;

        // 1. Always map the currently open channel
        const baseUrl = getChannelBaseUrl();
        if (baseUrl && state.channelTitle) {
            const chPart = String(state.channelTitle).split('|')[0].replace(/^#\s*/, '').trim();
            if (putCachedChannel(cache, chPart, baseUrl)) {
                changed = true;
            }
        }

        // 2. Scan left channel sidebar + thread cards + in-message channel links
        try {
            const dndItems = document.querySelectorAll('[data-dnd-name]');
            for (const item of dndItems) {
                const a = item.tagName === 'A' ? item : item.querySelector('a[href^="/channels/"]');
                const url = a ? resolveDiscordUrl(a.getAttribute('href') || '') : '';
                if (url && putCachedChannel(cache, item.getAttribute('data-dnd-name') || '', url)) {
                    changed = true;
                }
            }
            const chanLinks = document.querySelectorAll('a[data-list-item-id^="channels___"], nav a[href^="/channels/"], main a[href^="/channels/"]');
            for (const a of chanLinks) {
                const url = resolveDiscordUrl(a.getAttribute('href') || '');
                if (!url) {
                    continue;
                }
                const dndParent = a.closest('[data-dnd-name]');
                if (dndParent && putCachedChannel(cache, dndParent.getAttribute('data-dnd-name') || '', url)) {
                    changed = true;
                }
                const nameNode = a.querySelector('[class*="name_"], [class*="channelName"]');
                if (nameNode && putCachedChannel(cache, nameNode.textContent || '', url)) {
                    changed = true;
                }
                const aria = (a.getAttribute('aria-label') || '')
                    .replace(/^(?:\d+\s+unread,\s*|unread,\s*)/i, '')
                    .replace(/\s*\((?:text|voice|forum|announcement|stage|rules)\s+channel\)\s*$/i, '')
                    .trim();
                if (aria && putCachedChannel(cache, aria, url)) {
                    changed = true;
                }
                // In-message channel/thread links (e.g., <a href="/channels/g/c">#channel-name</a>)
                const linkTxt = (a.textContent || '').replace(/\u2060/g, '').trim();
                if (linkTxt && /^https:\/\/(?:(?:ptb|canary)\.)?discord\.com\/channels\/\d+\/\d+$/.test(url) && linkTxt.length <= 64 && !/^https?:\/\//i.test(linkTxt)) {
                    if (putCachedChannel(cache, linkTxt, url)) {
                        changed = true;
                    }
                }
            }
        } catch {
            // Ignore channel sidebar scan errors
        }

        // 3. Scan right-hand member list avatars for user IDs (captured messages are indexed O(1) incrementally)
        try {
            const memberRows = document.querySelectorAll('aside [role="listitem"], [class*="members_"] [class*="member_"]');
            for (const row of memberRows) {
                const img = row.querySelector('img[src*="/avatars/"], img[src*="/users/"]');
                const uid = img ? extractUserIdFromAvatarUrl(img.getAttribute('src') || '') : '';
                if (!uid) {
                    continue;
                }
                const nameEl = row.querySelector('[class*="username"], [class*="name_"] span, [class*="name_"]');
                const name = nameEl ? stripServerTagNoise(nameEl.textContent || '') : '';
                if (name && putCachedUser(cache, name, uid)) {
                    changed = true;
                }
            }
        } catch {
            // Ignore member list scan errors
        }

        if (changed) {
            scheduleLinkCacheFlush();
        }
        return cache;
    }

    function linkifyEscapedText(escapedText) {
        return String(escapedText || '').replace(
            /(https?:\/\/[^\s<>"'&]+(?:&amp;[^\s<>"'&]+)*)/gi,
            (match) => {
                const cleanHref = safeHttpUrl(match.replace(/&amp;/g, '&').replace(/[.,);!?]+$/, ''));
                if (!cleanHref) {
                    return match;
                }
                const trailing = match.slice(cleanHref.replace(/&/g, '&amp;').length);
                return '<a class="dc-link" href="' + escapeHtml(cleanHref) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(cleanHref) + '</a>' + trailing;
            }
        );
    }

    function formatLocal24h(isoString) {
        if (!isoString) {
            return '';
        }
        const dt = new Date(isoString);
        if (Number.isNaN(dt.getTime())) {
            return isoString;
        }
        const pad = (n) => String(n).padStart(2, '0');
        return (
            dt.getFullYear() + '-' +
            pad(dt.getMonth() + 1) + '-' +
            pad(dt.getDate()) + ' ' +
            pad(dt.getHours()) + ':' +
            pad(dt.getMinutes())
        );
    }

    const FMT_DISCORD_TIME = typeof Intl !== 'undefined'
        ? new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' })
        : null;
    const FMT_DISCORD_DATE = typeof Intl !== 'undefined'
        ? new Intl.DateTimeFormat('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' })
        : null;
    const FMT_DATE_DIVIDER = typeof Intl !== 'undefined'
        ? new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
        : null;

    function formatDiscordTime(isoString) {
        if (!isoString) {
            return '';
        }
        const dt = new Date(isoString);
        if (Number.isNaN(dt.getTime())) {
            return isoString;
        }
        return FMT_DISCORD_TIME ? FMT_DISCORD_TIME.format(dt) : dt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    }

    function formatDiscordDateTime(isoString) {
        if (!isoString) {
            return '';
        }
        const dt = new Date(isoString);
        if (Number.isNaN(dt.getTime())) {
            return isoString;
        }
        if (FMT_DISCORD_DATE && FMT_DISCORD_TIME) {
            return FMT_DISCORD_DATE.format(dt) + ' ' + FMT_DISCORD_TIME.format(dt);
        }
        return dt.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' }) +
            ' ' + dt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    }

    function formatDateDivider(isoString) {
        if (!isoString) {
            return '';
        }
        const dt = new Date(isoString);
        if (Number.isNaN(dt.getTime())) {
            return '';
        }
        return FMT_DATE_DIVIDER ? FMT_DATE_DIVIDER.format(dt) : dt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    }

    function ensureAnimatedEmojiUrl(url) {
        const clean = safeHttpUrl(url);
        if (!clean) {
            return '';
        }
        if (/^https:\/\/cdn\.discordapp\.com\/emojis\/\d+\.webp\b/i.test(clean) && !/[?&]animated=true\b/i.test(clean)) {
            return clean + (clean.includes('?') ? '&animated=true' : '?animated=true');
        }
        return clean;
    }

    function isNeutralDefaultColor(colorStr) {
        if (!colorStr) {
            return true;
        }
        const c = colorStr.trim().toLowerCase();
        if (c === 'rgba(0, 0, 0, 0)' || c === 'transparent') {
            return true;
        }
        // Filter neutral grays/blacks/whites across both Discord Dark (Onyx/Ash) and Light themes
        const rgb = c.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/);
        if (rgb) {
            const r = parseFloat(rgb[1]);
            const g = parseFloat(rgb[2]);
            const b = parseFloat(rgb[3]);
            if ((Math.max(r, g, b) - Math.min(r, g, b)) < 12) {
                return true;
            }
        }
        // Discord's modern Onyx/Ash/Light themes use oklab() for neutral defaults (very low chroma)
        const ok = c.match(/^oklab\(\s*([\d.]+)\s+([-\d.]+)\s+([-\d.]+)/);
        if (ok) {
            const a = Math.abs(parseFloat(ok[2]));
            const b = Math.abs(parseFloat(ok[3]));
            if (a < 0.015 && b < 0.015) {
                return true;
            }
        }
        const okc = c.match(/^oklch\(\s*([\d.%]+)\s+([\d.]+)/);
        if (okc && parseFloat(okc[2]) < 0.018) {
            return true;
        }
        return false;
    }

    function extractAuthorVisualStyle(containerEl) {
        const result = { color: '', gradient: '' };
        if (!containerEl) {
            return result;
        }
        const candidates = [containerEl];
        const inner = containerEl.querySelectorAll('span, a');
        for (const el of inner) {
            if (!isHiddenAssistiveNode(el)) {
                candidates.push(el);
            }
        }
        // Prefer deepest / most specific element with an explicit role color or gradient
        for (let i = candidates.length - 1; i >= 0; i--) {
            const el = candidates[i];
            if (el.style && el.style.color && !isNeutralDefaultColor(el.style.color)) {
                const safeCol = sanitizeCssColor(el.style.color);
                if (safeCol) {
                    result.color = safeCol;
                }
            }
            try {
                const cs = window.getComputedStyle(el);
                if (!result.gradient && cs.backgroundImage && cs.backgroundImage.includes('gradient')) {
                    const clip = cs.webkitBackgroundClip || cs.backgroundClip || '';
                    if (clip === 'text') {
                        const safeGrad = sanitizeCssGradient(cs.backgroundImage);
                        if (safeGrad) {
                            result.gradient = safeGrad;
                        }
                    }
                }
                if (!result.color && cs.color && !isNeutralDefaultColor(cs.color)) {
                    const safeCol = sanitizeCssColor(cs.color);
                    if (safeCol) {
                        result.color = safeCol;
                    }
                }
            } catch {
                // Ignore style lookup failure
            }
            if (result.gradient || result.color) {
                break;
            }
        }
        return result;
    }

    function cleanSystemNoticeText(text) {
        if (!text) {
            return '';
        }
        let out = text.replace(/\u2060/g, '').replace(/\s*(Edit Group|See all pinned messages\.?|See all threads\.?)\s*$/i, '').trim();
        // Fix Discord's doubled username in system notices (e.g. "UserUser started a thread:", "UserUser has added ...")
        const m = out.match(/^(.{2,64})\1(\s+(?:has\s+)?(?:started a thread|pinned a message|added|removed|changed|joined))/i);
        if (m) {
            out = m[1] + out.slice(m[1].length * 2);
        }
        return out.trim();
    }

    function getLocalDateKey(isoString) {
        if (!isoString) {
            return '';
        }
        const dt = new Date(isoString);
        if (Number.isNaN(dt.getTime())) {
            return '';
        }
        return dt.getFullYear() + '-' + (dt.getMonth() + 1) + '-' + dt.getDate();
    }

    function formatFileStamp(dateObj) {
        const pad = (n) => String(n).padStart(2, '0');
        return (
            dateObj.getFullYear() +
            pad(dateObj.getMonth() + 1) +
            pad(dateObj.getDate()) + '_' +
            pad(dateObj.getHours()) +
            pad(dateObj.getMinutes()) +
            pad(dateObj.getSeconds())
        );
    }

    const NON_SECRET_LITERALS_RX = /^(?:true|false|null|none|nil|undefined|nan|string|number|boolean|bool|int|integer|str|object|any|void|unknown|empty|redacted|\[redacted\]|example|changeme|placeholder|your[_-].+|some[a-z]+)$/i;
    const CODE_REF_VALUE_RX = /^(?:process\.env\.|import\.meta\.env\.|os\.environ|env\.|config\.|settings\.|this\.|self\.|\$[A-Za-z_{]|\{\{)/i;

    function redactSecrets(text) {
        let out = String(text || '');
        if (!out) {
            return out;
        }
        // 1. Multi-line PEM private key blocks
        out = out.replace(
            /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]{1,16384}?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g,
            '[REDACTED_PRIVATE_KEY]'
        );
        // 2. Discord webhook URLs
        out = out.replace(
            /https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d{15,22}\/[A-Za-z0-9_-]{30,128}/gi,
            'https://discord.com/api/webhooks/[REDACTED]'
        );
        // 3. HTTP Basic-Auth credentials embedded in URLs
        out = out.replace(
            /(https?:\/\/[^:\s/@"'<>]{1,64}:)[^@\s/"'<>]{1,128}(@)/gi,
            '$1[REDACTED]$2'
        );
        // 4. High-confidence structured token formats (Discord M/N/O/mfa, JWT, AWS, GitHub, Google, OpenAI/Anthropic, Stripe, Slack)
        const tokenRules = [
            [/\b(?:mfa\.[\w-]{84}|[MNO][A-Za-z\d]{23,28}\.[\w-]{6}\.[\w-]{27,64})\b/g, '[REDACTED_DISCORD_TOKEN]'],
            [/\beyJ[A-Za-z0-9_-]{10,512}\.eyJ[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,512}\b/g, '[REDACTED_JWT]'],
            [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
            [/\b(gh[pousr]_)[A-Za-z0-9]{20,255}\b/g, '$1[REDACTED]'],
            [/\b(github_pat_)[A-Za-z0-9_]{20,255}\b/g, '$1[REDACTED]'],
            [/\b(AIza)[0-9A-Za-z\-_]{25,100}\b/g, '$1[REDACTED]'],
            [/\b(sk-(?:proj-|ant-)?)[A-Za-z0-9\-_]{20,255}\b/g, '$1[REDACTED]'],
            [/\b([rs]k_live_)[A-Za-z0-9]{20,255}\b/g, '$1[REDACTED]'],
            [/\b(xox[baprs]-)[A-Za-z0-9-]{10,255}\b/g, '$1[REDACTED]']
        ];
        for (const [rx, rep] of tokenRules) {
            out = out.replace(rx, rep);
        }
        // 5. Bearer authorization tokens (strict word boundary + length/entropy check to avoid false positives like "Shroudbearer")
        out = out.replace(
            /\b(Bearer\s+)([A-Za-z0-9\-._~+/]{16,512}={0,2})(?=$|[\s"';,<>)\]}])/gi,
            (match, prefix, val) => {
                if (/^[a-z]+$/i.test(val) && val.length < 24) {
                    return match;
                }
                return prefix + '[REDACTED]';
            }
        );
        // 6. Key-value & JSON credentials (supports plain, single/double-quoted, JSON {"token": "..."}, env vars; skips <Tag=Val> and non-secret literals)
        out = out.replace(
            /(^|[^<\w])((?:[A-Za-z0-9_]{0,32}_)?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|token|secret|password|passwd)["']?\s*[:=]\s*["']?)([^\s"';,<>`{}()\[\]]{4,256})/gi,
            (match, lead, prefix, val) => {
                if (lead === '<' || NON_SECRET_LITERALS_RX.test(val) || CODE_REF_VALUE_RX.test(val)) {
                    return match;
                }
                return lead + prefix + '[REDACTED]';
            }
        );
        return out;
    }

    function maybeRedact(text) {
        return state.redactSecrets ? redactSecrets(text) : String(text || '');
    }

    // Safely redacts serialized HTML by unescaping -> redacting -> re-escaping ONLY text segments and href values (never corrupts tags/entities)
    function redactSerializedHtml(htmlStr) {
        if (!htmlStr) {
            return '';
        }
        return String(htmlStr).replace(/(<[^>]+>)|([^<]+)/g, (match, tag, textPart) => {
            if (textPart) {
                return escapeHtml(redactSecrets(unescapeHtml(textPart)));
            }
            if (tag && /\bhref="[^"]*"/i.test(tag)) {
                return tag.replace(/\bhref="([^"]*)"/i, (attr, encHref) => {
                    const rawHref = unescapeHtml(encHref);
                    const redHref = redactSecrets(rawHref);
                    if (redHref === rawHref) {
                        return attr;
                    }
                    const safe = safeHttpUrl(redHref);
                    return 'href="' + escapeHtml(safe || '#') + '"';
                });
            }
            return tag;
        });
    }

    function isHiddenAssistiveNode(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) {
            return false;
        }
        const cls = typeof el.className === 'string' ? el.className : '';
        if (/visuallyHidden|srOnly|hiddenVisually/i.test(cls)) {
            return true;
        }
        return false;
    }

    function serializeNodeToMarkdown(node, inMention) {
        if (!node) {
            return '';
        }
        if (node.nodeType === Node.TEXT_NODE) {
            return (node.nodeValue || '').replace(/\u2060/g, '');
        }
        if (node.nodeType !== Node.ELEMENT_NODE) {
            return '';
        }
        if (isHiddenAssistiveNode(node)) {
            return '';
        }

        const tag = node.tagName.toUpperCase();
        const cls = typeof node.className === 'string' ? node.className : '';

        if (tag === 'TIME' || tag === 'BUTTON') {
            return '';
        }
        if (tag === 'SVG') {
            return inMention ? ' \u203A ' : '';
        }
        if (tag === 'SPAN' && /edited_/i.test(cls)) {
            return ' (edited)';
        }
        if (tag === 'BR') {
            return '\n';
        }
        if (tag === 'IMG') {
            const alt = node.getAttribute('alt') || node.getAttribute('aria-label') || '';
            return alt;
        }
        if (tag === 'PRE') {
            const codeEl = node.querySelector('code');
            const rawCode = (codeEl ? codeEl.textContent : node.textContent) || '';
            let lang = '';
            if (codeEl && codeEl.className) {
                const m = String(codeEl.className).match(/language-([a-z0-9_+-]+)/i);
                if (m) {
                    lang = m[1];
                }
            }
            return '\n```' + lang + '\n' + rawCode.replace(/\u2060/g, '').replace(/\n+$/, '') + '\n```\n';
        }
        if (tag === 'CODE') {
            return '`' + (node.textContent || '').replace(/\u2060/g, '') + '`';
        }
        if (tag === 'A') {
            const safeHref = resolveDiscordUrl(node.getAttribute('href') || '');
            const label = (node.textContent || '').replace(/\u2060/g, '').trim();
            if (!safeHref) {
                return label;
            }
            if (!label || label === safeHref) {
                return safeHref;
            }
            return '[' + label + '](' + safeHref + ')';
        }

        const childInMention = Boolean(inMention || (/mention/i.test(cls) && tag === 'SPAN'));
        let inner = '';
        for (const child of node.childNodes) {
            const part = serializeNodeToMarkdown(child, childInMention);
            if (part === ' \u203A ' && (!inner.trim() || inner.endsWith(' \u203A '))) {
                continue;
            }
            inner += part;
        }
        if (childInMention && !inMention) {
            inner = inner.replace(/\s*\u203A\s*$/, '');
        }

        if (tag === 'H1' || tag === 'H2' || tag === 'H3') {
            const headingText = inner.trim();
            if (!headingText) {
                return '';
            }
            const prefix = tag === 'H1' ? '#### ' : (tag === 'H2' ? '##### ' : '###### ');
            return '\n' + prefix + headingText + '\n';
        }
        if (tag === 'BLOCKQUOTE') {
            const lines = inner.trim().split('\n').map((l) => '> ' + l);
            return '\n' + lines.join('\n') + '\n';
        }
        if (tag === 'LI') {
            return '- ' + inner.trim() + '\n';
        }
        if (tag === 'P' || tag === 'DIV' || tag === 'UL' || tag === 'OL') {
            return inner + (inner.endsWith('\n') ? '' : '\n');
        }
        return inner;
    }

    function serializeNodeToRichHtml(node, ctx) {
        if (!node) {
            return '';
        }
        const stateCtx = ctx || { inMention: false, inSpoiler: false };
        if (node.nodeType === Node.TEXT_NODE) {
            return escapeHtml((node.nodeValue || '').replace(/\u2060/g, ''));
        }
        if (node.nodeType !== Node.ELEMENT_NODE) {
            return '';
        }
        if (isHiddenAssistiveNode(node)) {
            return '';
        }

        const tag = node.tagName.toUpperCase();
        const cls = typeof node.className === 'string' ? node.className : '';

        if (tag === 'TIME' || tag === 'BUTTON' || tag === 'SCRIPT' || tag === 'STYLE') {
            return '';
        }
        if (tag === 'SVG') {
            return stateCtx.inMention ? ' &#8250; ' : '';
        }
        if (tag === 'SPAN' && /edited_/i.test(cls)) {
            return ' <span class="edited-tag">(edited)</span>';
        }
        if (tag === 'BR') {
            return '<br>';
        }
        if (tag === 'IMG') {
            const rawSrc = node.getAttribute('src') || '';
            const src = ensureAnimatedEmojiUrl(rawSrc);
            const alt = (node.getAttribute('alt') || node.getAttribute('aria-label') || '').replace(/\u2060/g, '');
            const isJumbo = /jumboable/i.test(cls);
            if (src) {
                return '<img class="dc-emoji' + (isJumbo ? ' jumbo' : '') + '" src="' + escapeHtml(src) + '" alt="' + escapeHtml(alt) + '" loading="lazy">';
            }
            return escapeHtml(alt);
        }
        if (tag === 'PRE') {
            const codeEl = node.querySelector('code');
            const rawCode = ((codeEl ? codeEl.textContent : node.textContent) || '').replace(/\u2060/g, '');
            let lang = '';
            if (codeEl && codeEl.className) {
                const m = String(codeEl.className).match(/language-([a-z0-9_+-]+)/i);
                if (m) {
                    lang = m[1];
                }
            }
            const langBadge = lang ? '<div class="code-lang">' + escapeHtml(lang) + '</div>' : '';
            return '<div class="code-wrap">' + langBadge + '<pre><code>' + escapeHtml(rawCode.replace(/\n+$/, '')) + '</code></pre></div>';
        }
        if (tag === 'CODE') {
            return '<code class="inline-code">' + escapeHtml((node.textContent || '').replace(/\u2060/g, '')) + '</code>';
        }
        if (tag === 'A') {
            const rawHref = node.getAttribute('href') || '';
            const resolvedHref = resolveDiscordUrl(rawHref);
            let inner = '';
            for (const child of node.childNodes) {
                inner += serializeNodeToRichHtml(child, stateCtx);
            }
            if (resolvedHref) {
                const isMentionAnchor = /mention/i.test(cls);
                const linkCls = isMentionAnchor ? 'dc-mention dc-mention-link' : 'dc-link';
                return '<a class="' + linkCls + '" href="' + escapeHtml(resolvedHref) + '" target="_blank" rel="noopener noreferrer">' + (inner || escapeHtml(resolvedHref)) + '</a>';
            }
            return inner;
        }

        const isMentionSpan = /mention/i.test(cls) && tag === 'SPAN';
        const isSpoilerEl = /spoiler/i.test(cls) && (tag === 'SPAN' || tag === 'DIV');
        const nextCtx = {
            inMention: stateCtx.inMention || isMentionSpan,
            inSpoiler: stateCtx.inSpoiler || isSpoilerEl
        };

        let inner = '';
        for (const child of node.childNodes) {
            const part = serializeNodeToRichHtml(child, nextCtx);
            if (part === ' &#8250; ' && (!inner.replace(/<[^>]+>/g, '').trim() || inner.endsWith(' &#8250; '))) {
                continue;
            }
            inner += part;
        }
        if (isMentionSpan && !stateCtx.inMention) {
            inner = inner.replace(/(?:\s*&#8250;\s*)+$/, '');
        }

        if (isMentionSpan) {
            // Prevent nested <span class="dc-mention"> wrapping anywhere inside an outer mention
            if (stateCtx.inMention || /<(?:span|a)\s+class="dc-mention\b/.test(inner)) {
                return inner;
            }
            const directHref = resolveDiscordUrl(node.getAttribute('href') || '');
            const cleanMentionText = (node.textContent || '').replace(/\u2060/g, '').trim();
            if (directHref) {
                const visibleInner = inner.replace(/<[^>]+>/g, '').trim();
                const prefixHash = visibleInner && !visibleInner.startsWith('#') && !visibleInner.startsWith('@') && !/^Server Guide$/i.test(visibleInner) ? '#' : '';
                return '<a class="dc-mention dc-mention-link" href="' + escapeHtml(directHref) + '" target="_blank" rel="noopener noreferrer">' + prefixHash + inner + '</a>';
            }
            const isUserMention = cleanMentionText.startsWith('@');
            const mentionKind = isUserMention ? 'user' : 'channel';
            const mentionName = cleanMentionText.replace(/^[@#]/, '').trim();
            const isSpecial = isUserMention && /^(everyone|here)$/i.test(mentionName);
            if (!mentionName || isSpecial || /^unknown$/i.test(mentionName)) {
                return '<span class="dc-mention">' + inner + '</span>';
            }
            return '<span class="dc-mention" data-mention-kind="' + mentionKind + '" data-mention-name="' + escapeHtml(mentionName) + '">' + inner + '</span>';
        }
        if (isSpoilerEl) {
            if (stateCtx.inSpoiler) {
                return inner;
            }
            return '<span class="dc-spoiler" tabindex="0" role="button" aria-pressed="false" aria-label="Reveal spoiler">' + inner + '</span>';
        }
        if (tag === 'STRONG' || tag === 'B') {
            return '<strong>' + inner + '</strong>';
        }
        if (tag === 'EM' || tag === 'I') {
            return '<em>' + inner + '</em>';
        }
        if (tag === 'U') {
            return '<u>' + inner + '</u>';
        }
        if (tag === 'S' || tag === 'DEL') {
            return '<s>' + inner + '</s>';
        }
        if (tag === 'H1' || tag === 'H2' || tag === 'H3') {
            return '<div class="dc-' + tag.toLowerCase() + '">' + inner + '</div>';
        }
        if (tag === 'BLOCKQUOTE') {
            return '<blockquote class="dc-quote">' + inner + '</blockquote>';
        }
        if (tag === 'UL') {
            return '<ul class="dc-list">' + inner + '</ul>';
        }
        if (tag === 'OL') {
            return '<ol class="dc-list">' + inner + '</ol>';
        }
        if (tag === 'LI') {
            return '<li>' + inner + '</li>';
        }
        if (tag === 'P' || tag === 'DIV') {
            return inner ? '<div class="dc-block">' + inner + '</div>' : '';
        }
        return inner;
    }

    function extractAccessories(liEl, messageId, bodyText) {
        const acc =
            liEl.querySelector('#message-accessories-' + messageId) ||
            Array.from(liEl.querySelectorAll('[id^="message-accessories-"]')).find(
                (el) => !el.closest('[id^="message-reply-context-"]')
            );
        if (!acc) {
            return { notes: [], attachments: [], embeds: [], invites: [], reactions: [] };
        }

        const notes = [];
        const attachments = [];
        const embeds = [];
        const invites = [];
        const reactions = [];
        const seenUrls = new Set();
        const seenEmbedKeys = new Set();
        const inviteContainers = new Set();

        // 0. Discord Server Invite Cards (discord.gg / discord.com/invite)
        const inviteUrlMatch = String(bodyText || '').match(/https?:\/\/(?:www\.)?(?:discord\.gg|discord\.com\/invite)\/[A-Za-z0-9-]+/i);
        const fallbackInviteUrl = inviteUrlMatch ? inviteUrlMatch[0] : '';
        const potentialInvites = Array.from(acc.children).filter((child) => {
            if (!child || child.nodeType !== Node.ELEMENT_NODE) {
                return false;
            }
            const cls = typeof child.className === 'string' ? child.className : '';
            const hasGuildIcon = Boolean(child.querySelector('img[src*="/icons/"], [style*="/icons/"]'));
            const hasJoinBtn = Array.from(child.querySelectorAll('button, a')).some((b) =>
                /^(join|joined|accept invite|view server)$/i.test((b.textContent || '').trim())
            );
            const hasInviteCls = /invite/i.test(cls) || Boolean(child.querySelector('[class*="invite"], [class*="guildName"], [class*="guildIcon"]'));
            return (hasGuildIcon && (hasJoinBtn || hasInviteCls)) || (hasInviteCls && hasJoinBtn);
        });

        for (const card of potentialInvites) {
            inviteContainers.add(card);
            const iconImg = card.querySelector('img[src*="/icons/"]');
            let iconUrl = safeHttpUrl(iconImg ? (iconImg.getAttribute('src') || '') : '');
            if (!iconUrl) {
                const bgIconEl = card.querySelector('[style*="/icons/"]');
                const m = bgIconEl ? String(bgIconEl.getAttribute('style') || '').match(/url\(["']?(https?:[^"')]+)["']?\)/i) : null;
                if (m) iconUrl = safeHttpUrl(m[1]);
            }

            const bannerImg = card.querySelector('img[src*="/splashes/"], img[src*="/discovery-splashes/"], img[src*="/banners/"]');
            let bannerUrl = safeHttpUrl(bannerImg ? (bannerImg.getAttribute('src') || '') : '');
            if (!bannerUrl) {
                const bgBannerEl = card.querySelector('[style*="/splashes/"], [style*="/discovery-splashes/"], [style*="/banners/"]');
                const m = bgBannerEl ? String(bgBannerEl.getAttribute('style') || '').match(/url\(["']?(https?:[^"')]+)["']?\)/i) : null;
                if (m) bannerUrl = safeHttpUrl(m[1]);
            }

            const rawLines = (card.innerText || '')
                .split(/\r?\n/)
                .map((l) => stripServerTagNoise(l))
                .filter((l) => l && !/^(?:join|joined|accept invite|view server|go to server|you've been invited to join a server|discoverable server|anyone can join this server\.?|level\s+\d+|\d+\s+boosts?)$/i.test(l));

            const nameEl = card.querySelector('[class*="guildName"], [class*="inviteDestination"], h3, h4, h5');
            let name = nameEl ? stripServerTagNoise(nameEl.textContent || '') : (rawLines[0] || 'Discord Server');
            let onlineText = '';
            let membersText = '';
            let estText = '';
            const descLines = [];
            const seenDesc = new Set();

            for (const line of rawLines) {
                if (line === name) {
                    continue;
                }
                if (/\bOnline\b/i.test(line) && !onlineText) {
                    onlineText = line;
                    continue;
                }
                if (/\bMembers?\b/i.test(line) && !membersText) {
                    membersText = line;
                    continue;
                }
                if (/^Est\./i.test(line) && !estText) {
                    estText = line;
                    continue;
                }
                if (line.length <= 8 && /^[A-Z0-9]+$/.test(line)) {
                    // Skip short guild tag badge text
                    continue;
                }
                const normLine = line.toLowerCase();
                if (seenDesc.has(normLine)) {
                    continue;
                }
                seenDesc.add(normLine);
                descLines.push(line);
            }

            const cardLinkEl = card.querySelector('a[href*="discord.gg/"], a[href*="discord.com/invite/"]');
            const inviteUrl = safeHttpUrl((cardLinkEl ? cardLinkEl.getAttribute('href') : '') || fallbackInviteUrl);
            const description = descLines.join(' ').trim();

            invites.push({
                name,
                iconUrl,
                bannerUrl,
                onlineText,
                membersText,
                estText,
                description,
                url: inviteUrl
            });

            const metaBits = [onlineText, membersText].filter(Boolean).join(', ');
            const label = '[Server Invite: ' + name + (metaBits ? ' — ' + metaBits : '') + ']';
            notes.push(inviteUrl ? (label + '(' + inviteUrl + ')') : label);
        }

        // 1. Direct media & file attachments
        const links = acc.querySelectorAll('a[href]');
        for (const a of links) {
            const href = resolveDiscordUrl(a.getAttribute('href') || '');
            const hrefKey = canonicalMediaKey(href);
            if (!href || seenUrls.has(hrefKey)) {
                continue;
            }
            const inEmbed = Boolean(a.closest('article, [class*="embedWrapper"], [class*="embedFull"]'));
            seenUrls.add(hrefKey);
            const label = (a.textContent || '').replace(/\u2060/g, '').trim();
            const isCdn = /cdn\.discordapp\.com|media\.discordapp\.net/i.test(href);
            const cleanPath = href.split('?')[0];
            const fname = label || cleanPath.split('/').pop() || 'attachment';

            if (isCdn && !inEmbed) {
                notes.push('[Attachment: ' + fname + '](' + href + ')');
                let type = 'file';
                if (/\.(png|jpe?g|gif|webp|avif)$/i.test(cleanPath)) {
                    type = 'image';
                } else if (/\.(mp4|webm|mov)$/i.test(cleanPath)) {
                    type = 'video';
                } else if (/\.(mp3|wav|ogg|flac|m4a)$/i.test(cleanPath)) {
                    type = 'audio';
                }
                attachments.push({ type, url: href, name: fname });
            } else if (!inEmbed && label) {
                notes.push('[Embed Link: ' + label + '](' + href + ')');
            }
        }

        // Catch standalone inline images/videos/stickers in accessories not wrapped in <a>
        const mediaImgs = acc.querySelectorAll('img[src]');
        for (const img of mediaImgs) {
            if (img.closest('article, [class*="embedWrapper"], [class*="embedFull"], [class*="reaction"]')) {
                continue;
            }
            let inInvite = false;
            for (const invEl of inviteContainers) {
                if (invEl.contains(img)) {
                    inInvite = true;
                    break;
                }
            }
            if (inInvite) {
                continue;
            }
            const src = safeHttpUrl(img.getAttribute('src') || '');
            const srcKey = canonicalMediaKey(src);
            if (!src || seenUrls.has(srcKey)) {
                continue;
            }
            if (/\/(?:clan-badges|guild-tag-badges|badge-icons|icons)\//i.test(src)) {
                continue;
            }
            if (/cdn\.discordapp\.com|media\.discordapp\.net/i.test(src)) {
                seenUrls.add(srcKey);
                const fname = (img.getAttribute('alt') || src.split('?')[0].split('/').pop() || 'image').replace(/\u2060/g, '');
                attachments.push({ type: 'image', url: src, name: fname });
                notes.push('[Attachment: ' + fname + '](' + src + ')');
            }
        }

        const videos = acc.querySelectorAll('video[src], video source[src]');
        for (const v of videos) {
            const src = safeHttpUrl(v.getAttribute('src') || '');
            const srcKey = canonicalMediaKey(src);
            if (!src || seenUrls.has(srcKey)) {
                continue;
            }
            seenUrls.add(srcKey);
            const videoEl = v.tagName === 'VIDEO' ? v : v.closest('video');
            const isGifVideo = Boolean(
                (videoEl && (videoEl.loop || videoEl.autoplay || !videoEl.controls)) ||
                /tenor\.com|giphy\.com|klipy\.com|\/gif/i.test(src)
            );
            const fname = src.split('?')[0].split('/').pop() || (isGifVideo ? 'animation.mp4' : 'video.mp4');
            attachments.push({ type: isGifVideo ? 'gif' : 'video', url: src, name: fname });
            notes.push((isGifVideo ? '[GIF: ' : '[Attachment: ') + fname + '](' + src + ')');
        }

        // 2. Rich Embeds
        const embedEls = acc.querySelectorAll('article, [class*="embedWrapper"], [class*="embedFull"]');
        for (const emb of embedEls) {
            const txt = (emb.innerText || '').replace(/\u2060/g, '').trim().replace(/\n{3,}/g, '\n\n');
            if (!txt) {
                continue;
            }
            const key = txt.slice(0, 90);
            if (seenEmbedKeys.has(key)) {
                continue;
            }
            seenEmbedKeys.add(key);

            const clipped = txt.length > 600 ? txt.slice(0, 600) + '...' : txt;
            notes.push('> [Embed]\n> ' + clipped.split('\n').join('\n> '));

            // Capture structured embed fields for HTML export
            let borderColor = '#4e5058';
            try {
                const cs = window.getComputedStyle(emb);
                if (cs && cs.borderLeftColor && cs.borderLeftColor !== 'rgba(0, 0, 0, 0)') {
                    const safeBorder = sanitizeCssColor(cs.borderLeftColor);
                    if (safeBorder) {
                        borderColor = safeBorder;
                    }
                }
            } catch {
                // Keep default border color
            }
            const providerEl = emb.querySelector('[class*="embedProvider"]');
            const authorEl = emb.querySelector('[class*="embedAuthor"]');
            const titleEl = emb.querySelector('[class*="embedTitle"]');
            const titleLink = titleEl ? (titleEl.tagName === 'A' ? titleEl : titleEl.querySelector('a[href]')) : null;
            const descEl = emb.querySelector('[class*="embedDescription"]');
            const thumbEl = emb.querySelector('[class*="embedThumbnail"] img[src]');
            const mediaImgEl = emb.querySelector('[class*="embedImage"] img[src], [class*="embedMedia"] img[src]');
            const footerEl = emb.querySelector('[class*="embedFooter"]');

            // Extract structured Discord embed fields (embedFieldName / embedFieldValue)
            const fields = [];
            const fieldEls = emb.querySelectorAll('[class*="embedField_"], [class*="embedField "]');
            for (const fEl of fieldEls) {
                if (fEl.querySelector('[class*="embedField_"]')) {
                    continue; // Skip outer container if matched
                }
                const fNameEl = fEl.querySelector('[class*="embedFieldName"]');
                const fValEl = fEl.querySelector('[class*="embedFieldValue"]');
                const fName = fNameEl ? (fNameEl.textContent || '').replace(/\u2060/g, '').trim() : '';
                const fVal = fValEl ? (fValEl.innerText || fValEl.textContent || '').replace(/\u2060/g, '').trim() : '';
                if (fName || fVal) {
                    fields.push({ name: fName, value: fVal });
                }
            }

            embeds.push({
                color: borderColor,
                provider: providerEl ? (providerEl.textContent || '').replace(/\u2060/g, '').trim() : '',
                author: authorEl ? (authorEl.textContent || '').replace(/\u2060/g, '').trim() : '',
                title: titleEl ? (titleEl.textContent || '').replace(/\u2060/g, '').trim() : '',
                titleUrl: titleLink ? safeHttpUrl(titleLink.getAttribute('href') || '') : '',
                description: descEl ? (descEl.innerText || '').replace(/\u2060/g, '').trim() : (!titleEl && fields.length === 0 ? clipped : ''),
                fields,
                thumbnailUrl: thumbEl ? safeHttpUrl(thumbEl.getAttribute('src') || '') : '',
                imageUrl: mediaImgEl ? safeHttpUrl(mediaImgEl.getAttribute('src') || '') : '',
                footer: footerEl ? (footerEl.textContent || '').replace(/\u2060/g, '').trim() : ''
            });
        }

        // 3. Reactions
        const reactionEls = acc.querySelectorAll('[class*="reaction_"], [class*="reactionInner"]');
        const seenRx = new Set();
        for (const r of reactionEls) {
            const countEl = r.querySelector('[class*="reactionCount"]');
            const count = countEl ? (countEl.textContent || '').trim() : '';
            const img = r.querySelector('img[src]');
            const rawEmojiSrc = img ? (img.getAttribute('src') || '') : '';
            const emojiSrc = ensureAnimatedEmojiUrl(rawEmojiSrc);
            const emojiAlt = img ? (img.getAttribute('alt') || '') : '';
            if (!count || (!emojiSrc && !emojiAlt)) {
                continue;
            }
            const rxKey = (emojiAlt || emojiSrc) + ':' + count;
            if (seenRx.has(rxKey)) {
                continue;
            }
            seenRx.add(rxKey);
            reactions.push({ emojiAlt, emojiSrc, count });
        }

        return { notes, attachments, embeds, invites, reactions };
    }

    function scanVisibleMessages() {
        const items = document.querySelectorAll('li[id^="chat-messages-"]');
        if (!items.length) {
            return 0;
        }

        const currentBase = getChannelBaseUrl(location.href);
        if (state.messages.size > 0 && state.capturedChannelUrl && currentBase && currentBase !== getChannelBaseUrl(state.capturedChannelUrl)) {
            return 0;
        }

        let added = 0;
        let lastAuthor = '';
        let lastAvatar = '';
        let lastAuthorColor = '';
        let lastAuthorGradient = '';
        state.channelTitle = getChannelLabel();
        const guildId = getCurrentGuildId(state.capturedChannelUrl || location.href);
        harvestDomLinks(false);

        for (const li of items) {
            const idMatch = li.id.match(/^chat-messages-(\d+)-(\d+)$/);
            if (!idMatch) {
                continue;
            }
            const messageId = idMatch[2];
            const existing = state.messages.get(messageId);

            // Fast-path skip for already-captured DOM nodes whose lightweight fingerprint is unchanged
            const fastContentEl = li.querySelector('#message-content-' + messageId);
            const fastAccEl = li.querySelector('#message-accessories-' + messageId);
            const fastReplyEl = li.querySelector('[id^="message-reply-context-"]');
            const fastAuthorEl = li.querySelector('#message-username-' + messageId);
            const fastEdited = Boolean(li.querySelector('span[class*="edited_"]'));
            const fp = (fastAuthorEl ? fastAuthorEl.textContent.length : 0) + '|' +
                (fastContentEl ? fastContentEl.textContent.length : 0) + '|' +
                (fastAccEl ? fastAccEl.childElementCount : 0) + '|' +
                (fastReplyEl ? fastReplyEl.id : '') + '|' +
                (fastEdited ? '1' : '0');

            if (existing && existing.author !== 'Unknown' && state.scannedLiFingerprints.get(li) === fp) {
                if (!existing.isSystem) {
                    lastAuthor = existing.author;
                    if (existing.avatarUrl) lastAvatar = existing.avatarUrl;
                    if (existing.authorColor) lastAuthorColor = existing.authorColor;
                    if (existing.authorGradient) lastAuthorGradient = existing.authorGradient;
                }
                continue;
            }

            // Detect Discord system notices (pins, group renames, member joins, threads)
            const isSystemMsg = Boolean(li.querySelector('[class*="systemMessage"]'));

            let author = '';
            let avatarUrl = '';
            let authorColor = '';
            let authorGradient = '';

            if (isSystemMsg) {
                author = 'System';
            } else {
                const authorEl =
                    li.querySelector('#message-username-' + messageId + ' [class*="username"]') ||
                    fastAuthorEl ||
                    Array.from(li.querySelectorAll('[id^="message-username-"] [class*="username"], [id^="message-username-"], h3 span[class*="username"]')).find(
                        (el) => !el.closest('[id^="message-reply-context-"]')
                    );

                author = authorEl ? stripServerTagNoise(authorEl.textContent || '').replace(/:+$/, '').trim() : '';
                if (authorEl) {
                    const styleInfo = extractAuthorVisualStyle(authorEl);
                    authorColor = styleInfo.color;
                    authorGradient = styleInfo.gradient;
                }

                const avatarImg = Array.from(li.querySelectorAll('img[class*="avatar"]')).find(
                    (el) => !el.closest('[id^="message-reply-context-"]')
                );
                avatarUrl = safeHttpUrl(avatarImg ? (avatarImg.getAttribute('src') || '') : '');

                if (author) {
                    lastAuthor = author;
                    if (avatarUrl) {
                        lastAvatar = avatarUrl;
                    }
                    if (authorColor) {
                        lastAuthorColor = authorColor;
                    }
                    if (authorGradient) {
                        lastAuthorGradient = authorGradient;
                    }
                } else if (lastAuthor) {
                    author = lastAuthor;
                    avatarUrl = avatarUrl || lastAvatar;
                    authorColor = authorColor || lastAuthorColor;
                    authorGradient = authorGradient || lastAuthorGradient;
                } else if (existing) {
                    author = existing.author;
                    avatarUrl = avatarUrl || existing.avatarUrl || '';
                    authorColor = authorColor || existing.authorColor || '';
                    authorGradient = authorGradient || existing.authorGradient || '';
                } else {
                    author = 'Unknown';
                }
            }

            // Optional BOT / APP badge
            const badgeEl = li.querySelector('h3 span[class*="botTag"]');
            const badge = badgeEl ? (badgeEl.textContent || '').trim() : '';

            // Timestamp (exclude any timestamp inside reply preview)
            const timeEl = Array.from(li.querySelectorAll('time[datetime]')).find(
                (el) => !el.closest('[id^="message-reply-context-"]')
            ) || li.querySelector('time[datetime]');
            const isoTs = timeEl ? (timeEl.getAttribute('datetime') || '') : '';
            const displayTs = isoTs ? formatLocal24h(isoTs) : (timeEl ? (timeEl.textContent || '').trim() : '');

            // Reply preview
            let replyLine = '';
            let replyMeta = null;
            const replyEl = fastReplyEl;
            if (replyEl) {
                const replyIdMatch = (replyEl.id || '').match(/message-reply-context-(\d+)/);
                const replyAuthorEl = replyEl.querySelector('[class*="username"]');
                const replyAvatarEl = replyEl.querySelector('img[class*="replyAvatar"], img[class*="avatar"]');
                const replyText = stripServerTagNoise((replyEl.innerText || '').replace(/\s+/g, ' '));
                if (replyText) {
                    replyLine = '> Replying to: ' + replyText;
                    replyMeta = {
                        targetId: replyIdMatch ? replyIdMatch[1] : '',
                        author: replyAuthorEl ? stripServerTagNoise(replyAuthorEl.textContent || '').replace(/:+$/, '').trim() : '',
                        avatarUrl: safeHttpUrl(replyAvatarEl ? (replyAvatarEl.getAttribute('src') || '') : ''),
                        text: replyText
                    };
                }
            }

            // Main message content
            const contentEl =
                fastContentEl ||
                Array.from(li.querySelectorAll('[id^="message-content-"]')).find(
                    (el) => !el.closest('[id^="message-reply-context-"]')
                );
            let body = contentEl ? serializeNodeToMarkdown(contentEl, false) : '';
            body = body.replace(/\n{3,}/g, '\n\n').trim();
            let bodyHtml = contentEl ? serializeNodeToRichHtml(contentEl).trim() : '';
            if (isSystemMsg) {
                body = cleanSystemNoticeText(body);
                bodyHtml = escapeHtml(body);
            }

            // Attachments, embeds, and reactions
            const accData = extractAccessories(li, messageId, body);
            if (!body && accData.notes.length === 0 && !replyLine) {
                continue;
            }

            const record = {
                id: messageId,
                isSystem: isSystemMsg,
                author: author !== 'Unknown' ? author : (existing ? existing.author : 'Unknown'),
                avatarUrl: avatarUrl || (existing ? existing.avatarUrl : ''),
                authorColor: authorColor || (existing ? existing.authorColor : ''),
                authorGradient: authorGradient || (existing ? existing.authorGradient : ''),
                badge: badge || (existing ? existing.badge : ''),
                isoTs: isoTs || (existing ? existing.isoTs : ''),
                displayTs: displayTs || (existing ? existing.displayTs : ''),
                replyLine: replyLine || (existing ? existing.replyLine : ''),
                replyMeta: replyMeta || (existing ? existing.replyMeta : null),
                body: body || (existing ? existing.body : ''),
                bodyHtml: bodyHtml || (existing ? existing.bodyHtml : ''),
                accessories: accData.notes.length ? accData.notes : (existing ? existing.accessories : []),
                attachments: accData.attachments.length ? accData.attachments : (existing ? existing.attachments : []),
                embeds: accData.embeds.length ? accData.embeds : (existing ? existing.embeds : []),
                invites: accData.invites.length ? accData.invites : (existing ? (existing.invites || []) : []),
                reactions: accData.reactions.length ? accData.reactions : (existing ? existing.reactions : [])
            };

            if (!existing) {
                added++;
            }
            if (!state.capturedChannelUrl) {
                state.capturedChannelUrl = location.href;
            }
            state.messages.set(messageId, record);
            if (record.author !== 'Unknown') {
                state.scannedLiFingerprints.set(li, fp);
            }
            if (!existing || existing.avatarUrl !== record.avatarUrl || existing.author !== record.author) {
                indexUserFromRecord(record, guildId);
            }
        }

        updateHud();
        return added;
    }

    function attachChatObserver() {
        if (state.observer) {
            state.observer.disconnect();
            state.observer = null;
            state.observedTarget = null;
        }
        const target = document.querySelector('main') || document.querySelector('ol[data-list-id="chat-messages"]') || document.body;
        state.observedTarget = target;
        state.observer = new MutationObserver((mutations) => {
            for (const m of mutations) {
                if (m.addedNodes && m.addedNodes.length > 0) {
                    scheduleScan();
                    return;
                }
            }
        });
        state.observer.observe(target, { childList: true, subtree: true });
    }

    function handleCaptureScroll(e) {
        if (!state.capturing) {
            return;
        }
        const tgt = e && e.target;
        if (tgt && tgt !== document && tgt !== window && typeof tgt.closest === 'function' && !tgt.closest('main')) {
            return;
        }
        if (state.observedTarget && !state.observedTarget.isConnected) {
            attachChatObserver();
        }
        scheduleScan();
    }

    function scheduleScan() {
        if (!state.capturing) {
            return;
        }
        if (state.scanTimer) {
            return;
        }
        state.scanTimer = window.setTimeout(() => {
            state.scanTimer = null;
            scanVisibleMessages();
        }, SCAN_THROTTLE_MS);
    }

    function startCapturing() {
        if (state.capturing) {
            return;
        }
        const currentBase = getChannelBaseUrl(location.href);
        if (state.messages.size > 0 && state.capturedChannelUrl && currentBase && currentBase !== getChannelBaseUrl(state.capturedChannelUrl)) {
            showToast('Buffer holds ' + state.messages.size + ' msgs from "' + state.channelTitle + '". Export or Clear Buffer before capturing a different channel.', true);
            return 0;
        }
        state.capturing = true;
        state.channelUrl = location.href;
        if (!state.capturedChannelUrl) {
            state.capturedChannelUrl = location.href;
        }
        state.channelTitle = getChannelLabel();
        harvestDomLinks(true);
        const initialAdded = scanVisibleMessages();

        attachChatObserver();
        window.addEventListener('scroll', handleCaptureScroll, true);

        updateHud();
        showToast('Capturing live (' + state.messages.size + ' msgs). Scroll or hold PgUp to capture history.');
        return initialAdded;
    }

    function stopCapturing(silent) {
        if (!state.capturing) {
            return;
        }
        state.capturing = false;
        if (state.observer) {
            state.observer.disconnect();
            state.observer = null;
            state.observedTarget = null;
        }
        if (state.scanTimer) {
            clearTimeout(state.scanTimer);
            state.scanTimer = null;
        }
        window.removeEventListener('scroll', handleCaptureScroll, true);
        updateHud();
        if (!silent) {
            showToast('Capture paused (' + state.messages.size + ' msgs buffered).');
        }
    }

    function toggleCapturing() {
        if (state.capturing) {
            stopCapturing(false);
        } else {
            startCapturing();
        }
    }

    function clearBuffer(silent) {
        const prev = state.messages.size;
        state.messages.clear();
        state.scannedLiFingerprints = new WeakMap();
        state.channelUrl = location.href;
        state.capturedChannelUrl = '';
        state.channelTitle = getChannelLabel();
        updateHud();
        if (!silent) {
            showToast(prev > 0 ? 'Cleared ' + prev + ' buffered messages.' : 'Buffer is already empty.');
        }
    }

    function restoreLastSnapshot() {
        if (!state.lastCompletedSnapshot || !state.lastCompletedSnapshot.messages.size) {
            showToast('No previous dropped capture to restore.', true);
            return;
        }
        state.messages = new Map(state.lastCompletedSnapshot.messages);
        state.scannedLiFingerprints = new WeakMap();
        state.channelTitle = state.lastCompletedSnapshot.channelTitle;
        state.channelUrl = state.lastCompletedSnapshot.channelUrl || state.channelUrl;
        state.capturedChannelUrl = state.lastCompletedSnapshot.channelUrl || '';
        updateHud();
        showToast('Restored ' + state.messages.size + ' msgs from "' + state.channelTitle + '".');
    }

    function getSortedMessages(msgMap) {
        return Array.from((msgMap || state.messages).values()).sort((a, b) => {
            try {
                const ba = BigInt(a.id);
                const bb = BigInt(b.id);
                return ba < bb ? -1 : (ba > bb ? 1 : 0);
            } catch {
                return a.id.localeCompare(b.id);
            }
        });
    }

    function buildMarkdownTranscript() {
        const sorted = getSortedMessages();
        const now = new Date();
        const title = state.channelTitle || getChannelLabel();
        const lines = [
            '# Discord DOM Capture: ' + title,
            '- Captured: ' + formatLocal24h(now.toISOString()),
            '- Source: Discord Web DOM (zero API calls)',
            '- Messages: ' + sorted.length,
            '- Secret Redaction: ' + (state.redactSecrets ? 'Enabled' : 'Disabled'),
            ''
        ];

        for (const msg of sorted) {
            const badgePart = msg.badge ? ' [' + msg.badge + ']' : '';
            const tsPart = msg.displayTs ? ' (' + msg.displayTs + ')' : '';
            lines.push('### ' + msg.author + badgePart + tsPart);
            if (msg.replyLine) {
                lines.push(msg.replyLine);
            }
            if (msg.body) {
                lines.push(msg.body);
            }
            if (msg.accessories && msg.accessories.length) {
                for (const acc of msg.accessories) {
                    lines.push(acc);
                }
            }
            if (msg.reactions && msg.reactions.length) {
                const rxLine = msg.reactions.map((rx) => (rx.emojiAlt || 'emoji') + ' ' + rx.count).join(' · ');
                lines.push('[Reactions: ' + rxLine + ']');
            }
            lines.push('');
        }

        let md = lines.join('\n').replace(/\r?\n/g, '\r\n');
        if (state.redactSecrets) {
            md = redactSecrets(md);
        }
        return md;
    }

    function avatarFallbackHue(name) {
        let hash = 0;
        const s = String(name || 'User');
        for (let i = 0; i < s.length; i++) {
            hash = ((hash << 5) - hash) + s.charCodeAt(i);
            hash |= 0;
        }
        return Math.abs(hash) % 360;
    }

    function buildHtmlArchive() {
        const sorted = getSortedMessages();
        const now = new Date();
        const rawTitle = maybeRedact(state.channelTitle || getChannelLabel());
        const cleanTitle = rawTitle.replace(/^#\s*/, '');
        const channelBaseUrl = getChannelBaseUrl();
        const linkCache = harvestDomLinks(true);

        const authorsSet = new Set();
        const authorsLowerSet = new Set();
        let realAvatarCount = 0;
        for (const m of sorted) {
            const dispAuthor = maybeRedact(m.author || 'Unknown');
            if (dispAuthor && !m.isSystem) {
                authorsSet.add(dispAuthor);
                authorsLowerSet.add(dispAuthor.toLowerCase());
            }
            if (isSafeHttpUrl(m.avatarUrl)) {
                realAvatarCount++;
            }
        }
        const defaultCompactLayout = realAvatarCount === 0;
        const authors = Array.from(authorsSet).sort((a, b) => a.localeCompare(b));

        // Deduplicate role gradients & colors into compact stylesheet classes (.rg-N / .rc-N)
        const gradientClassMap = new Map();
        const colorClassMap = new Map();
        function getRoleStyleClass(gradient, color) {
            const safeGrad = sanitizeCssGradient(gradient);
            if (safeGrad) {
                let cls = gradientClassMap.get(safeGrad);
                if (!cls) {
                    cls = 'rg-' + gradientClassMap.size;
                    gradientClassMap.set(safeGrad, cls);
                }
                return 'role-gradient ' + cls;
            }
            const safeCol = sanitizeCssColor(color);
            if (safeCol) {
                let cls = colorClassMap.get(safeCol);
                if (!cls) {
                    cls = 'rc-' + colorClassMap.size;
                    colorClassMap.set(safeCol, cls);
                }
                return cls;
            }
            return '';
        }

        function resolveMentionLinksInHtml(htmlStr) {
            // Disallow matching across nested <span tags so tag nesting can never corrupt
            return String(htmlStr || '').replace(
                /<span class="dc-mention" data-mention-kind="(channel|user)" data-mention-name="([^"]+)">((?:(?!<span\b)[\s\S])*?)<\/span>/g,
                (full, kind, rawEncName, innerHtml) => {
                    const decodedName = unescapeHtml(rawEncName);
                    const key = normalizeChannelKey(decodedName);
                    const cleanInner = innerHtml.replace(/\u2060/g, '');
                    const visibleInner = cleanInner.replace(/<[^>]+>/g, '').trim();
                    if (kind === 'channel') {
                        const asciiKey = key.replace(/^[^\w-]+/, '').trim();
                        const chUrl = safeHttpUrl(linkCache.channels[key] || (asciiKey ? linkCache.channels[asciiKey] : ''));
                        if (chUrl) {
                            const hasHash = /^#/.test(visibleInner) || /^Server Guide$/i.test(visibleInner);
                            return '<a class="dc-mention dc-mention-link" href="' + escapeHtml(chUrl) + '" target="_blank" rel="noopener noreferrer">' + (hasHash ? '' : '#') + cleanInner + '</a>';
                        }
                        return '<span class="dc-mention">' + cleanInner + '</span>';
                    }
                    // User or role mention: link to Discord profile if ID known, else clickable participant filter or text search
                    const uUrl = safeHttpUrl(linkCache.users[decodedName.toLowerCase()] || '');
                    if (uUrl) {
                        return '<a class="dc-mention dc-mention-link" href="' + escapeHtml(uUrl) + '" target="_blank" rel="noopener noreferrer" title="Open Discord profile">' + cleanInner + '</a>';
                    }
                    const isParticipant = authorsLowerSet.has(decodedName.toLowerCase());
                    const tipLabel = isParticipant
                        ? ('Filter archive by ' + decodedName)
                        : ('Search archive for @' + decodedName);
                    return '<span class="dc-mention dc-mention-filter" role="button" tabindex="0" data-filter-author="' + escapeHtml(decodedName) + '" title="' + escapeHtml(tipLabel) + '">' + cleanInner + '</span>';
                }
            );
        }

        const firstTs = sorted.length && sorted[0].isoTs ? formatLocal24h(sorted[0].isoTs) : '';
        const lastTs = sorted.length && sorted[sorted.length - 1].isoTs ? formatLocal24h(sorted[sorted.length - 1].isoTs) : '';
        const rangeLabel = firstTs && lastTs ? (firstTs + ' — ' + lastTs) : formatLocal24h(now.toISOString());

        const authorMeta = Object.create(null);
        const rows = [];
        let prevDateKey = '';
        let prevAuthor = '';
        let prevEpochMs = 0;

        for (const msg of sorted) {
            const dateKey = getLocalDateKey(msg.isoTs);
            if (dateKey && dateKey !== prevDateKey) {
                const divLabel = formatDateDivider(msg.isoTs);
                if (divLabel) {
                    rows.push('<div class="date-divider"><span>' + escapeHtml(divLabel) + '</span></div>');
                }
                prevDateKey = dateKey;
                prevAuthor = '';
                prevEpochMs = 0;
            }

            const epochMs = msg.isoTs ? Date.parse(msg.isoTs) : 0;
            const dispAuthor = maybeRedact(msg.author || 'Unknown');
            const isGrouped =
                !msg.isSystem &&
                !msg.replyMeta &&
                dispAuthor === prevAuthor &&
                prevEpochMs > 0 &&
                epochMs > 0 &&
                (epochMs - prevEpochMs) < 7 * 60 * 1000;

            let contentHtml = msg.bodyHtml || escapeHtml(msg.body || '').replace(/\n/g, '<br>');
            contentHtml = resolveMentionLinksInHtml(contentHtml);
            if (state.redactSecrets) {
                contentHtml = redactSerializedHtml(contentHtml);
            }

            const safeAuthor = escapeHtml(dispAuthor);
            const fullTs = formatDiscordDateTime(msg.isoTs) || msg.displayTs || '';
            const shortTs = formatDiscordTime(msg.isoTs) || msg.displayTs || '';

            if (msg.isSystem) {
                rows.push(
                    '<article class="msg system-msg" id="msg-' + escapeHtml(msg.id) + '" data-author="System">' +
                        '<div class="sys-icon" aria-hidden="true">&#8594;</div>' +
                        '<div class="msg-main">' +
                            '<span class="sys-body">' + contentHtml + '</span>' +
                            '<time class="msg-ts">' + escapeHtml(fullTs) + '</time>' +
                        '</div>' +
                    '</article>'
                );
                prevAuthor = '';
                prevEpochMs = 0;
                continue;
            }

            prevAuthor = dispAuthor;
            prevEpochMs = epochMs;

            // Reply bar (keyboard-focusable button when jump target is available)
            let replyHtml = '';
            if (msg.replyMeta) {
                const rText = maybeRedact(msg.replyMeta.text || '');
                const safeRAvatar = safeHttpUrl(msg.replyMeta.avatarUrl);
                const rAvatar = safeRAvatar
                    ? '<img class="reply-avatar" src="' + escapeHtml(safeRAvatar) + '" alt="" loading="lazy">'
                    : '';
                const targetAttrs = msg.replyMeta.targetId
                    ? ' data-jump="msg-' + escapeHtml(msg.replyMeta.targetId) + '" role="button" tabindex="0" aria-label="Jump to replied message"'
                    : '';
                replyHtml =
                    '<div class="reply-row"' + targetAttrs + '>' +
                        '<span class="reply-spine" aria-hidden="true"></span>' +
                        rAvatar +
                        '<span class="reply-text">' + escapeHtml(rText) + '</span>' +
                    '</div>';
            }

            // Deduplicated author role class & profile metadata (used for lazy Compact/Cozy hydration)
            const roleStyleCls = getRoleStyleClass(msg.authorGradient, msg.authorColor);
            const authorExtraCls = roleStyleCls ? (' ' + roleStyleCls) : '';
            const authorProfileUrl = safeHttpUrl(linkCache.users[(msg.author || '').toLowerCase()] || '');
            const badgeText = msg.badge ? maybeRedact(msg.badge) : '';
            const badgeHtml = badgeText ? '<span class="bot-badge">' + escapeHtml(badgeText) + '</span>' : '';
            const hue = avatarFallbackHue(dispAuthor);
            const initialChar = (dispAuthor || '?').slice(0, 1).toUpperCase();
            const initial = escapeHtml(initialChar);

            if (!authorMeta[dispAuthor]) {
                authorMeta[dispAuthor] = {
                    c: roleStyleCls,
                    u: authorProfileUrl,
                    b: badgeText,
                    h: hue,
                    i: initialChar
                };
            }

            const msgPermalink = channelBaseUrl ? (channelBaseUrl + '/' + msg.id) : '';
            const safePermalink = escapeHtml(msgPermalink);
            const authorTagHtml = authorProfileUrl
                ? '<a class="author author-link' + authorExtraCls + '" href="' + escapeHtml(authorProfileUrl) + '" target="_blank" rel="noopener noreferrer" title="Open Discord profile">' + safeAuthor + '</a>'
                : '<span class="author' + authorExtraCls + '">' + safeAuthor + '</span>';

            // Single-DOM layout: emit ONLY the active layout's header/gutter nodes; lazy-hydrate alternate layout on toggle
            let gutterHtml = '';
            let cozyHeaderHtml = '';
            let bodyBlock = '';
            const safeAvatarUrl = safeHttpUrl(msg.avatarUrl);

            if (defaultCompactLayout) {
                const compactTsEl = msgPermalink
                    ? '<a class="compact-gutter-ts msg-ts-link" href="' + safePermalink + '" target="_blank" rel="noopener noreferrer" data-full="' + escapeHtml(fullTs) + '" title="Open message in Discord (' + escapeHtml(fullTs) + ')">' + escapeHtml(shortTs) + '</a>'
                    : '<time class="compact-gutter-ts" data-full="' + escapeHtml(fullTs) + '" title="' + escapeHtml(fullTs) + '">' + escapeHtml(shortTs) + '</time>';
                gutterHtml = '<div class="gutter">' + compactTsEl + '</div>';
                const compactAuthorPrefix = '<span class="compact-prefix">' + authorTagHtml + badgeHtml + '</span>';
                bodyBlock = contentHtml
                    ? '<div class="msg-body">' + compactAuthorPrefix + contentHtml + '</div>'
                    : '<div class="msg-body compact-only-head">' + compactAuthorPrefix + '</div>';
            } else {
                let cozyAvatarInner = '';
                if (isGrouped) {
                    cozyAvatarInner = msgPermalink
                        ? '<a class="cozy-hover-ts msg-ts-link" href="' + safePermalink + '" target="_blank" rel="noopener noreferrer" title="Open message in Discord (' + escapeHtml(fullTs) + ')">' + escapeHtml(shortTs) + '</a>'
                        : '<span class="cozy-hover-ts" title="' + escapeHtml(fullTs) + '">' + escapeHtml(shortTs) + '</span>';
                } else if (safeAvatarUrl) {
                    cozyAvatarInner =
                        '<img class="avatar" src="' + escapeHtml(safeAvatarUrl) + '" alt="' + safeAuthor + '" loading="lazy" data-hue="' + hue + '" data-init="' + initial + '">';
                } else {
                    cozyAvatarInner = '<div class="avatar-fallback" style="background:hsl(' + hue + ',45%,42%)">' + initial + '</div>';
                }
                gutterHtml = '<div class="gutter"><div class="cozy-gutter">' + cozyAvatarInner + '</div></div>';

                const fullTsEl = msgPermalink
                    ? '<a class="msg-ts msg-ts-link" href="' + safePermalink + '" target="_blank" rel="noopener noreferrer" data-short="' + escapeHtml(shortTs) + '" title="Open message in Discord">' + escapeHtml(fullTs) + '</a>'
                    : '<time class="msg-ts" data-short="' + escapeHtml(shortTs) + '">' + escapeHtml(fullTs) + '</time>';
                cozyHeaderHtml = !isGrouped
                    ? '<div class="msg-head">' + authorTagHtml + badgeHtml + fullTsEl + '</div>'
                    : '';
                bodyBlock = contentHtml
                    ? '<div class="msg-body">' + contentHtml + '</div>'
                    : '<div class="msg-body compact-only-head"></div>';
            }

            // Attachments
            let attHtml = '';
            if (msg.attachments && msg.attachments.length) {
                const parts = [];
                for (const att of msg.attachments) {
                    const cleanUrl = safeHttpUrl(maybeRedact(att.url));
                    if (!cleanUrl) {
                        continue;
                    }
                    const sUrl = escapeHtml(cleanUrl);
                    const sName = escapeHtml(maybeRedact(att.name || 'attachment'));
                    if (att.type === 'image') {
                        parts.push(
                            '<div class="att-img-wrap">' +
                                '<a href="' + sUrl + '" target="_blank" rel="noopener noreferrer" class="att-img-link">' +
                                    '<img class="att-img" src="' + sUrl + '" alt="' + sName + '" loading="lazy">' +
                                '</a>' +
                            '</div>'
                        );
                    } else if (att.type === 'gif') {
                        // Lazy-loaded & viewport-played via IntersectionObserver (no upfront preload="auto" storm)
                        parts.push(
                            '<div class="att-gif-wrap">' +
                                '<video class="att-gif" loop muted playsinline preload="none" src="' + sUrl + '" aria-label="' + sName + '"></video>' +
                            '</div>'
                        );
                    } else if (att.type === 'video') {
                        parts.push(
                            '<div class="att-video-wrap">' +
                                '<video class="att-video" controls preload="metadata" src="' + sUrl + '"></video>' +
                                '<div class="att-caption"><a class="dc-link" href="' + sUrl + '" target="_blank" rel="noopener noreferrer">' + sName + '</a></div>' +
                            '</div>'
                        );
                    } else if (att.type === 'audio') {
                        parts.push(
                            '<div class="att-file">' +
                                '<audio controls preload="metadata" src="' + sUrl + '"></audio>' +
                                '<a class="dc-link" href="' + sUrl + '" target="_blank" rel="noopener noreferrer">' + sName + '</a>' +
                            '</div>'
                        );
                    } else {
                        parts.push(
                            '<div class="att-file">' +
                                '<span class="file-icon" aria-hidden="true">&#128196;</span>' +
                                '<a class="dc-link" href="' + sUrl + '" target="_blank" rel="noopener noreferrer">' + sName + '</a>' +
                            '</div>'
                        );
                    }
                }
                if (parts.length) {
                    attHtml = '<div class="att-list">' + parts.join('') + '</div>';
                }
            }

            // Embeds (all fields redacted prior to escaping; border color allowlist-sanitized; includes structured embed fields)
            let embedHtml = '';
            if (msg.embeds && msg.embeds.length) {
                const eParts = [];
                for (const emb of msg.embeds) {
                    const border = sanitizeCssColor(emb.color) || '#4e5058';
                    const eProv = maybeRedact(emb.provider || '');
                    const eAuth = maybeRedact(emb.author || '');
                    const eTitle = maybeRedact(emb.title || '');
                    const eTitleUrl = safeHttpUrl(maybeRedact(emb.titleUrl || ''));
                    const eDesc = maybeRedact(emb.description || '');
                    const eFoot = maybeRedact(emb.footer || '');
                    const eThumb = safeHttpUrl(emb.thumbnailUrl || '');
                    const eImg = safeHttpUrl(emb.imageUrl || '');

                    const prov = eProv ? '<div class="emb-provider">' + escapeHtml(eProv) + '</div>' : '';
                    const auth = eAuth ? '<div class="emb-author">' + escapeHtml(eAuth) + '</div>' : '';
                    const ttl = eTitle
                        ? (eTitleUrl
                            ? '<a class="emb-title dc-link" href="' + escapeHtml(eTitleUrl) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(eTitle) + '</a>'
                            : '<div class="emb-title">' + escapeHtml(eTitle) + '</div>')
                        : '';
                    const desc = eDesc ? '<div class="emb-desc">' + linkifyEscapedText(escapeHtml(eDesc)).replace(/\n/g, '<br>') + '</div>' : '';
                    let fieldsHtml = '';
                    if (emb.fields && emb.fields.length) {
                        const fParts = emb.fields.map((fld) => {
                            const fn = maybeRedact(fld.name || '');
                            const fv = maybeRedact(fld.value || '');
                            return '<div class="emb-field">' +
                                (fn ? '<div class="emb-field-name">' + escapeHtml(fn) + '</div>' : '') +
                                (fv ? '<div class="emb-field-val">' + linkifyEscapedText(escapeHtml(fv)).replace(/\n/g, '<br>') + '</div>' : '') +
                            '</div>';
                        });
                        fieldsHtml = '<div class="emb-fields">' + fParts.join('') + '</div>';
                    }
                    const thumb = eThumb ? '<img class="emb-thumb" src="' + escapeHtml(eThumb) + '" alt="" loading="lazy">' : '';
                    const img = eImg ? '<img class="emb-img" src="' + escapeHtml(eImg) + '" alt="" loading="lazy">' : '';
                    const foot = eFoot ? '<div class="emb-footer">' + escapeHtml(eFoot) + '</div>' : '';

                    eParts.push(
                        '<div class="dc-embed" style="border-left-color:' + escapeHtml(border) + '">' +
                            '<div class="emb-grid">' +
                                '<div class="emb-text">' + prov + auth + ttl + desc + fieldsHtml + '</div>' +
                                thumb +
                            '</div>' +
                            img + foot +
                        '</div>'
                    );
                }
                embedHtml = '<div class="embed-list">' + eParts.join('') + '</div>';
            }

            // Server Invite Cards
            let inviteHtml = '';
            if (msg.invites && msg.invites.length) {
                const iParts = msg.invites.map((inv) => {
                    const invName = maybeRedact(inv.name || 'Discord Server');
                    const invBanner = safeHttpUrl(inv.bannerUrl || '');
                    const invIcon = safeHttpUrl(inv.iconUrl || '');
                    const invUrl = safeHttpUrl(maybeRedact(inv.url || ''));
                    const banner = invBanner
                        ? '<div class="inv-banner"><img src="' + escapeHtml(invBanner) + '" alt="" loading="lazy"></div>'
                        : '';
                    const icon = invIcon
                        ? '<img class="inv-icon" src="' + escapeHtml(invIcon) + '" alt="' + escapeHtml(invName) + '" loading="lazy">'
                        : '<div class="inv-icon inv-icon-fb">' + escapeHtml(invName.slice(0, 1).toUpperCase()) + '</div>';
                    const stats = [];
                    if (inv.onlineText) {
                        stats.push('<span class="inv-stat"><span class="inv-dot online" aria-hidden="true"></span>' + escapeHtml(inv.onlineText) + '</span>');
                    }
                    if (inv.membersText) {
                        stats.push('<span class="inv-stat"><span class="inv-dot total" aria-hidden="true"></span>' + escapeHtml(inv.membersText) + '</span>');
                    }
                    const statsHtml = stats.length ? '<div class="inv-stats">' + stats.join('') + '</div>' : '';
                    const estHtml = inv.estText ? '<div class="inv-est">' + escapeHtml(inv.estText) + '</div>' : '';
                    const invDesc = maybeRedact(inv.description || '');
                    const descHtml = invDesc ? '<div class="inv-desc">' + escapeHtml(invDesc) + '</div>' : '';
                    const btnHtml = invUrl
                        ? '<a class="inv-btn" href="' + escapeHtml(invUrl) + '" target="_blank" rel="noopener noreferrer">Join</a>'
                        : '';

                    return (
                        '<div class="dc-invite">' +
                            banner +
                            '<div class="inv-body">' +
                                '<div class="inv-head">' +
                                    icon +
                                    '<div class="inv-meta">' +
                                        '<div class="inv-name">' + escapeHtml(invName) + '</div>' +
                                        statsHtml +
                                        estHtml +
                                    '</div>' +
                                '</div>' +
                                descHtml +
                                btnHtml +
                            '</div>' +
                        '</div>'
                    );
                });
                inviteHtml = '<div class="invite-list">' + iParts.join('') + '</div>';
            }

            // Reactions
            let rxHtml = '';
            if (msg.reactions && msg.reactions.length) {
                const rParts = msg.reactions.map((rx) => {
                    const rxSrc = ensureAnimatedEmojiUrl(rx.emojiSrc);
                    const icon = rxSrc
                        ? '<img class="rx-emoji" src="' + escapeHtml(rxSrc) + '" alt="' + escapeHtml(rx.emojiAlt) + '" loading="lazy">'
                        : '<span>' + escapeHtml(rx.emojiAlt) + '</span>';
                    return '<span class="rx-pill">' + icon + '<span class="rx-count">' + escapeHtml(rx.count) + '</span></span>';
                });
                rxHtml = '<div class="rx-row">' + rParts.join('') + '</div>';
            }

            rows.push(
                '<article class="msg' + (isGrouped ? ' grouped' : '') + (replyHtml ? ' has-reply' : '') + '" id="msg-' + escapeHtml(msg.id) + '" data-author="' + safeAuthor + '">' +
                    replyHtml +
                    '<div class="msg-row">' +
                        gutterHtml +
                        '<div class="msg-main">' +
                            cozyHeaderHtml +
                            bodyBlock +
                            attHtml +
                            embedHtml +
                            inviteHtml +
                            rxHtml +
                        '</div>' +
                    '</div>' +
                '</article>'
            );
        }

        // Emit deduplicated role color/gradient rules once in <style>
        const roleCssLines = [];
        for (const [grad, cls] of gradientClassMap.entries()) {
            roleCssLines.push('.author.' + cls + '{background-image:' + grad + '}');
        }
        for (const [col, cls] of colorClassMap.entries()) {
            roleCssLines.push('.author.' + cls + '{color:' + col + '}');
        }
        const roleCssBlock = roleCssLines.join('\n');

        const safeAuthorMetaJson = JSON.stringify(authorMeta)
            .replace(/</g, '\\u003c')
            .replace(/>/g, '\\u003e')
            .replace(/\u2028/g, '\\u2028')
            .replace(/\u2029/g, '\\u2029');

        const authorOptions = ['<option value="">All participants (' + authors.length + ')</option>']
            .concat(authors.map((a) => '<option value="' + escapeHtml(a) + '">' + escapeHtml(a) + '</option>'))
            .join('');
        const initialBodyClass = defaultCompactLayout ? 'layout-compact' : '';
        const initialLayoutLabel = defaultCompactLayout ? 'Cozy' : 'Compact';

        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>#${escapeHtml(cleanTitle)} — Discord Archive</title>
<style>
:root {
    --bg: #070709;
    --bg-header: #0d0e11;
    --bg-hover: rgba(255, 255, 255, 0.035);
    --bg-card: #121318;
    --bg-code: #0f1014;
    --border: #23252c;
    --rx-bg: #171921;
    --rx-border: #2a2d38;
    --text: #eef0f4;
    --text-strong: #ffffff;
    --muted: #8b919d;
    --link: #00a8fc;
    --sys-icon: #2dc770;
    --mention-bg: rgba(88, 101, 242, 0.30);
    --mention-fg: #c9cdfb;
    --accent: #5865f2;
    --highlight: rgba(240, 178, 50, 0.16);
}
body.theme-ash {
    --bg: #313338;
    --bg-header: #2b2d31;
    --bg-hover: #2e3035;
    --bg-card: #2b2d31;
    --bg-code: #1e1f22;
    --border: #3f4147;
    --rx-bg: #2b2d31;
    --rx-border: #3f4147;
    --text: #dbdee1;
    --text-strong: #f2f3f5;
    --muted: #9ea5ae;
    --link: #00a8fc;
    --sys-icon: #2dc770;
    --mention-bg: rgba(88, 101, 242, 0.28);
    --mention-fg: #c9cdfb;
}
body.theme-light {
    --bg: #ffffff;
    --bg-header: #f2f3f5;
    --bg-hover: #f7f7f8;
    --bg-card: #f2f3f5;
    --bg-code: #ebedef;
    --border: #dcdfe4;
    --rx-bg: #f2f3f5;
    --rx-border: #d4d7dc;
    --text: #2e3035;
    --text-strong: #060607;
    --muted: #5c5e66;
    --link: #005cc5;
    --sys-icon: #197a41;
    --mention-bg: rgba(88, 101, 242, 0.15);
    --mention-fg: #4752c4;
}
* { box-sizing: border-box; }
html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: "Segoe UI", "gg sans", "Inter", -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
    font-size: 15px;
    line-height: 1.42;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
}
.skip-link {
    position: absolute;
    left: -9999px;
    top: 4px;
    z-index: 100;
    background: var(--accent);
    color: #fff;
    padding: 6px 12px;
    border-radius: 6px;
    font-weight: 600;
    text-decoration: none;
}
.skip-link:focus {
    left: 12px;
}
:is(a, button, input, select, [tabindex="0"]):focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
}
.topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 18px;
    background: var(--bg-header);
    border-bottom: 1px solid var(--border);
}
.channel-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}
.channel-title {
    margin: 0;
    font-size: 15.5px;
    font-weight: 700;
    color: var(--text-strong);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.channel-sub {
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}
.controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
}
.controls input, .controls select, .controls button {
    min-block-size: 32px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg-code);
    color: var(--text);
    font-size: 13px;
    padding: 4px 10px;
}
.controls input { width: 200px; max-width: 100%; }
.controls select { max-width: min(260px, 100%); }
.controls button {
    cursor: pointer;
    font-weight: 500;
}
.controls button:hover {
    border-color: var(--accent);
}
.chat {
    max-width: 1020px;
    margin: 0 auto;
    padding: 14px 0 64px;
}
.date-divider {
    display: flex;
    align-items: center;
    margin: 18px 16px 8px;
    color: var(--muted);
    font-size: 12px;
    font-weight: 600;
}
.date-divider.hidden {
    display: none;
}
.date-divider::before, .date-divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--border);
}
.date-divider span {
    padding: 0 10px;
}
.msg {
    padding: 2px 16px;
    transition: background-color 120ms ease;
}
/* Defer layout/paint for below-the-fold messages (leave initial ~30 above-the-fold messages eager) */
.msg:nth-of-type(n+31) {
    content-visibility: auto;
    contain-intrinsic-size: auto none auto 48px;
}
.msg:not(.grouped) {
    margin-top: 12px;
}
.msg:hover {
    background: var(--bg-hover);
}
.msg.flash {
    background: var(--highlight);
}
.msg.hidden {
    display: none;
}
.msg-row {
    display: flex;
    align-items: flex-start;
    gap: 14px;
}
.gutter {
    width: 40px;
    flex-shrink: 0;
    display: flex;
    justify-content: center;
}
.cozy-gutter {
    display: flex;
    justify-content: center;
    width: 100%;
}
.compact-gutter-ts, .compact-prefix {
    display: none;
}
.compact-only-head {
    display: none;
}
.avatar, .avatar-fallback {
    width: 40px;
    height: 40px;
    border-radius: 50%;
    object-fit: cover;
    margin-top: 2px;
}
.avatar-fallback {
    display: flex;
    align-items: center;
    justify-content: center;
    color: #fff;
    font-weight: 700;
    font-size: 16px;
}
.cozy-hover-ts {
    font-size: 11px;
    color: transparent;
    padding-top: 3px;
    text-align: right;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}
.msg:hover .cozy-hover-ts,
.cozy-hover-ts:focus-visible {
    color: var(--muted);
}
.msg-main {
    min-width: 0;
    flex: 1;
}
.msg-head {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 2px;
}
.author {
    font-weight: 600;
    color: var(--text-strong);
}
.author.role-gradient {
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
}
body.theme-light .author.role-gradient {
    filter: brightness(0.68) saturate(1.25);
}
${roleCssBlock}
.bot-badge {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--accent);
    color: #fff;
    vertical-align: middle;
    margin-left: 4px;
}
.msg-ts {
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}

/* Compact Mode (matches Discord Compact appearance with unified single-DOM markup) */
body.layout-compact .msg {
    padding: 2px 16px;
    margin-top: 0 !important;
}
body.layout-compact .msg.has-reply {
    margin-top: 6px !important;
}
body.layout-compact .msg-row {
    gap: 10px;
}
body.layout-compact .gutter {
    width: 58px;
    justify-content: flex-end;
}
body.layout-compact .msg:not(.grouped) .cozy-gutter,
body.layout-compact .msg-head .msg-ts {
    display: none;
}
body.layout-compact .msg.grouped .cozy-gutter {
    justify-content: flex-end;
}
body.layout-compact .msg.grouped .cozy-hover-ts {
    color: var(--muted);
}
body.layout-compact .msg-head {
    display: inline;
    margin-right: 7px;
    margin-bottom: 0;
}
body.layout-compact .msg-body {
    display: inline;
}
body.layout-compact .compact-gutter-ts {
    display: inline-block;
    font-size: 11px;
    color: var(--muted);
    padding-top: 3px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}
body.layout-compact .compact-prefix {
    display: inline;
    margin-right: 7px;
}
body.layout-compact .compact-only-head {
    display: inline;
}
body.layout-compact .msg-body > .dc-block:first-of-type {
    display: inline;
}
body.layout-compact .reply-row {
    margin-left: 34px;
}

.reply-row {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-left: 20px;
    margin-bottom: 2px;
    font-size: 13px;
    color: var(--muted);
    cursor: pointer;
    overflow: hidden;
    border-radius: 4px;
}
.reply-spine {
    width: 28px;
    height: 11px;
    border-left: 2px solid var(--border);
    border-top: 2px solid var(--border);
    border-top-left-radius: 6px;
    flex-shrink: 0;
    margin-top: 5px;
}
.reply-avatar {
    width: 16px;
    height: 16px;
    border-radius: 50%;
    flex-shrink: 0;
}
.reply-text {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.reply-row:hover .reply-text {
    color: var(--text);
}
.msg-body {
    word-wrap: break-word;
    overflow-wrap: anywhere;
}
.dc-block {
    margin: 0;
}
.dc-h1 {
    font-size: 22px;
    font-weight: 700;
    line-height: 1.25;
    color: var(--text-strong);
    margin: 8px 0 4px;
}
.dc-h2 {
    font-size: 18px;
    font-weight: 700;
    line-height: 1.3;
    color: var(--text-strong);
    margin: 6px 0 3px;
}
.dc-h3 {
    font-size: 16px;
    font-weight: 700;
    line-height: 1.35;
    color: var(--text-strong);
    margin: 4px 0 2px;
}
.dc-link {
    color: var(--link);
    text-decoration: none;
}
.dc-link:hover {
    text-decoration: underline;
}
.dc-mention {
    background: var(--mention-bg);
    color: var(--mention-fg);
    border-radius: 4px;
    padding: 0 4px;
    font-weight: 500;
    text-decoration: none;
}
a.dc-mention-link:hover,
.dc-mention-filter:hover {
    background: var(--accent);
    color: #ffffff;
    text-decoration: none;
    cursor: pointer;
}
a.author-link {
    text-decoration: none;
}
a.author-link:hover {
    text-decoration: underline;
}
.channel-title-link {
    color: inherit;
    text-decoration: none;
}
.channel-title-link:hover {
    text-decoration: underline;
}
a.msg-ts-link {
    text-decoration: none;
}
a.msg-ts-link:hover {
    color: var(--text);
    text-decoration: underline;
}
.dc-spoiler {
    background: #1e1f22;
    color: transparent;
    border-radius: 3px;
    padding: 0 3px;
    cursor: pointer;
}
.dc-spoiler.revealed {
    background: rgba(255, 255, 255, 0.08);
    color: inherit;
}
body.theme-light .dc-spoiler.revealed {
    background: rgba(0, 0, 0, 0.08);
}
.edited-tag {
    font-size: 11px;
    color: var(--muted);
}
.inline-code {
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 0 4px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 0.88em;
}
.code-wrap {
    margin: 6px 0;
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow: hidden;
}
.code-lang {
    font-size: 11px;
    color: var(--muted);
    padding: 3px 10px;
    border-bottom: 1px solid var(--border);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}
.code-wrap pre {
    margin: 0;
    padding: 10px 12px;
    overflow-x: auto;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 13px;
    line-height: 1.45;
}
.dc-quote {
    margin: 4px 0;
    padding: 2px 0 2px 12px;
    border-left: 4px solid var(--border);
}
.dc-list {
    margin: 4px 0 4px 20px;
    padding: 0;
}
.dc-emoji {
    width: 1.35em;
    height: 1.35em;
    vertical-align: -0.25em;
    object-fit: contain;
}
.dc-emoji.jumbo {
    width: 44px;
    height: 44px;
}
.emoji-fb {
    font-size: 0.9em;
    color: var(--muted);
}
.system-msg {
    display: flex;
    align-items: center;
    gap: 14px;
    color: var(--muted);
    font-size: 13.5px;
    margin-top: 8px;
}
.sys-icon {
    width: 40px;
    text-align: center;
    color: var(--sys-icon);
    font-weight: 700;
}
body.layout-compact .sys-icon {
    width: 58px;
    text-align: right;
}
.sys-body {
    margin-right: 8px;
}
.att-list, .embed-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 6px;
}
.att-img {
    max-width: min(520px, 100%);
    max-height: 380px;
    border-radius: 8px;
    border: 1px solid var(--border);
    display: block;
}
.att-gif {
    max-width: min(440px, 100%);
    max-height: 360px;
    border-radius: 8px;
    display: block;
    background: transparent;
}
.att-video {
    max-width: min(540px, 100%);
    max-height: 360px;
    border-radius: 8px;
    background: #000;
}
.att-caption {
    font-size: 12px;
    margin-top: 3px;
}
.att-file {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 8px;
    max-width: min(460px, 100%);
    min-width: 0;
    font-size: 13.5px;
}
.att-file a {
    min-width: 0;
    overflow-wrap: anywhere;
}
.media-expired {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 8px 12px;
    max-width: min(460px, 100%);
    background: var(--bg-card);
    border: 1px dashed var(--border);
    border-radius: 8px;
    font-size: 12.5px;
    color: var(--muted);
}
.dc-embed {
    max-width: min(520px, 100%);
    background: var(--bg-card);
    border-left: 4px solid #4e5058;
    border-radius: 4px;
    padding: 10px 14px;
}
.emb-grid {
    display: flex;
    gap: 12px;
    justify-content: space-between;
}
.emb-text {
    min-width: 0;
    flex: 1;
}
.emb-provider, .emb-footer {
    font-size: 12px;
    color: var(--muted);
}
.emb-author {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-strong);
    margin-top: 2px;
}
.emb-title {
    display: block;
    font-weight: 600;
    margin: 4px 0;
}
.emb-desc {
    font-size: 13.5px;
    color: var(--text);
}
.emb-fields {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 8px 12px;
    margin-top: 8px;
}
.emb-field-name {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-strong);
    margin-bottom: 2px;
}
.emb-field-val {
    font-size: 13px;
    color: var(--text);
}
.emb-thumb {
    width: 72px;
    height: 72px;
    object-fit: cover;
    border-radius: 6px;
    flex-shrink: 0;
}
.emb-img {
    max-width: 100%;
    max-height: 300px;
    border-radius: 6px;
    margin-top: 8px;
    display: block;
}
.invite-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 6px;
}
.dc-invite {
    max-width: min(340px, 100%);
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
}
.inv-banner {
    width: 100%;
    height: 76px;
    overflow: hidden;
    background: var(--bg-code);
}
.inv-banner img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
}
.inv-body {
    padding: 12px 14px 14px;
}
.inv-head {
    display: flex;
    align-items: center;
    gap: 12px;
}
.inv-icon {
    width: 48px;
    height: 48px;
    border-radius: 14px;
    object-fit: cover;
    flex-shrink: 0;
    background: var(--bg-code);
}
.inv-icon-fb {
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 18px;
    color: var(--text-strong);
}
.inv-meta {
    min-width: 0;
    flex: 1;
}
.inv-name {
    font-size: 15px;
    font-weight: 700;
    color: var(--text-strong);
    line-height: 1.25;
}
.inv-stats {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 3px;
    font-size: 12px;
    color: var(--muted);
}
.inv-stat {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}
.inv-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    display: inline-block;
}
.inv-dot.online { background: #23a55a; }
.inv-dot.total { background: #80848e; }
.inv-est {
    font-size: 11.5px;
    color: var(--muted);
    margin-top: 2px;
}
.inv-desc {
    margin-top: 10px;
    font-size: 13px;
    color: var(--text);
    line-height: 1.4;
}
.inv-btn {
    display: block;
    margin-top: 12px;
    padding: 8px 14px;
    border-radius: 6px;
    background: #248046;
    color: #fff;
    font-size: 13.5px;
    font-weight: 600;
    text-align: center;
    text-decoration: none;
}
.inv-btn:hover {
    background: #1a6334;
}
.rx-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 5px;
}
.rx-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 7px;
    background: var(--rx-bg);
    border: 1px solid var(--rx-border);
    border-radius: 8px;
    font-size: 12.5px;
    font-variant-numeric: tabular-nums;
}
.rx-emoji {
    width: 17px;
    height: 17px;
    object-fit: contain;
}
@media (max-width: 640px) {
    .topbar {
        position: static;
        padding: 10px 12px;
    }
    .controls {
        width: 100%;
    }
    .controls input, .controls select {
        flex: 1 1 140px;
        width: auto;
        min-width: 0;
        max-width: 100%;
    }
    .msg {
        padding: 2px 10px;
    }
    .msg-row {
        gap: 10px;
    }
    .gutter {
        width: 34px;
    }
    .avatar, .avatar-fallback {
        width: 34px;
        height: 34px;
        font-size: 14px;
    }
    .reply-row {
        margin-left: 8px;
    }
    .date-divider {
        margin: 14px 10px 6px;
    }
}
@media (pointer: coarse) {
    .controls input, .controls select, .controls button {
        min-block-size: 44px;
        min-inline-size: 44px;
        font-size: 14px;
    }
    .inv-btn {
        min-block-size: 44px;
        display: flex;
        align-items: center;
        justify-content: center;
    }
}
@media (prefers-reduced-motion: reduce) {
    .msg { transition: none; }
}
@media print {
    :root, body, body.theme-ash, body.theme-light {
        --bg: #ffffff;
        --bg-header: #ffffff;
        --bg-hover: transparent;
        --bg-card: #ffffff;
        --bg-code: #f5f5f5;
        --border: #666666;
        --rx-bg: #ffffff;
        --rx-border: #666666;
        --text: #111111;
        --text-strong: #000000;
        --muted: #444444;
        --link: #111111;
        --sys-icon: #111111;
        --mention-bg: transparent;
        --mention-fg: #111111;
        --accent: #222222;
    }
    html, body {
        background: #ffffff !important;
        color: #111111 !important;
        font-size: 11pt;
    }
    .skip-link, .controls { display: none !important; }
    .topbar {
        position: static;
        border-bottom: 1.5pt solid #333333;
        background: #ffffff !important;
        padding: 0 0 8pt;
    }
    .msg {
        content-visibility: visible !important;
        contain-intrinsic-size: none !important;
        padding: 2pt 0;
    }
    .msg-head, .dc-embed, .dc-invite, .att-img-wrap { break-inside: avoid; }
    .author, .author.role-gradient {
        background-image: none !important;
        -webkit-background-clip: border-box !important;
        background-clip: border-box !important;
        color: #000000 !important;
        filter: none !important;
    }
    a.dc-link, a.emb-title { text-decoration: underline; }
    .dc-mention {
        border: 1px dashed #666666;
        background: transparent !important;
        color: #111111 !important;
    }
    .dc-spoiler {
        background: transparent !important;
        color: #111111 !important;
        border: 1px dashed #666666;
    }
    .dc-spoiler::before {
        content: "[Spoiler] ";
        font-weight: 600;
        font-size: 0.85em;
    }
    .dc-embed, .code-wrap, .dc-invite, .att-file, .rx-pill {
        background: #ffffff !important;
        border: 1px solid #444444 !important;
    }
    .dc-embed { border-left: 3pt solid #222222 !important; }
    .bot-badge {
        background: #ffffff !important;
        color: #000000 !important;
        border: 1px solid #333333;
    }
    .inv-btn {
        background: #ffffff !important;
        color: #000000 !important;
        border: 1px solid #333333;
    }
}
</style>
</head>
<body class="${initialBodyClass}" data-channel-url="${escapeHtml(channelBaseUrl)}">
<a href="#chatRoot" class="skip-link">Skip to messages</a>
<header class="topbar">
    <div class="channel-meta">
        <h1 class="channel-title">${channelBaseUrl ? '<a class="channel-title-link" href="' + escapeHtml(channelBaseUrl) + '" target="_blank" rel="noopener noreferrer"># ' + escapeHtml(cleanTitle) + '</a>' : '# ' + escapeHtml(cleanTitle)}</h1>
        <div class="channel-sub" id="metaLine" aria-live="polite">${sorted.length} messages &middot; ${escapeHtml(rangeLabel)} &middot; Captured ${escapeHtml(formatLocal24h(now.toISOString()))}</div>
    </div>
    <div class="controls">
        <input type="search" id="searchBox" placeholder="Filter messages..." aria-label="Filter messages">
        <select id="authorFilter" aria-label="Filter by participant">${authorOptions}</select>
        <button type="button" id="layoutBtn">${initialLayoutLabel}</button>
        <button type="button" id="themeBtn">Theme: Onyx</button>
    </div>
</header>
<main class="chat" id="chatRoot" tabindex="-1">
${rows.join('\n')}
</main>
<script>
(() => {
    const AUTHOR_META = ${safeAuthorMetaJson};
    const searchBox = document.getElementById('searchBox');
    const authorFilter = document.getElementById('authorFilter');
    const layoutBtn = document.getElementById('layoutBtn');
    const themeBtn = document.getElementById('themeBtn');
    const metaLine = document.getElementById('metaLine');
    const chatRoot = document.getElementById('chatRoot');
    const defaultMeta = metaLine.textContent;
    const channelBaseUrl = document.body.dataset.channelUrl || '';
    const msgs = Array.from(document.querySelectorAll('.msg'));
    const total = msgs.length;
    const themes = [
        { cls: '', label: 'Theme: Onyx' },
        { cls: 'theme-ash', label: 'Theme: Ash' },
        { cls: 'theme-light', label: 'Theme: Light' }
    ];
    let themeIdx = 0;
    let searchIndex = null;
    let filterTimer = null;
    let compactHydrated = document.body.classList.contains('layout-compact');
    let cozyHydrated = !compactHydrated;

    function buildSearchIndex() {
        if (searchIndex) return searchIndex;
        const sections = [];
        let curDivider = null;
        let curItems = [];
        for (const node of chatRoot.children) {
            if (node.classList.contains('date-divider')) {
                if (curDivider || curItems.length) {
                    sections.push({ divider: curDivider, items: curItems });
                }
                curDivider = node;
                curItems = [];
            } else if (node.classList.contains('msg')) {
                curItems.push({
                    el: node,
                    author: node.dataset.author || '',
                    text: (node.textContent || '').toLowerCase()
                });
            }
        }
        if (curDivider || curItems.length) {
            sections.push({ divider: curDivider, items: curItems });
        }
        searchIndex = sections;
        return searchIndex;
    }

    function applyFilter() {
        const q = (searchBox.value || '').trim().toLowerCase();
        const who = authorFilter.value;
        const sections = buildSearchIndex();
        let shown = 0;
        for (const sec of sections) {
            let secVisible = 0;
            for (const item of sec.items) {
                const okAuthor = !who || item.author === who;
                const okQuery = !q || item.text.includes(q);
                const vis = okAuthor && okQuery;
                item.el.classList.toggle('hidden', !vis);
                if (vis) {
                    shown++;
                    secVisible++;
                }
            }
            if (sec.divider) {
                sec.divider.classList.toggle('hidden', Boolean(q || who) && secVisible === 0);
            }
        }
        metaLine.textContent = (q || who)
            ? ('Showing ' + shown + ' of ' + total + ' messages')
            : defaultMeta;
    }

    function scheduleFilter() {
        if (filterTimer) clearTimeout(filterTimer);
        if (!searchBox.value.trim()) {
            applyFilter();
            return;
        }
        filterTimer = setTimeout(() => {
            filterTimer = null;
            applyFilter();
        }, 160);
    }

    searchBox.addEventListener('input', scheduleFilter);
    authorFilter.addEventListener('change', applyFilter);

    function createAuthorNode(name) {
        const meta = AUTHOR_META[name] || { c: '', u: '', b: '', h: 210, i: (name || '?').slice(0, 1).toUpperCase() };
        const el = document.createElement(meta.u ? 'a' : 'span');
        el.className = 'author' + (meta.u ? ' author-link' : '') + (meta.c ? (' ' + meta.c) : '');
        el.textContent = name;
        if (meta.u) {
            el.href = meta.u;
            el.target = '_blank';
            el.rel = 'noopener noreferrer';
            el.title = 'Open Discord profile';
        }
        return { el, meta };
    }

    function hydrateCompactNodes() {
        if (compactHydrated) return;
        compactHydrated = true;
        for (const msg of msgs) {
            if (msg.classList.contains('system-msg')) continue;
            const gutter = msg.querySelector('.gutter');
            const isGrouped = msg.classList.contains('grouped');
            if (!isGrouped && gutter && !gutter.querySelector('.compact-gutter-ts')) {
                const headTs = msg.querySelector('.msg-head .msg-ts');
                if (headTs) {
                    const cTs = document.createElement(headTs.tagName === 'A' ? 'a' : 'time');
                    cTs.className = 'compact-gutter-ts' + (headTs.tagName === 'A' ? ' msg-ts-link' : '');
                    cTs.textContent = headTs.dataset.short || headTs.textContent;
                    cTs.title = headTs.title || headTs.textContent;
                    if (headTs.tagName === 'A') {
                        cTs.href = headTs.href;
                        cTs.target = '_blank';
                        cTs.rel = 'noopener noreferrer';
                    }
                    gutter.appendChild(cTs);
                }
            } else if (isGrouped) {
                const body = msg.querySelector('.msg-body');
                if (body && !body.querySelector('.compact-prefix')) {
                    const who = msg.dataset.author || 'Unknown';
                    const { el, meta } = createAuthorNode(who);
                    const pref = document.createElement('span');
                    pref.className = 'compact-prefix';
                    pref.appendChild(el);
                    if (meta.b) {
                        const bd = document.createElement('span');
                        bd.className = 'bot-badge';
                        bd.textContent = meta.b;
                        pref.appendChild(bd);
                    }
                    body.insertBefore(pref, body.firstChild);
                }
            }
        }
    }

    function hydrateCozyNodes() {
        if (cozyHydrated) return;
        cozyHydrated = true;
        for (const msg of msgs) {
            if (msg.classList.contains('system-msg')) continue;
            const who = msg.dataset.author || 'Unknown';
            const { el, meta } = createAuthorNode(who);
            const gutter = msg.querySelector('.gutter');
            const cTs = gutter ? gutter.querySelector('.compact-gutter-ts') : null;
            const isGrouped = msg.classList.contains('grouped');
            if (gutter && !gutter.querySelector('.cozy-gutter')) {
                const cg = document.createElement('div');
                cg.className = 'cozy-gutter';
                if (isGrouped) {
                    const ht = document.createElement(cTs && cTs.tagName === 'A' ? 'a' : 'span');
                    ht.className = 'cozy-hover-ts' + (cTs && cTs.tagName === 'A' ? ' msg-ts-link' : '');
                    ht.textContent = cTs ? cTs.textContent : '';
                    ht.title = cTs ? cTs.title : '';
                    if (cTs && cTs.tagName === 'A') {
                        ht.href = cTs.href;
                        ht.target = '_blank';
                        ht.rel = 'noopener noreferrer';
                    }
                    cg.appendChild(ht);
                } else {
                    const fb = document.createElement('div');
                    fb.className = 'avatar-fallback';
                    fb.style.background = 'hsl(' + meta.h + ',45%,42%)';
                    fb.textContent = meta.i;
                    cg.appendChild(fb);
                }
                gutter.insertBefore(cg, gutter.firstChild);
            }
            const main = msg.querySelector('.msg-main');
            if (!isGrouped && main && !main.querySelector('.msg-head')) {
                const head = document.createElement('div');
                head.className = 'msg-head';
                head.appendChild(el);
                if (meta.b) {
                    const bd = document.createElement('span');
                    bd.className = 'bot-badge';
                    bd.textContent = meta.b;
                    head.appendChild(bd);
                }
                if (cTs) {
                    const ft = document.createElement(cTs.tagName === 'A' ? 'a' : 'time');
                    ft.className = 'msg-ts' + (cTs.tagName === 'A' ? ' msg-ts-link' : '');
                    ft.textContent = cTs.dataset.full || cTs.textContent;
                    ft.dataset.short = cTs.textContent;
                    if (cTs.tagName === 'A') {
                        ft.href = cTs.href;
                        ft.target = '_blank';
                        ft.rel = 'noopener noreferrer';
                        ft.title = 'Open message in Discord';
                    }
                    head.appendChild(ft);
                }
                main.insertBefore(head, main.firstChild);
            }
        }
    }

    layoutBtn.addEventListener('click', () => {
        const willBeCompact = !document.body.classList.contains('layout-compact');
        if (willBeCompact) {
            hydrateCompactNodes();
        } else {
            hydrateCozyNodes();
        }
        document.body.classList.toggle('layout-compact', willBeCompact);
        layoutBtn.textContent = willBeCompact ? 'Cozy' : 'Compact';
    });

    themeBtn.addEventListener('click', () => {
        if (themes[themeIdx].cls) {
            document.body.classList.remove(themes[themeIdx].cls);
        }
        themeIdx = (themeIdx + 1) % themes.length;
        if (themes[themeIdx].cls) {
            document.body.classList.add(themes[themeIdx].cls);
        }
        themeBtn.textContent = themes[themeIdx].label;
    });

    // Delegated capturing media error handler (replaces 8,000+ inline onerror attributes & handles expired Discord CDN URLs)
    function handleMediaError(el) {
        if (!el || el.dataset.fbHandled) return;
        el.dataset.fbHandled = '1';
        if (el.classList.contains('avatar')) {
            const fb = document.createElement('div');
            fb.className = 'avatar-fallback';
            fb.style.background = 'hsl(' + (el.dataset.hue || '210') + ',45%,42%)';
            fb.textContent = el.dataset.init || '?';
            el.replaceWith(fb);
            return;
        }
        if (el.classList.contains('dc-emoji') || el.classList.contains('rx-emoji')) {
            const sp = document.createElement('span');
            sp.className = 'emoji-fb';
            sp.textContent = el.alt || ':emoji:';
            el.replaceWith(sp);
            return;
        }
        if (el.classList.contains('reply-avatar')) {
            el.style.display = 'none';
            return;
        }
        if (el.classList.contains('inv-icon')) {
            const fb = document.createElement('div');
            fb.className = 'inv-icon inv-icon-fb';
            fb.textContent = (el.alt || 'S').slice(0, 1).toUpperCase();
            el.replaceWith(fb);
            return;
        }
        if (el.classList.contains('att-img') || el.classList.contains('emb-img') || el.classList.contains('emb-thumb') || el.classList.contains('att-gif') || el.classList.contains('att-video')) {
            const art = el.closest('article.msg');
            const msgId = art ? (art.id || '').replace(/^msg-/, '') : '';
            const permalink = (channelBaseUrl && msgId) ? (channelBaseUrl + '/' + msgId) : '';
            const box = document.createElement('div');
            box.className = 'media-expired';
            const label = document.createElement('span');
            label.textContent = 'Media link expired on Discord CDN';
            box.appendChild(label);
            if (permalink) {
                const a = document.createElement('a');
                a.className = 'dc-link';
                a.href = permalink;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.textContent = 'Open original message';
                box.appendChild(a);
            }
            const wrap = el.closest('.att-img-link') || el;
            wrap.replaceWith(box);
        }
    }

    document.addEventListener('error', (e) => {
        const t = e.target;
        if (t && (t.tagName === 'IMG' || t.tagName === 'VIDEO')) {
            handleMediaError(t);
        }
    }, true);

    for (const img of document.querySelectorAll('img.avatar, img.att-img, img.emb-img, img.emb-thumb, img.dc-emoji, img.rx-emoji')) {
        if (img.complete && img.naturalWidth === 0) {
            handleMediaError(img);
        }
    }

    // Viewport-gated GIF playback via IntersectionObserver (eliminates simultaneous 160+ preload="auto" decode storm)
    const gifVideos = document.querySelectorAll('video.att-gif');
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (gifVideos.length) {
        if ('IntersectionObserver' in window && !reduceMotion) {
            const gifObs = new IntersectionObserver((entries) => {
                for (const entry of entries) {
                    const v = entry.target;
                    if (entry.isIntersecting) {
                        if (v.preload === 'none') v.preload = 'metadata';
                        v.play().catch(() => {});
                    } else if (!v.paused) {
                        v.pause();
                    }
                }
            }, { rootMargin: '240px 0px' });
            for (const v of gifVideos) {
                gifObs.observe(v);
            }
        } else {
            for (const v of gifVideos) {
                v.controls = true;
            }
        }
    }

    function activateInteractiveTarget(target) {
        const spoiler = target.closest('.dc-spoiler');
        if (spoiler) {
            const revealed = spoiler.classList.toggle('revealed');
            spoiler.setAttribute('aria-pressed', revealed ? 'true' : 'false');
            return true;
        }
        const filterMention = target.closest('.dc-mention-filter[data-filter-author]');
        if (filterMention) {
            const targetName = filterMention.dataset.filterAuthor || '';
            if (targetName) {
                const matchOpt = Array.from(authorFilter.options).find(
                    (o) => o.value.toLowerCase() === targetName.toLowerCase()
                );
                if (matchOpt) {
                    authorFilter.value = (authorFilter.value === matchOpt.value) ? '' : matchOpt.value;
                    applyFilter();
                } else {
                    searchBox.value = (searchBox.value === targetName) ? '' : targetName;
                    applyFilter();
                }
            }
            return true;
        }
        const reply = target.closest('.reply-row[data-jump]');
        if (reply) {
            const jumpTarget = document.getElementById(reply.dataset.jump);
            if (jumpTarget) {
                jumpTarget.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
                jumpTarget.classList.add('flash');
                setTimeout(() => jumpTarget.classList.remove('flash'), 1400);
            }
            return true;
        }
        return false;
    }

    document.addEventListener('click', (e) => {
        if (e.target) {
            activateInteractiveTarget(e.target);
        }
    });

    // Keyboard activation for custom role="button" elements: Enter on keydown, Space prevented on keydown & activated on keyup
    document.addEventListener('keydown', (e) => {
        const el = e.target && e.target.closest && e.target.closest('.dc-spoiler, .dc-mention-filter[data-filter-author], .reply-row[data-jump]');
        if (!el) return;
        if (e.key === 'Enter') {
            e.preventDefault();
            activateInteractiveTarget(el);
        } else if (e.key === ' ') {
            e.preventDefault();
        }
    });

    document.addEventListener('keyup', (e) => {
        if (e.key !== ' ') return;
        const el = e.target && e.target.closest && e.target.closest('.dc-spoiler, .dc-mention-filter[data-filter-author], .reply-row[data-jump]');
        if (el) {
            activateInteractiveTarget(el);
        }
    });
})();
</script>
</body>
</html>`;
    }

    function triggerDownload(content, fileName, mimeType) {
        const blob = new Blob([content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    function exportMarkdownFile() {
        if (state.capturing || state.messages.size === 0) {
            scanVisibleMessages();
        }
        if (state.messages.size === 0) {
            showToast('No messages found on screen. Open a DM or channel first.', true);
            return;
        }
        const md = buildMarkdownTranscript();
        const stamp = formatFileStamp(new Date());
        const slug = toSafeSlug(state.channelTitle || getChannelLabel());
        const fileName = stamp + '_' + slug + '.md';
        triggerDownload(md, fileName, 'text/markdown;charset=utf-8');
        showToast('Downloaded ' + fileName + ' (' + state.messages.size + ' msgs).');
    }

    function exportHtmlFile() {
        if (state.capturing || state.messages.size === 0) {
            scanVisibleMessages();
        }
        if (state.messages.size === 0) {
            showToast('No messages found on screen. Open a DM or channel first.', true);
            return;
        }
        const html = buildHtmlArchive();
        const stamp = formatFileStamp(new Date());
        const slug = toSafeSlug(state.channelTitle || getChannelLabel());
        const fileName = stamp + '_' + slug + '.html';
        triggerDownload(html, fileName, 'text/html;charset=utf-8');
        showToast('Downloaded ' + fileName + ' (' + state.messages.size + ' msgs).');
    }

    async function writeTextToDir(dirHandle, fileName, content) {
        const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
        const writable = await fileHandle.createWritable();
        try {
            await writable.write(content);
            await writable.close();
        } catch (err) {
            try {
                await writable.abort();
            } catch {
                // Ignore abort cleanup error
            }
            throw err;
        }
    }

    async function chooseDropFolder() {
        if (typeof window.showDirectoryPicker !== 'function') {
            showToast('Direct folder drop requires Chrome, Edge, or Brave. Use Download .md/.html instead.', true);
            return null;
        }
        try {
            const handle = await window.showDirectoryPicker({
                id: 'discord-dom-capture-drop',
                mode: 'readwrite'
            });
            state.dropDirHandle = handle;
            await saveDropDirHandle(handle);
            updateHud();
            showToast('Drop folder set to "' + handle.name + '".');
            return handle;
        } catch (err) {
            if (err && err.name === 'AbortError') {
                showToast('Folder selection cancelled.');
            } else if (err && (err.name === 'SecurityError' || err.name === 'NotAllowedError')) {
                showToast('Browser blocked that system folder. Pick a subfolder like Discord_Captures.', true);
            } else {
                showToast('Could not open folder picker: ' + (err && err.message ? err.message : 'unknown error'), true);
            }
            return null;
        }
    }

    function finalizeDropSnapshotAndReset() {
        state.lastCompletedSnapshot = {
            channelTitle: state.channelTitle || getChannelLabel(),
            channelUrl: state.capturedChannelUrl || state.channelUrl || location.href,
            messages: new Map(state.messages)
        };
        if (state.autoResetAfterDrop) {
            stopCapturing(true);
            clearBuffer(true);
            setMenuOpen(false);
        }
    }

    async function dropToFolder() {
        if (state.dropping) {
            showToast('Drop already in progress...', false);
            return;
        }
        if (state.capturing || state.messages.size === 0) {
            scanVisibleMessages();
        }
        if (state.messages.size === 0) {
            showToast('No messages found on screen. Open a DM or channel first.', true);
            return;
        }

        const count = state.messages.size;
        const stamp = formatFileStamp(new Date());
        const slug = toSafeSlug(state.channelTitle || getChannelLabel());
        const archiveBase = stamp + '_' + slug;

        if (typeof window.showDirectoryPicker !== 'function') {
            const md = buildMarkdownTranscript();
            triggerDownload(md, archiveBase + '.md', 'text/markdown;charset=utf-8');
            let extraNote = '';
            if (state.includeHtmlOnDrop) {
                const html = buildHtmlArchive();
                triggerDownload(html, archiveBase + '.html', 'text/html;charset=utf-8');
                extraNote = ' + HTML';
            }
            finalizeDropSnapshotAndReset();
            updateHud();
            showToast(
                'Direct folder drop needs Chrome/Edge; downloaded ' + count + ' msgs (MD' + extraNote + ').' +
                (state.autoResetAfterDrop ? ' Buffer cleared.' : '')
            );
            return;
        }

        state.dropping = true;
        updateHud();
        let wroteMd = false;

        try {
            let dirHandle = state.dropDirHandle;
            if (!dirHandle) {
                dirHandle = await loadSavedDropDirHandle();
                state.dropDirHandle = dirHandle;
            }
            if (!dirHandle) {
                dirHandle = await chooseDropFolder();
                if (!dirHandle) {
                    return;
                }
            }

            let perm = await dirHandle.queryPermission({ mode: 'readwrite' });
            if (perm !== 'granted') {
                perm = await dirHandle.requestPermission({ mode: 'readwrite' });
            }
            if (perm !== 'granted') {
                showToast('Folder write permission denied. Click Drop to retry or pick another folder.', true);
                return;
            }

            const md = buildMarkdownTranscript();
            await writeTextToDir(dirHandle, 'LATEST_DISCORD.md', md);
            await writeTextToDir(dirHandle, archiveBase + '.md', md);
            wroteMd = true;

            let extraNote = '';
            if (state.includeHtmlOnDrop) {
                const html = buildHtmlArchive();
                await writeTextToDir(dirHandle, archiveBase + '.html', html);
                extraNote = ' + HTML';
            }

            finalizeDropSnapshotAndReset();
            updateHud();
            showToast(
                'Dropped ' + count + ' msgs to "' + dirHandle.name + '" (MD' + extraNote + ').' +
                (state.autoResetAfterDrop ? ' Buffer cleared.' : '')
            );
        } catch (err) {
            if (err && err.name === 'NotFoundError') {
                await clearSavedDropDirHandle();
                showToast('Saved drop folder no longer exists. Click Drop again to pick a new one.', true);
            } else if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
                showToast(
                    (wroteMd ? 'MD saved, but HTML write permission was revoked. ' : 'Folder access was revoked or blocked by the browser. ') +
                    'Re-pick Drop Folder in the menu or use Download .md/.html.',
                    true
                );
            } else if (err && err.name === 'AbortError') {
                showToast('Drop cancelled.');
            } else {
                const prefix = wroteMd ? 'MD written, but HTML drop failed: ' : 'Drop failed: ';
                showToast(prefix + (err && err.message ? err.message : 'write error'), true);
            }
        } finally {
            state.dropping = false;
            updateHud();
        }
    }

    async function copyMarkdownToClipboard() {
        if (state.capturing || state.messages.size === 0) {
            scanVisibleMessages();
        }
        if (state.messages.size === 0) {
            showToast('No messages found on screen. Open a DM or channel first.', true);
            return;
        }

        const md = buildMarkdownTranscript();
        try {
            await navigator.clipboard.writeText(md);
            showToast('Copied ' + state.messages.size + ' messages as Markdown.');
        } catch {
            showToast('Clipboard blocked by browser focus. Click inside Discord and retry.', true);
        }
    }

    // --- Shadow DOM Compact Auto-Collapsing Top-Bar Pill HUD ---
    const host = document.createElement('div');
    host.id = 'discord-dom-capture-host';
    host.style.position = 'fixed';
    host.style.top = '3px';
    host.style.right = '92px';
    host.style.zIndex = '2147483640';
    host.style.pointerEvents = 'auto';

    function resetDockPosition() {
        host.style.top = '3px';
        host.style.right = '92px';
        host.style.left = 'auto';
        try {
            localStorage.removeItem(STORAGE_POS_KEY);
        } catch {
            // Ignore storage errors
        }
    }

    try {
        const savedPos = JSON.parse(localStorage.getItem(STORAGE_POS_KEY) || 'null');
        if (savedPos && typeof savedPos.top === 'number' && typeof savedPos.left === 'number') {
            host.style.top = Math.max(2, Math.min(window.innerHeight - 36, savedPos.top)) + 'px';
            host.style.left = Math.max(8, Math.min(window.innerWidth - 220, savedPos.left)) + 'px';
            host.style.right = 'auto';
        }
    } catch {
        // Keep default top-bar dock
    }

    const shadow = host.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
        <style>
            :host {
                --bg: oklch(0.18 0.012 260);
                --bg-elev: oklch(0.24 0.014 260);
                --bg-hover: oklch(0.30 0.016 260);
                --border: oklch(0.34 0.014 260);
                --text: oklch(0.93 0.008 260);
                --muted: oklch(0.73 0.012 260);
                --accent: oklch(0.72 0.16 155);
                --accent-bg: oklch(0.27 0.06 155);
                --danger: oklch(0.70 0.17 25);
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                font-size: 11.5px;
                color: var(--text);
            }
            * {
                box-sizing: border-box;
                user-select: none;
            }
            .wrap {
                position: relative;
                display: flex;
                flex-direction: column;
                align-items: flex-end;
            }
            .bar {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                min-block-size: 26px;
                padding: 2px 5px 2px 7px;
                background: var(--bg);
                border: 1px solid var(--border);
                border-radius: 7px;
                box-shadow: 0 2px 10px oklch(0.06 0.01 260 / 0.45);
            }
            .bar.collapsed .active-only {
                display: none;
            }
            .grip {
                display: inline-flex;
                align-items: center;
                gap: 5px;
                cursor: grab;
                padding: 2px 3px 2px 1px;
                border-radius: 4px;
            }
            .grip:active {
                cursor: grabbing;
            }
            .grip:focus-visible {
                outline: 2px solid var(--accent);
                outline-offset: 1px;
            }
            .dot {
                width: 7px;
                height: 7px;
                border-radius: 50%;
                background: var(--muted);
                flex-shrink: 0;
            }
            .dot.live {
                background: var(--accent);
                box-shadow: 0 0 0 3px oklch(0.72 0.16 155 / 0.28);
            }
            .count {
                font-variant-numeric: tabular-nums;
                font-size: 11px;
                font-weight: 600;
                color: var(--text);
                min-width: 14px;
                text-align: right;
            }
            .sep {
                width: 1px;
                height: 14px;
                background: var(--border);
                margin: 0 1px;
            }
            button {
                appearance: none;
                background: transparent;
                color: var(--text);
                border: 1px solid transparent;
                border-radius: 5px;
                min-block-size: 22px;
                padding: 0 7px;
                font-size: 11.5px;
                font-weight: 500;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 4px;
                white-space: nowrap;
                transition: background-color 110ms ease-out, border-color 110ms ease-out;
            }
            button:hover:not(:disabled) {
                background: var(--bg-hover);
                border-color: oklch(0.42 0.016 260);
            }
            button:focus-visible {
                outline: 2px solid var(--accent);
                outline-offset: 1px;
            }
            button:disabled {
                opacity: 0.45;
                cursor: not-allowed;
            }
            button.primary {
                background: var(--bg-elev);
                border-color: var(--border);
            }
            button.primary.live {
                background: var(--accent-bg);
                border-color: var(--accent);
                color: oklch(0.95 0.03 155);
            }
            button.menu-btn {
                padding: 0 5px;
                min-inline-size: 22px;
            }
            .menu {
                position: absolute;
                top: 30px;
                right: 0;
                min-width: 228px;
                background: var(--bg);
                border: 1px solid var(--border);
                border-radius: 8px;
                padding: 6px;
                display: none;
                flex-direction: column;
                gap: 3px;
                box-shadow: 0 8px 22px oklch(0.06 0.01 260 / 0.6);
            }
            .menu.open {
                display: flex;
            }
            .menu button {
                width: 100%;
                min-block-size: 26px;
                justify-content: space-between;
                padding: 0 8px;
            }
            .kbd {
                font-size: 10px;
                color: var(--muted);
                font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
            }
            .folder-tag {
                font-size: 10px;
                color: var(--accent);
                max-width: 100px;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .menu-sep {
                height: 1px;
                background: oklch(0.28 0.012 260);
                margin: 2px 0;
            }
            .check-row {
                display: flex;
                align-items: center;
                gap: 7px;
                padding: 4px 8px;
                border-radius: 5px;
                font-size: 11.5px;
                color: var(--text);
                cursor: pointer;
            }
            .check-row:hover {
                background: var(--bg-elev);
            }
            .check-row input {
                margin: 0;
                accent-color: var(--accent);
            }
            .toast {
                margin-top: 5px;
                max-width: 330px;
                font-size: 11px;
                line-height: 1.35;
                color: var(--text);
                background: var(--bg);
                border: 1px solid var(--border);
                border-left: 2px solid var(--accent);
                border-radius: 6px;
                padding: 5px 8px;
                box-shadow: 0 6px 16px oklch(0.05 0.01 260 / 0.55);
                display: none;
            }
            .toast.show {
                display: block;
            }
            .toast.err {
                border-left-color: var(--danger);
            }
            .tooltip {
                position: fixed;
                z-index: 2147483645;
                background: oklch(0.14 0.012 260);
                color: var(--text);
                border: 1px solid var(--border);
                border-radius: 6px;
                padding: 5px 8px;
                font-size: 11px;
                line-height: 1.35;
                max-width: 260px;
                box-shadow: 0 6px 16px oklch(0.05 0.01 260 / 0.6);
                opacity: 0;
                visibility: hidden;
                pointer-events: none;
                transform: scale(0.97);
                transition: opacity 130ms ease-out, transform 130ms ease-out;
            }
            .tooltip.open {
                opacity: 1;
                visibility: visible;
                pointer-events: auto;
                transform: scale(1);
            }
            .tooltip.instant {
                transition: none;
            }
            @media (pointer: coarse) {
                .bar {
                    min-block-size: 46px;
                }
                button, .menu button {
                    min-block-size: 44px;
                    min-inline-size: 44px;
                }
                .menu {
                    top: 50px;
                }
                .check-row {
                    min-block-size: 44px;
                }
            }
            @media (prefers-reduced-motion: reduce) {
                button, .tooltip {
                    transition: none;
                }
            }
        </style>
        <div class="wrap" role="region" aria-label="Discord DOM Capture">
            <div class="bar collapsed" id="pillBar">
                <div class="grip" id="dragHandle" tabindex="0" role="button" aria-label="Drag capture toolbar or press Enter to reset position" data-tip="Discord DOM Capture (drag to move, double-click or press Enter to snap back to top bar)">
                    <span class="dot" id="statusDot" aria-hidden="true"></span>
                    <span class="count active-only" id="countBadge">0</span>
                </div>
                <span class="sep active-only" aria-hidden="true"></span>
                <button type="button" class="primary" id="toggleBtn" data-tip="Start or pause live DOM scroll capture (Alt+Shift+R)">Start</button>
                <button type="button" class="active-only" id="dropBtn" data-tip="Write LATEST_DISCORD.md + archive directly to your chosen folder (Alt+Shift+D)">Drop</button>
                <button type="button" class="active-only" id="htmlBtn" data-tip="Download true-to-Discord offline HTML archive (Alt+Shift+H)">HTML</button>
                <button type="button" class="active-only" id="copyBtn" data-tip="Copy sorted Markdown transcript to clipboard (Alt+Shift+C)">Copy</button>
                <button type="button" class="menu-btn" id="menuBtn" aria-haspopup="true" aria-expanded="false" aria-label="Capture options" data-tip="Options: Drop Folder, Download .md/.html, Restore Last, Preferences (Alt+Shift+M)">&#9662;</button>
            </div>
            <div class="menu" id="menuPanel" role="menu">
                <button type="button" id="folderBtn" role="menuitem" data-tip="Pick or change the target folder for 1-click Drop">
                    <span>Drop Folder</span><span class="folder-tag" id="folderTag">Not set</span>
                </button>
                <button type="button" id="saveMdBtn" role="menuitem" data-tip="Download AI-ready Markdown transcript as a .md file">
                    <span>Download .md</span><span class="kbd">Alt+Shift+E</span>
                </button>
                <button type="button" id="saveHtmlBtn" role="menuitem" data-tip="Download true-to-Discord offline HTML archive with search and theme toggle">
                    <span>Download .html</span><span class="kbd">Alt+Shift+H</span>
                </button>
                <button type="button" id="restoreBtn" role="menuitem" data-tip="Restore your most recently dropped capture so you can also export HTML or copy it">
                    <span>Restore Last Drop</span>
                </button>
                <div class="menu-sep" role="separator"></div>
                <button type="button" id="snapBtn" role="menuitem" data-tip="Capture only messages currently visible on screen">
                    <span>Snap View</span><span class="kbd">Alt+Shift+S</span>
                </button>
                <button type="button" id="clearBtn" role="menuitem" data-tip="Clear buffered messages">
                    <span>Clear Buffer</span><span class="kbd">Alt+Shift+X</span>
                </button>
                <button type="button" id="resetPosBtn" role="menuitem" data-tip="Snap toolbar back to Discord's top bar">
                    <span>Reset Position</span>
                </button>
                <div class="menu-sep" role="separator"></div>
                <label class="check-row" data-tip="Automatically pause capture, clear the buffer, and collapse the pill after Drop completes">
                    <input type="checkbox" id="autoResetToggle" />
                    <span>Auto-reset after Drop</span>
                </label>
                <label class="check-row" data-tip="Also write a timestamped .html archive alongside Markdown when clicking Drop">
                    <input type="checkbox" id="includeHtmlToggle" />
                    <span>Include HTML on Drop</span>
                </label>
                <label class="check-row" data-tip="Automatically redact API keys, passwords, webhooks, and Discord tokens before export">
                    <input type="checkbox" id="redactToggle" />
                    <span>Redact secrets</span>
                </label>
            </div>
            <div class="toast" id="toast" role="status" aria-live="polite"></div>
        </div>
        <div class="tooltip" id="tooltip" role="tooltip"></div>
    `;

    document.body.appendChild(host);

    const pillBar = shadow.getElementById('pillBar');
    const dragHandle = shadow.getElementById('dragHandle');
    const statusDot = shadow.getElementById('statusDot');
    const countBadge = shadow.getElementById('countBadge');
    const toggleBtn = shadow.getElementById('toggleBtn');
    const dropBtn = shadow.getElementById('dropBtn');
    const htmlBtn = shadow.getElementById('htmlBtn');
    const copyBtn = shadow.getElementById('copyBtn');
    const menuBtn = shadow.getElementById('menuBtn');
    const menuPanel = shadow.getElementById('menuPanel');
    const folderBtn = shadow.getElementById('folderBtn');
    const folderTag = shadow.getElementById('folderTag');
    const saveMdBtn = shadow.getElementById('saveMdBtn');
    const saveHtmlBtn = shadow.getElementById('saveHtmlBtn');
    const restoreBtn = shadow.getElementById('restoreBtn');
    const snapBtn = shadow.getElementById('snapBtn');
    const clearBtn = shadow.getElementById('clearBtn');
    const resetPosBtn = shadow.getElementById('resetPosBtn');
    const autoResetToggle = shadow.getElementById('autoResetToggle');
    const includeHtmlToggle = shadow.getElementById('includeHtmlToggle');
    const redactToggle = shadow.getElementById('redactToggle');
    const toastEl = shadow.getElementById('toast');
    const tooltipEl = shadow.getElementById('tooltip');

    autoResetToggle.checked = state.autoResetAfterDrop;
    includeHtmlToggle.checked = state.includeHtmlOnDrop;
    redactToggle.checked = state.redactSecrets;

    function showToast(msg, isError) {
        toastEl.textContent = msg;
        toastEl.classList.toggle('err', Boolean(isError));
        toastEl.classList.add('show');
        if (state.toastTimer) {
            clearTimeout(state.toastTimer);
        }
        state.toastTimer = window.setTimeout(() => {
            toastEl.classList.remove('show');
        }, 4200);
    }

    function setMenuOpen(open, restoreFocus) {
        state.menuOpen = Boolean(open);
        menuPanel.classList.toggle('open', state.menuOpen);
        menuBtn.setAttribute('aria-expanded', state.menuOpen ? 'true' : 'false');
        if (state.menuOpen) {
            const firstItem = menuPanel.querySelector('[role="menuitem"]:not(:disabled)');
            if (firstItem) {
                firstItem.focus();
            }
        } else if (restoreFocus) {
            menuBtn.focus();
        }
    }

    function updateHud() {
        const count = state.messages.size;
        const isActive = state.capturing || count > 0;
        const hasFsApi = typeof window.showDirectoryPicker === 'function';
        pillBar.classList.toggle('collapsed', !isActive);

        countBadge.textContent = String(count);
        statusDot.classList.toggle('live', state.capturing);
        toggleBtn.classList.toggle('live', state.capturing);
        toggleBtn.textContent = state.capturing ? 'Pause' : 'Start';

        dropBtn.disabled = state.dropping;
        clearBtn.disabled = count === 0;
        clearBtn.setAttribute(
            'data-tip',
            count === 0 ? 'Buffer is empty; start capture or snap view first' : 'Clear buffered messages (Alt+Shift+X)'
        );

        const hasSnap = Boolean(state.lastCompletedSnapshot && state.lastCompletedSnapshot.messages.size > 0);
        restoreBtn.disabled = !hasSnap;
        restoreBtn.setAttribute(
            'data-tip',
            hasSnap
                ? 'Restore ' + state.lastCompletedSnapshot.messages.size + ' msgs from "' + state.lastCompletedSnapshot.channelTitle + '"'
                : 'Available after a Drop auto-reset so you can also export HTML or Copy'
        );

        if (!hasFsApi) {
            folderTag.textContent = 'Chrome/Edge';
            folderBtn.setAttribute('data-tip', 'Direct folder drop requires Chrome, Edge, or Brave; Drop falls back to browser downloads');
            dropBtn.setAttribute('data-tip', 'Download Markdown (+ HTML if enabled) via browser downloads (Alt+Shift+D)');
        } else if (state.dropDirHandle && state.dropDirHandle.name) {
            folderTag.textContent = state.dropDirHandle.name;
            dropBtn.setAttribute(
                'data-tip',
                'Write LATEST_DISCORD.md + archive straight into "' + state.dropDirHandle.name + '" (Alt+Shift+D)'
            );
        } else {
            folderTag.textContent = 'Not set';
            dropBtn.setAttribute(
                'data-tip',
                'Pick your drop folder once, then write LATEST_DISCORD.md + archive in 1 click (Alt+Shift+D)'
            );
        }
    }

    initLinkCache();
    loadSavedDropDirHandle().then((handle) => {
        if (handle) {
            state.dropDirHandle = handle;
            updateHud();
        }
    });

    // --- Accessible WCAG 1.4.13 Custom Tooltip Engine ---
    function positionTooltip(target) {
        const rect = target.getBoundingClientRect();
        tooltipEl.style.left = '0px';
        tooltipEl.style.top = '0px';
        const tipRect = tooltipEl.getBoundingClientRect();
        let left = rect.left + (rect.width - tipRect.width) / 2;
        left = Math.max(8, Math.min(window.innerWidth - tipRect.width - 8, left));
        let top = rect.bottom + 8;
        if (top + tipRect.height > window.innerHeight - 8) {
            top = rect.top - tipRect.height - 8;
        }
        tooltipEl.style.left = Math.round(left) + 'px';
        tooltipEl.style.top = Math.round(top) + 'px';
    }

    function hideTooltip() {
        if (state.tooltipShowTimer) {
            clearTimeout(state.tooltipShowTimer);
            state.tooltipShowTimer = null;
        }
        if (state.lastActiveTooltipTarget) {
            state.lastActiveTooltipTarget.removeAttribute('aria-describedby');
            state.lastActiveTooltipTarget = null;
        }
        tooltipEl.classList.remove('open', 'instant');
    }

    function openTooltip(target, instant) {
        const text = target.getAttribute('data-tip');
        if (!text) {
            return;
        }
        tooltipEl.textContent = text;
        tooltipEl.classList.toggle('instant', Boolean(instant));
        positionTooltip(target);
        tooltipEl.classList.add('open');
        target.setAttribute('aria-describedby', 'tooltip');
        state.lastActiveTooltipTarget = target;
        state.tooltipOpenSince = Date.now();
    }

    let hoverOverTooltip = false;
    tooltipEl.addEventListener('pointerenter', () => {
        hoverOverTooltip = true;
    });
    tooltipEl.addEventListener('pointerleave', () => {
        hoverOverTooltip = false;
        hideTooltip();
    });

    const tipTargets = shadow.querySelectorAll('[data-tip]');
    for (const el of tipTargets) {
        el.addEventListener('pointerenter', () => {
            if (state.tooltipShowTimer) {
                clearTimeout(state.tooltipShowTimer);
            }
            const recentlyOpen = Date.now() - state.tooltipOpenSince < 300;
            if (recentlyOpen) {
                openTooltip(el, true);
            } else {
                state.tooltipShowTimer = window.setTimeout(() => openTooltip(el, false), 280);
            }
        });
        el.addEventListener('pointerleave', () => {
            if (state.tooltipShowTimer) {
                clearTimeout(state.tooltipShowTimer);
                state.tooltipShowTimer = null;
            }
            window.setTimeout(() => {
                if (!hoverOverTooltip) {
                    hideTooltip();
                }
            }, 60);
        });
        el.addEventListener('focus', () => openTooltip(el, true));
        el.addEventListener('blur', hideTooltip);
    }

    // Menu keyboard navigation (ArrowUp/ArrowDown/Home/End)
    menuPanel.addEventListener('keydown', (e) => {
        if (!state.menuOpen) {
            return;
        }
        const items = Array.from(menuPanel.querySelectorAll('[role="menuitem"]:not(:disabled), input[type="checkbox"]'));
        if (!items.length) {
            return;
        }
        const idx = items.indexOf(shadow.activeElement);
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            items[(idx + 1 + items.length) % items.length].focus();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            items[(idx - 1 + items.length) % items.length].focus();
        } else if (e.key === 'Home') {
            e.preventDefault();
            items[0].focus();
        } else if (e.key === 'End') {
            e.preventDefault();
            items[items.length - 1].focus();
        }
    });

    function runSnapView() {
        const currentBase = getChannelBaseUrl(location.href);
        if (state.messages.size > 0 && state.capturedChannelUrl && currentBase && currentBase !== getChannelBaseUrl(state.capturedChannelUrl)) {
            showToast('Buffer holds ' + state.messages.size + ' msgs from "' + state.channelTitle + '". Export or Clear Buffer before snapping a different channel.', true);
            return;
        }
        harvestDomLinks(true);
        const n = scanVisibleMessages();
        showToast('Snapped view (+' + n + ' new, ' + state.messages.size + ' total).');
    }

    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            hideTooltip();
            if (state.menuOpen) {
                setMenuOpen(false, true);
            }
            return;
        }
        if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) {
            return;
        }
        const k = e.key.toUpperCase();
        if (k === 'R') {
            e.preventDefault();
            toggleCapturing();
        } else if (k === 'D') {
            e.preventDefault();
            dropToFolder();
        } else if (k === 'H') {
            e.preventDefault();
            exportHtmlFile();
        } else if (k === 'S') {
            e.preventDefault();
            runSnapView();
        } else if (k === 'C') {
            e.preventDefault();
            copyMarkdownToClipboard();
        } else if (k === 'E') {
            e.preventDefault();
            exportMarkdownFile();
        } else if (k === 'X') {
            e.preventDefault();
            clearBuffer();
        } else if (k === 'M') {
            e.preventDefault();
            setMenuOpen(!state.menuOpen, state.menuOpen);
        }
    });

    window.addEventListener('pointerdown', (e) => {
        if (!state.menuOpen) {
            return;
        }
        if (!host.contains(e.target)) {
            setMenuOpen(false);
        }
    });

    // --- Dragging the Pill (+ Keyboard Reset) ---
    let dragging = false;
    let dragOffsetX = 0;
    let dragOffsetY = 0;
    dragHandle.addEventListener('dblclick', () => {
        resetDockPosition();
        showToast('Reset toolbar to top bar.');
    });
    dragHandle.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            resetDockPosition();
            showToast('Reset toolbar to top bar.');
        } else if (e.key === ' ') {
            e.preventDefault();
        }
    });
    dragHandle.addEventListener('keyup', (e) => {
        if (e.key === ' ') {
            resetDockPosition();
            showToast('Reset toolbar to top bar.');
        }
    });
    dragHandle.addEventListener('pointerdown', (e) => {
        dragging = true;
        const rect = host.getBoundingClientRect();
        dragOffsetX = e.clientX - rect.left;
        dragOffsetY = e.clientY - rect.top;
        dragHandle.setPointerCapture(e.pointerId);
    });
    dragHandle.addEventListener('pointermove', (e) => {
        if (!dragging) {
            return;
        }
        const left = Math.max(8, Math.min(window.innerWidth - 120, e.clientX - dragOffsetX));
        const top = Math.max(2, Math.min(window.innerHeight - 36, e.clientY - dragOffsetY));
        host.style.left = Math.round(left) + 'px';
        host.style.top = Math.round(top) + 'px';
        host.style.right = 'auto';
    });
    dragHandle.addEventListener('pointerup', (e) => {
        if (!dragging) {
            return;
        }
        dragging = false;
        try {
            dragHandle.releasePointerCapture(e.pointerId);
            const rect = host.getBoundingClientRect();
            localStorage.setItem(STORAGE_POS_KEY, JSON.stringify({ top: Math.round(rect.top), left: Math.round(rect.left) }));
        } catch {
            // Ignore storage errors
        }
    });

    // --- Button Events ---
    toggleBtn.addEventListener('click', toggleCapturing);
    dropBtn.addEventListener('click', dropToFolder);
    htmlBtn.addEventListener('click', exportHtmlFile);
    copyBtn.addEventListener('click', copyMarkdownToClipboard);
    menuBtn.addEventListener('click', () => setMenuOpen(!state.menuOpen));
    folderBtn.addEventListener('click', () => {
        setMenuOpen(false);
        chooseDropFolder();
    });
    saveMdBtn.addEventListener('click', () => {
        setMenuOpen(false);
        exportMarkdownFile();
    });
    saveHtmlBtn.addEventListener('click', () => {
        setMenuOpen(false);
        exportHtmlFile();
    });
    restoreBtn.addEventListener('click', () => {
        setMenuOpen(false);
        restoreLastSnapshot();
    });
    snapBtn.addEventListener('click', () => {
        setMenuOpen(false);
        runSnapView();
    });
    clearBtn.addEventListener('click', () => {
        setMenuOpen(false);
        clearBuffer();
    });
    resetPosBtn.addEventListener('click', () => {
        setMenuOpen(false);
        resetDockPosition();
        showToast('Reset toolbar to top bar.');
    });
    autoResetToggle.addEventListener('change', () => {
        state.autoResetAfterDrop = autoResetToggle.checked;
        savePrefs();
    });
    includeHtmlToggle.addEventListener('change', () => {
        state.includeHtmlOnDrop = includeHtmlToggle.checked;
        savePrefs();
    });
    redactToggle.addEventListener('change', () => {
        state.redactSecrets = redactToggle.checked;
        savePrefs();
    });

    // Pause cleanly if user switches to a different DM or channel; reattach observer if Discord remounts <main>
    state.urlPollTimer = window.setInterval(() => {
        if (location.href !== state.channelUrl) {
            state.channelUrl = location.href;
            if (state.capturing) {
                stopCapturing(true);
                showToast('Channel changed; capture paused (' + state.messages.size + ' msgs kept from "' + state.channelTitle + '").');
            } else if (state.messages.size > 0 && state.capturedChannelUrl && getChannelBaseUrl(location.href) !== getChannelBaseUrl(state.capturedChannelUrl)) {
                showToast('Channel changed; ' + state.messages.size + ' buffered msgs kept from "' + state.channelTitle + '". Export or Clear before capturing here.');
            }
        } else if (state.capturing && state.observedTarget && !state.observedTarget.isConnected) {
            attachChatObserver();
        }
    }, 1000);

    updateHud();
})();
