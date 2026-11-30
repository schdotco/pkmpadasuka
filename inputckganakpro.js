// ==UserScript==
// @name         Input CKG Anak & Remaja - UPTD Puskesmas Padasuka
// @namespace    https://github.com/ckg-padasuka
// @version      2.2.0
// @description  Automasi skrining anak/remaja SurveyJS (Gizi, TB, Tensi, Gula, THT, Gigi, Kebugaran, dll) - Fixed caching
// @author       CKG Team
// @match        *://form.kemkes.go.id/*
// @match        *://sehatindonesiaku.kemkes.go.id/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @connect      docs.google.com
// @connect      firestore.googleapis.com
// @run-at       document-idle
// ==/UserScript==

(function (GM_xmlhttpRequest) {
    'use strict';

    // ============================================================
    // CONSTANTS & CONFIGURATION
    // ============================================================
    const CONFIG = {
        // Google Sheets Database
        SHEET_ID: '1-We9wNftLhF2Ttd0ukfKpuK2IhM_YTg-mAeScMeDQNI',
        GIDS: ['1783755807', '1121908280'],

        // SurveyJS Target Forms (id: internal key, txt: text to match in page title/row)
        TARGETS: [
            { id: 'gizi', txt: 'gizi anak' },
            { id: 'gizi_balita', txt: 'pertumbuhan' },
            { id: 'tensi', txt: 'tekanan darah anak' },
            { id: 'gula', txt: 'pemeriksaan gula darah anak' },
            { id: 'tb', txt: 'x-ray tb' },
            { id: 'frambusia', txt: 'frambusia' },
            { id: 'kusta', txt: 'kusta' },
            { id: 'skabies', txt: 'skabies' },
            { id: 'telinga_mata', txt: 'telinga dan mata' },
            { id: 'gigi', txt: 'pemeriksaan gigi' },
            { id: 'jasmani', txt: 'kebugaran jasmani' }
        ],

        // Storage Keys
        STORAGE: {
            BOT_DATA: 'AUTO_CKG_ANAK_DATA',
            COMPLETED: 'AUTO_CKG_ANAK_COMPLETED',
            LAST_NIK: 'LAST_USED_NIK',
            PASIEN_AKTIF: 'PASIEN_AKTIF',
            CKG_MODE: 'CKG_MODE'
        },

        // Cache Settings
        DB_NAME: 'CKG_CACHE_DB_ANAK',
        STORE_NAME: 'SheetDataStore',
        CACHE_KEY_DATA: 'CKG_SHEET_DATA',
        CACHE_KEY_TIME: 'CKG_SHEET_TIME',
        CACHE_EXPIRY_MS: 60 * 60 * 1000, // 1 hour (was 2 minutes)

        // Firestore Logging
        FIRESTORE_URL: "https://firestore.googleapis.com/v1/projects/jadwal-daily-pkm-padasuka/databases/(default)/documents/Customer/Padasuka/error_logs",
        MODULE_NAME: "INPUT_ANAK_BOT_SMART",

        // UI
        UI_ID: 'auto-ckg-ui',
        TOAST_ID: 'ckg-toast-container',
        LOADING_ID: 'ckg-loading-overlay',
        SPINNER_STYLE_ID: 'ckg-spinner-style'
    };

    const request = GM_xmlhttpRequest;

    // ============================================================
    // GLOBAL STATE
    // ============================================================
    let BOT_RUNNING = false;
    let cachedSheetData = null;
    let dbPromise = null; // Cache IndexedDB connection
    let sheetLoadPromise = null; // Prevent concurrent downloads

    // ============================================================
    // UTILITY FUNCTIONS
    // ============================================================
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    const normalizeNIK = (v) => String(v || '').replace(/\D/g, '');

    const getKategoriUmur = (tglLahir) => {
        if (!tglLahir) return 'dewasa';
        const parts = tglLahir.split(/[-/]/);
        const year = parts[0].length === 4 ? parts[0] : (parts[2] || new Date().getFullYear());
        return (new Date().getFullYear() - parseInt(year)) < 18 ? 'anak' : 'dewasa';
    };

    const randomJeda = (min, max) => {
        if (!max) max = min + 300;
        return new Promise(r => setTimeout(r, Math.random() * (max - min) + min));
    };

    // ============================================================
    // TELEMETRY & ERROR LOGGING
    // ============================================================
    function sendBotErrorLog(context, errorMessage) {
        try {
            const deviceId = localStorage.getItem("CKG_DEVICE_ID") || "Unknown_Device";
            const payload = {
                fields: {
                    timestamp: { stringValue: new Date().toISOString() },
                    device: { stringValue: deviceId },
                    module: { stringValue: CONFIG.MODULE_NAME },
                    context: { stringValue: context },
                    message: { stringValue: String(errorMessage) }
                }
            };
            if (request) {
                request({
                    method: "POST",
                    url: CONFIG.FIRESTORE_URL,
                    headers: { "Content-Type": "application/json" },
                    data: JSON.stringify(payload)
                });
            }
        } catch (e) { /* fail silently */ }
    }

    // ============================================================
    // TOAST NOTIFICATIONS
    // ============================================================
    function showToast(message, type = 'info') {
        const colors = { info: '#3b82f6', success: '#10b981', error: '#ef4444', warning: '#f59e0b' };
        let container = document.getElementById(CONFIG.TOAST_ID);

        if (!container) {
            container = document.createElement('div');
            container.id = CONFIG.TOAST_ID;
            container.style.cssText = "position:fixed; top:20px; right:20px; z-index:999999; display:flex; flex-direction:column; gap:10px; pointer-events:none;";
            document.body.appendChild(container);
        }

        const toast = document.createElement('div');
        const isWarning = type === 'warning';
        toast.style.cssText = `background:${colors[type] || colors.warning}; color:${isWarning ? '#000' : '#fff'}; padding:12px 20px; border-radius:8px; box-shadow:0 4px 15px rgba(0,0,0,0.3); font-family:sans-serif; font-size:14px; font-weight:bold; opacity:0; transform:translateX(50px); transition:all 0.3s ease;`;
        toast.innerHTML = message;

        container.appendChild(toast);
        requestAnimationFrame(() => {
            toast.style.opacity = '1';
            toast.style.transform = 'translateX(0)';
        });

        setTimeout(() => {
            toast.style.opacity = '0';
            toast.style.transform = 'translateX(50px)';
            setTimeout(() => toast.remove(), 300);
        }, 4000);
    }

    // ============================================================
    // AUDIO FEEDBACK
    // ============================================================
    function playSound(type) {
        try {
            const ctx = new (window.AudioContext || window.webkitAudioContext)();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.connect(gain);
            gain.connect(ctx.destination);

            if (type === 'sukses') {
                osc.type = 'sine';
                osc.frequency.setValueAtTime(880, ctx.currentTime);
                gain.gain.setValueAtTime(0.5, ctx.currentTime);
                gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.5);
                osc.start();
                osc.stop(ctx.currentTime + 0.5);
            } else if (type === 'selesai') {
                osc.type = 'triangle';
                osc.frequency.setValueAtTime(523.25, ctx.currentTime);
                osc.frequency.setValueAtTime(659.25, ctx.currentTime + 0.2);
                osc.frequency.setValueAtTime(783.99, ctx.currentTime + 0.4);
                gain.gain.setValueAtTime(0.5, ctx.currentTime);
                gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 1);
                osc.start();
                osc.stop(ctx.currentTime + 1);
            }
        } catch (e) { /* no audio context */ }
    }

    // ============================================================
    // LOADING OVERLAY
    // ============================================================
    let loadingEl = null;

    function showLoading(text) {
        if (loadingEl) {
            loadingEl.querySelector('#loadText').innerHTML = text;
            return;
        }
        loadingEl = document.createElement("div");
        loadingEl.id = CONFIG.LOADING_ID;
        loadingEl.style.cssText = "position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.85);z-index:99999;display:flex;align-items:center;justify-content:center;color:#00ff88;font-size:20px;font-weight:bold;text-align:center;flex-direction:column;";
        loadingEl.innerHTML = `
            <div style="background:#111;padding:30px;border-radius:12px;border:3px solid #00ff88;box-shadow:0 0 20px #00ff88;">
                <span id="loadText">${text}</span><br><br>
                <div style="margin:auto;border:6px solid #333;border-top:6px solid #00ff88;border-radius:50%;width:50px;height:50px;animation:spin 1s linear infinite;"></div>
            </div>
        `;
        document.body.appendChild(loadingEl);

        if (!document.getElementById(CONFIG.SPINNER_STYLE_ID)) {
            const style = document.createElement('style');
            style.id = CONFIG.SPINNER_STYLE_ID;
            style.textContent = `@keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }`;
            document.head.appendChild(style);
        }
    }

    function hideLoading() {
        if (loadingEl) {
            loadingEl.remove();
            loadingEl = null;
        }
    }

    // ============================================================
    // STORAGE WRAPPERS (GM_* with localStorage fallback)
    // ============================================================
    function gmSet(key, value) {
        try { GM_setValue(key, value); } catch (e) { localStorage.setItem(key, value); }
    }
    function gmGet(key, defaultValue = null) {
        try { return GM_getValue(key, defaultValue); } catch (e) { return localStorage.getItem(key) ?? defaultValue; }
    }
    function gmDelete(key) {
        try { GM_deleteValue(key); } catch (e) { localStorage.removeItem(key); }
    }

    // ============================================================
    // SESSION & DYNAMIC TRACKER
    // ============================================================
    function saveBOT(data) {
        gmSet(CONFIG.STORAGE.BOT_DATA, JSON.stringify(data));
        gmSet(CONFIG.STORAGE.LAST_NIK, data.nik);
    }
    function loadBOT() {
        const raw = gmGet(CONFIG.STORAGE.BOT_DATA);
        return raw ? JSON.parse(raw) : null;
    }
    function clearBOT() { gmDelete(CONFIG.STORAGE.BOT_DATA); }

    function getCompleted() {
        const raw = gmGet(CONFIG.STORAGE.COMPLETED, '[]');
        return JSON.parse(raw);
    }
    function addCompleted(id) {
        const arr = getCompleted();
        if (!arr.includes(id)) arr.push(id);
        gmSet(CONFIG.STORAGE.COMPLETED, JSON.stringify(arr));
    }
    function clearCompleted() { gmDelete(CONFIG.STORAGE.COMPLETED); }

    // ============================================================
    // INDEXEDDB CACHE LAYER (FIXED: tx.oncomplete, connection caching)
    // ============================================================
    function openDB() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(CONFIG.DB_NAME, 1);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(CONFIG.STORE_NAME)) {
                    db.createObjectStore(CONFIG.STORE_NAME);
                }
            };
            req.onsuccess = () => {
                const db = req.result;
                db.onversionchange = () => { db.close(); dbPromise = null; };
                resolve(db);
            };
            req.onerror = () => { dbPromise = null; reject(req.error); };
            req.onblocked = () => { dbPromise = null; reject(new Error('IndexedDB blocked')); };
        });
        return dbPromise;
    }

    async function getCacheDB(key) {
        try {
            const db = await openDB();
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(CONFIG.STORE_NAME, 'readonly');
                const req = tx.objectStore(CONFIG.STORE_NAME).get(key);
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(tx.error);
            });
        } catch (e) {
            sendBotErrorLog("getCacheDB_Anak", e.message || e);
            return null;
        }
    }

    async function setCacheDB(key, value) {
        try {
            const db = await openDB();
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(CONFIG.STORE_NAME, 'readwrite');
                tx.objectStore(CONFIG.STORE_NAME).put(value, key);
                tx.oncomplete = () => resolve(true); // FIXED: use tx.oncomplete
                tx.onerror = () => reject(tx.error);
            });
        } catch (e) {
            sendBotErrorLog("setCacheDB_Anak", e.message || e);
            return false;
        }
    }

    // ============================================================
    // CSV PARSER (RFC 4180 compliant)
    // ============================================================
    function parseCSV(text) {
        if (!text) return [];
        const rows = [];
        let row = [];
        let current = "";
        let insideQuote = false;

        for (let i = 0; i < text.length; i++) {
            const char = text[i];
            const next = text[i + 1];

            if (char === '"') {
                if (insideQuote && next === '"') { current += '"'; i++; }
                else { insideQuote = !insideQuote; }
            } else if (char === ',' && !insideQuote) {
                row.push(current);
                current = "";
            } else if ((char === '\n' || char === '\r') && !insideQuote) {
                if (current || row.length) { row.push(current); rows.push(row); row = []; current = ""; }
            } else {
                current += char;
            }
        }
        if (current || row.length) { row.push(current); rows.push(row); }
        return rows;
    }

    // ============================================================
    // DATA FETCHING FROM GOOGLE SHEETS (FIXED: GM_xmlhttpRequest, HTML detection, cache-first)
    // ============================================================
    function gmGet(url) {
        return new Promise((resolve, reject) => {
            if (!request) {
                reject(new Error('GM_xmlhttpRequest not available'));
                return;
            }
            request({
                method: 'GET', url, timeout: 90000,
                onload: r => r.status === 200 ? resolve(r.responseText) : reject(new Error('HTTP ' + r.status)),
                onerror: () => reject(new Error('Koneksi gagal')),
                ontimeout: () => reject(new Error('Timeout'))
            });
        });
    }

    async function downloadSheetData() {
        updateStatus('MENGUNDUH DATA SPREADSHEET...');
        let all = [];
        for (const gid of CONFIG.GIDS) {
            const url = `https://docs.google.com/spreadsheets/d/${CONFIG.SHEET_ID}/export?format=csv&gid=${gid}&t=${Date.now()}`;
            const csvText = await gmGet(url);
            if (!csvText) continue;

            // Detect HTML error page (access denied, not published, etc.)
            if (/<!doctype html|<html/i.test(csvText)) {
                throw new Error("Spreadsheet belum publik. Set 'Anyone with the link can view'.");
            }

            const rows = parseCSV(csvText);
            if (rows && rows.length > 1) {
                if (all.length === 0) all = rows;
                else for (let i = 1; i < rows.length; i++) all.push(rows[i]);
            }
        }

        if (all.length > 1) {
            cachedSheetData = all;
            await setCacheDB(CONFIG.CACHE_KEY_DATA, all);
            await setCacheDB(CONFIG.CACHE_KEY_TIME, Date.now());
        }
        return all;
    }

    async function ensureSheetData(forceRefresh = false) {
        // 1. Check in-memory cache first
        if (!forceRefresh && cachedSheetData && cachedSheetData.length > 1) {
            return cachedSheetData;
        }

        // 2. Prevent concurrent downloads
        if (sheetLoadPromise) return sheetLoadPromise;

        sheetLoadPromise = (async () => {
            const now = Date.now();

            // 3. Check IndexedDB cache
            const savedCache = await getCacheDB(CONFIG.CACHE_KEY_DATA);
            const cacheTime = await getCacheDB(CONFIG.CACHE_KEY_TIME) || 0;
            const savedValid = Array.isArray(savedCache) && savedCache.length > 1;

            if (!forceRefresh && savedValid && (now - cacheTime < CONFIG.CACHE_EXPIRY_MS)) {
                cachedSheetData = savedCache;
                return savedCache;
            }

            // 4. Download fresh data
            try {
                const fresh = await downloadSheetData();
                if (fresh.length > 1) return fresh;
                throw new Error('Data spreadsheet kosong');
            } catch (err) {
                // Download failed but we have valid old cache: use it instead of failing
                if (savedValid) {
                    cachedSheetData = savedCache;
                    showToast('Unduh gagal, memakai data tersimpan sebelumnya', 'warning');
                    sendBotErrorLog('ensureSheetData_fallback', err);
                    return savedCache;
                }
                throw err;
            }
        })();

        try {
            return await sheetLoadPromise;
        } finally {
            sheetLoadPromise = null;
        }
    }

    async function cariData(nikInput) {
        try {
            const target = normalizeNIK(nikInput);

            if (target.length !== 16) {
                showToast('NIK harus 16 digit', 'warning');
                return null;
            }

            // Ensure sheet data is loaded (checks cache first, downloads only if needed)
            const rows = await ensureSheetData(false);
            if (!rows || rows.length < 2) return null;

            for (let i = 1; i < rows.length; i++) {
                const row = rows[i];
                if (!row || row.length < 5) continue;
                const cells = row.map(col => String(col || '').trim());
                const rawNik = (cells.length > 2) ? (cells[0] || cells[1] || cells[2]) : '';

                if (normalizeNIK(rawNik) === target || cells.some(col => normalizeNIK(col) === target)) {
                    return {
                        nik: target,
                        nama: cells[7] || '',
                        sistole: cells[37] || '',
                        diastole: cells[38] || '',
                        bb: cells[40] || '',
                        tb: cells[41] || '',
                        lp: cells[43] || '',
                        gula: cells[58] || '100',
                        mata: cells[70] || 'Tidak',
                        merokok: cells[71] || ''
                    };
                }
            }

            // NIK not found in spreadsheet - do NOT invalidate cache
            // The cache TTL (1 hour) is the only valid refresh trigger
            return null;
        } catch (error) {
            sendBotErrorLog("cariData_Anak", error.message || error);
            updateStatus("ERROR JARINGAN: Cek Koneksi");
            return null;
        }
    }

    // ============================================================
    // DOM INTERACTOR CORE
    // ============================================================
    function triggerClick(el) {
        if (!el) return;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        const rect = el.getBoundingClientRect();
        ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(type => {
            el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
        });
        el.click();
    }

    function forceInject(element, value) {
        if (!element) return;
        try {
            let finalValue = String(value || '');
            if (element.type === 'number') {
                finalValue = finalValue.replace(/,/g, '.');
            } else {
                finalValue = finalValue.replace(/\./g, ',');
            }

            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
            nativeSetter.call(element, finalValue);

            if (element._valueTracker) element._valueTracker.setValue('');
            element.dispatchEvent(new Event('input', { bubbles: true }));
            element.dispatchEvent(new Event('change', { bubbles: true }));
            element.dispatchEvent(new Event('blur', { bubbles: true }));
            element.blur();
        } catch (e) {}
    }

    // ============================================================
    // SURVEYJS ENGINE HELPERS
    // ============================================================
    async function selectDropdownSurveyJS(optionText) {
        if (!BOT_RUNNING) return false;
        const dropdownTrigger = document.querySelector('.sd-dropdown, .sv-dropdown');
        if (!dropdownTrigger) return false;

        dropdownTrigger.click();
        await sleep(1200);

        const allOptions = [...document.querySelectorAll('.sv-list__item-body, .sd-list__item-body')];
        const targetOpt = allOptions.find(el => (el.innerText || '').toLowerCase().includes(optionText.toLowerCase()));

        if (targetOpt) {
            targetOpt.click();
            await sleep(800);
            return true;
        }
        dropdownTrigger.click();
        return false;
    }

    async function isiDropdownSurveyJS(soalSelector, optionText) {
        if (!BOT_RUNNING) return false;
        const questions = [...document.querySelectorAll('.sd-question, .sv-question')];
        const targetQ = questions.find(q => (q.innerText || '').toLowerCase().includes(soalSelector.toLowerCase()));
        if (!targetQ) return false;

        const valEl = targetQ.querySelector('.sd-dropdown__value, input.sd-dropdown__filter-string-input');
        if (valEl && (valEl.value || valEl.innerText || '').toLowerCase().includes(optionText.toLowerCase())) return true;

        const dropdownTrigger = targetQ.querySelector('.sd-dropdown, .sv-dropdown');
        if (!dropdownTrigger) return false;

        dropdownTrigger.scrollIntoView({ behavior: 'smooth', block: 'center' });
        dropdownTrigger.click();
        await sleep(850);

        const allOptions = [...document.querySelectorAll('.sv-list__item-body, .sd-list__item-body')];
        const targetOpt = allOptions.find(el => el.offsetParent !== null && (el.innerText || '').toLowerCase().includes(optionText.toLowerCase()));

        if (targetOpt) {
            targetOpt.click();
            await sleep(800);
            return true;
        }
        dropdownTrigger.click();
        return false;
    }

    async function pilihSemuaRadioLimit(text, limit = 99, exact = false) {
        let clicked = 0;
        const items = [...document.querySelectorAll('label, .ant-radio-wrapper, .sd-item, .sv-item')];

        for (const el of items) {
            if (!BOT_RUNNING || clicked >= limit) break;
            const txt = (el.innerText || '').trim().toLowerCase();
            const target = text.toLowerCase();
            const isMatch = exact ? (txt === target) : txt.includes(target);

            if (isMatch) {
                const radio = el.querySelector('input[type="radio"]');
                const questionContainer = el.closest('.sd-question, .sv-question, [role="radiogroup"]');
                let isQuestionAnswered = false;
                if (questionContainer) {
                    const allRadiosInQuestion = questionContainer.querySelectorAll('input[type="radio"]');
                    isQuestionAnswered = Array.from(allRadiosInQuestion).some(r => r.checked);
                }

                if (radio && !isQuestionAnswered) {
                    radio.click();
                    radio.dispatchEvent(new Event('change', { bubbles: true }));
                    radio.dispatchEvent(new Event('input', { bubbles: true }));
                    await sleep(600);
                    clicked++;
                }
            }
        }
        return clicked;
    }

    // ============================================================
    // FORM HANDLERS (PER TARGET)
    // ============================================================
    async function handleTelingaMataAnak(data) {
        try {
            updateStatus('MENGISI: SKRINING TELINGA & MATA ANAK...');
            await isiDropdownSurveyJS('daya dengar', 'sesuai umur'); await sleep(800);
            if ((data.mata || '').toLowerCase() === 'ya') { await isiDropdownSurveyJS('daya lihat', 'anak kurang'); }
            else { await isiDropdownSurveyJS('daya lihat', 'anak baik'); }
            await sleep(800);

            await isiDropdownSurveyJS('serumen impaksi', 'tidak ada serumen'); await sleep(800);
            await isiDropdownSurveyJS('infeksi telinga', 'tidak ada infeksi'); await sleep(800);

            if ((data.mata || '').toLowerCase() === 'ya') { await isiDropdownSurveyJS('selaput mata merah', 'curiga kelainan'); }
            else { await isiDropdownSurveyJS('selaput mata merah', 'normal'); }
            await sleep(800);
        } catch (e) { sendBotErrorLog("handleTelingaMataAnak", e.message); }
    }

    async function handleTelingaMataBalita(data) {
        try {
            updateStatus('MENGISI: SKRINING TELINGA & MATA BALITA...');
            await sleep(800);

            const jawabanBalita = [
                "Sesuai Umur",
                ((data.mata || '').toLowerCase() === 'ya' ? "Daya lihat anak kurang" : "Daya lihat anak baik"),
                "Tidak ada serumen impaksi",
                "Tidak ada infeksi telinga",
                "Normal"
            ];

            const semuaSoal = [...document.querySelectorAll('.sd-question, .sv-question, .sd-element')].filter(q => q.offsetParent !== null);

            for (let i = 0; i < semuaSoal.length; i++) {
                if (!BOT_RUNNING) break;
                const soal = semuaSoal[i];
                const targetJawaban = jawabanBalita[i];
                if (!targetJawaban) continue;

                soal.scrollIntoView({ behavior: 'smooth', block: 'center' });
                await sleep(500);

                const dropdown = soal.querySelector('.sd-dropdown, .sv-dropdown');
                if (dropdown) {
                    const teksKotak = (dropdown.innerText || '').toLowerCase().trim();
                    if (teksKotak.includes(targetJawaban.toLowerCase())) continue;

                    dropdown.click();
                    await sleep(800);

                    const allOptions = [...document.querySelectorAll('.sv-list__item-body, .sd-list__item-body, .sv-list__item, .sd-list__item')].filter(el => {
                        const rect = el.getBoundingClientRect();
                        return rect.width > 0 && rect.height > 0;
                    });
                    const targetOpt = allOptions.find(el => (el.innerText || '').toLowerCase().trim().includes(targetJawaban.toLowerCase()));

                    if (targetOpt) { targetOpt.click(); await sleep(1200); }
                    else { dropdown.click(); await sleep(500); }
                }
            }
            await sleep(800);
        } catch (e) { sendBotErrorLog("handleTelingaMataBalita", e.message); }
    }

    async function handlePemeriksaanGigi() {
        try {
            updateStatus('MENGISI TAHAP: PEMERIKSAAN GIGI...');
            await pilihSemuaRadioLimit('tidak', 99, false); await sleep(500);
            await pilihSemuaRadioLimit('normal', 99, false); await sleep(500);
            await pilihSemuaRadioLimit('tidak ada', 99, false); await sleep(500);

            const dropdowns = [...document.querySelectorAll('.sd-dropdown, .sv-dropdown')];
            for (const drop of dropdowns) {
                if (!BOT_RUNNING) break;
                if (!drop) continue;

                drop.scrollIntoView({ behavior: 'smooth', block: 'center' });
                drop.click();
                await sleep(800);

                const options = [...document.querySelectorAll('.sv-list__item-body, .sd-list__item-body')];
                const targetOpt = options.find(el => {
                    if (el.offsetParent === null) return false;
                    const txt = (el.innerText || '').toLowerCase().trim();
                    return txt.includes('tidak') || txt.includes('normal') || txt.includes('sehat');
                });

                if (targetOpt) { targetOpt.click(); await sleep(500); }
                else { drop.click(); await sleep(300); }
            }
        } catch (e) { sendBotErrorLog("handlePemeriksaanGigi", e.message); }
    }

    // ============================================================
    // FORM VALIDATION & SUBMIT
    // ============================================================
    function isFormValid() {
        const questions = document.querySelectorAll('.sd-question, .sv-question');
        for (const q of questions) {
            if (q.offsetParent === null) continue;
            const pertanyaan = (q.innerText || '').toLowerCase();
            if (pertanyaan.includes('pinhole') || pertanyaan.includes('funduskopi') ||
                pertanyaan.includes('foto torax') || pertanyaan.includes('foto toraks')) {
                continue;
            }

            const radios = q.querySelectorAll('input[type="radio"]');
            if (radios.length > 0) {
                const hasSelected = Array.from(radios).some(r => r.checked);
                if (!hasSelected) return { valid: false, container: q };
            }

            const dropdowns = q.querySelectorAll('.sd-dropdown, .sv-dropdown');
            for (const dd of dropdowns) {
                const valText = (dd.innerText || '').toLowerCase().trim();
                if (valText === 'select...' || valText === 'pilih...' || valText === '') {
                    return { valid: false, container: q };
                }
            }
        }
        return { valid: true };
    }

    async function klikKirim() {
        try {
            if (!BOT_RUNNING) return false;
            updateStatus('Mengirim data form...');
            await sleep(800);

            const btn = document.querySelector('.sd-navigation__complete-btn') ||
                [...document.querySelectorAll('button')].find(b => (b.innerText || '').toLowerCase().includes('kirim'));
            if (!btn) { updateStatus('Tombol kirim tidak ketemu!'); return false; }

            const currentUrl = location.href;
            btn.click();
            updateStatus('Menunggu respon validasi...');

            let isSuccess = false;
            for (let i = 0; i < 8; i++) {
                if (!BOT_RUNNING) return false;
                await sleep(500);
                if (location.href !== currentUrl || !document.body.contains(btn)) {
                    isSuccess = true;
                    break;
                }
            }

            if (isSuccess) {
                updateStatus('Kirim Berhasil! Berpindah halaman...');
                await sleep(1000);
                return true;
            } else {
                updateStatus('⚠️ Validasi Gagal!\nCek tanda merah pada soal yang belum terjawab.');
                sendBotErrorLog("klikKirim_Anak_Validasi", "Formulir gagal tervalidasi oleh sistem Kemenkes (merah).");
                return false;
            }
        } catch (e) {
            sendBotErrorLog("klikKirim_Anak", e.message);
            return false;
        }
    }

    // ============================================================
    // MAIN FORM FILLER (GIANT SWITCH BY PAGE TITLE)
    // ============================================================
    async function autoContinueForm() {
        try {
            const data = loadBOT();
            if (!data) { updateStatus('IDLE\nSiap Digunakan'); return; }

            BOT_RUNNING = true;
            updateStatus('MENUNGGU FORM DIMUAT...');

            for (let i = 0; i < 10; i++) {
                if (!BOT_RUNNING) return;
                if (document.querySelector('.sd-question, .sv-question, input')) break;
                await sleep(800);
            }
            await sleep(800);
            if (!BOT_RUNNING) return;

            const title = document.body.innerText.toLowerCase();
            const realInputs = [...document.querySelectorAll('input')].filter(el =>
                (!el.type || el.type === 'text' || el.type === 'number') &&
                !el.closest('.ant-select') && !el.closest('.sd-dropdown')
            );

            let currentId = null;

            if (title.includes('telinga dan mata')) {
                currentId = 'telinga_mata';
                if (title.includes('skrining telinga dan mata - balita') || title.includes('balita dan anak prasekolah')) {
                    updateStatus('MENGISI TAHAP: TELINGA & MATA (BALITA)');
                    await handleTelingaMataBalita(data);
                } else {
                    updateStatus('MENGISI TAHAP: TELINGA & MATA (ANAK/DEWASA)');
                    await pilihSemuaRadioLimit('normal', 99, false); await sleep(800);
                    await pilihSemuaRadioLimit('tidak', 99, false); await sleep(800);
                }
            }
            else if (title.includes('skrining pertumbuhan - balita') || title.includes('balita dan anak prasekolah')) {
                currentId = 'gizi_balita';
                updateStatus('MENGISI TAHAP: SKRINING PERTUMBUHAN BALITA');
                const inputBB = document.querySelector('input[placeholder*="kilogram" i]') || realInputs[0];
                if (inputBB) forceInject(inputBB, data.bb); await sleep(800);
                const inputTB = document.querySelector('input[placeholder*="tinggi badan" i]') || realInputs[1];
                if (inputTB) forceInject(inputTB, data.tb); await sleep(800);
                await isiDropdownSurveyJS('posisi pengukuran', 'berdiri'); await sleep(800);
                await isiDropdownSurveyJS('lingkar kepala', 'normal'); await sleep(800);
            }
            else if (title.includes('gizi anak') || title.includes('imt/u')) {
                currentId = 'gizi';
                updateStatus('MENGISI TAHAP: GIZI ANAK');
                const inputBB = document.querySelector('input[placeholder*="satuan kg" i]') ||
                    document.querySelector('input[placeholder*="Berat Badan" i]') || realInputs[0];
                const inputTB = document.querySelector('input[placeholder*="tinggi badan" i]') || realInputs[1];
                const inputLP = realInputs.find(el => (el.placeholder || '').toLowerCase().includes('hasil pengukuran') &&
                    !(el.placeholder || '').toLowerCase().includes('tinggi badan')) || realInputs[2];
                if (inputBB) forceInject(inputBB, data.bb); await sleep(800);
                if (inputTB) forceInject(inputTB, data.tb); await sleep(800);
                if (inputLP) forceInject(inputLP, data.lp); await sleep(850);
            }
            else if (title.includes('pemeriksaan gula darah anak')) {
                currentId = 'gula';
                updateStatus('MENGISI TAHAP: PEMERIKSAAN GULA DARAH ANAK');
                await pilihSemuaRadioLimit('tidak', 99, true); await sleep(800);
                const inputGula = document.querySelector('input[placeholder*="Isi sesuai hasil" i]') || realInputs[0];
                if (inputGula) forceInject(inputGula, data.gula); await sleep(800);
            }
            else if (title.includes('tekanan darah anak')) {
                currentId = 'tensi';
                updateStatus('MENGISI TAHAP: TEKANAN DARAH ANAK');
                await pilihSemuaRadioLimit('tidak', 99, true); await sleep(800);
                const inSistol = document.querySelector('input[placeholder*="Sistolik" i]') || realInputs[0];
                const inDiastol = document.querySelector('input[placeholder*="Diastolik" i]') || realInputs[1];
                if (inSistol) forceInject(inSistol, data.sistole); await sleep(800);
                if (inDiastol) forceInject(inDiastol, data.diastole); await sleep(850);
            }
            else if (title.includes('x-ray tb')) {
                currentId = 'tb';
                updateStatus('MENGISI TAHAP: TUBERKULOSIS ANAK');
                await pilihSemuaRadioLimit('tidak batuk', 1, false); await sleep(800);
                await pilihSemuaRadioLimit('tidak', 99, true); await sleep(800);
            }
            else if (title.includes('frambusia')) { currentId = 'frambusia'; updateStatus('MENGISI TAHAP: FRAMBUSIA'); await pilihSemuaRadioLimit('tidak', 99, false); await selectDropdownSurveyJS('tidak ada'); }
            else if (title.includes('kusta')) { currentId = 'kusta'; updateStatus('MENGISI TAHAP: KUSTA'); await pilihSemuaRadioLimit('tidak', 99, false); await selectDropdownSurveyJS('tidak ada'); }
            else if (title.includes('skabies')) { currentId = 'skabies'; updateStatus('MENGISI TAHAP: SKABIES'); await pilihSemuaRadioLimit('tidak', 99, false); await selectDropdownSurveyJS('tidak ada'); }
            else if (title.includes('pemeriksaan gigi')) { currentId = 'gigi'; await handlePemeriksaanGigi(); }
            else if (title.includes('kebugaran jasmani')) {
                currentId = 'jasmani';
                updateStatus('MENGISI TAHAP: KEBUGARAN JASMANI');
                let bb = parseFloat(data.bb) || 0;
                let tb = parseFloat(data.tb) || 0;
                let hasilKebugaran = 'Baik';
                if (bb > 0 && tb > 0) {
                    let imt = bb / ((tb / 100) * (tb / 100));
                    if (imt >= 18.5 && imt <= 22.9) hasilKebugaran = 'Baik';
                    else if ((imt >= 17.0 && imt < 18.5) || (imt > 22.9 && imt <= 24.9)) hasilKebugaran = 'Cukup';
                    else if ((imt >= 16.0 && imt < 17.0) || (imt > 24.9 && imt <= 29.9)) hasilKebugaran = 'Kurang';
                    else if (imt < 16.0 || imt > 29.9) hasilKebugaran = 'Kurang';
                }
                await isiDropdownSurveyJS('kebugaran jasmani', hasilKebugaran); await sleep(800);
            }

            // Fallback: match by TARGETS list
            if (!currentId) {
                const foundTarget = CONFIG.TARGETS.find(t => title.includes(t.txt));
                if (foundTarget) {
                    currentId = foundTarget.id;
                    updateStatus(`MENGISI TAHAP: ${foundTarget.txt.toUpperCase()}`);
                }
            }

            if (!BOT_RUNNING) return;
            if (currentId) addCompleted(currentId);

            // Check for "Simpan" button (final save on main page) vs "Kirim" (form submit)
            let finalSaveBtn = Array.from(document.querySelectorAll('button')).find(el =>
                el.innerText.includes('Simpan') && !el.className.includes('sd-navigation')
            );
            if (finalSaveBtn) {
                finalSaveBtn.click();
                clearBOT();
                clearCompleted();
                gmDelete(CONFIG.STORAGE.PASIEN_AKTIF);
                playSound('selesai');
                updateStatus('Data Anak Berhasil Disimpan & Selesai!\nSilakan pilih menu selanjutnya.');
                syncUI();
                showToast("Bot Anak sukses input semua pemeriksaan!", "success");
            } else {
                await klikKirim();
            }
        } catch (e) {
            sendBotErrorLog("autoContinueForm_GiantSwitch_Anak", e.message || e);
            updateStatus("Melewati error, mencoba antrean lain...");
        }
    }

    // ============================================================
    // TRACKER ROUTER (SMART DOM TRAVERSAL)
    // ============================================================
    function getNextTarget() {
        try {
            const completed = getCompleted();
            const formRows = [...document.querySelectorAll('div[id^="rowfrm"]')];

            for (const row of formRows) {
                const allElements = [...row.querySelectorAll('*')];
                let actionBtn = allElements.find(el => {
                    const txt = (el.innerText || el.textContent || '').trim().toLowerCase();
                    return (txt === 'input data' || txt === 'ubah data') && el.children.length === 0;
                });

                if (!actionBtn) {
                    actionBtn = allElements.find(el => (el.innerText || '').trim().toLowerCase().includes('input data'));
                }
                if (!actionBtn) continue;

                // Traverse up to grid row container (Kemenkes layout)
                let rowContainer = row.closest('.grid') || row.closest('.border-y-solid') || row.parentElement?.parentElement;
                if (!rowContainer) continue;

                // Title column is usually col-span-2
                const titleCol = rowContainer.querySelector('.col-span-2') || rowContainer;
                const txt = (titleCol.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();

                const found = CONFIG.TARGETS.find(t => txt.includes(t.txt));
                if (found && !completed.includes(found.id)) {
                    return { btn: actionBtn, id: found.id, title: found.txt };
                }
            }
            return null;
        } catch (e) {
            sendBotErrorLog("getNextTarget_Anak", e.message || e);
            return null;
        }
    }

    async function mainLoopCKG(data) {
        try {
            updateStatus('MENCARI ANTRIAN...');
            await sleep(1000);

            let nextItem = getNextTarget();
            if (!nextItem) { await sleep(1000); nextItem = getNextTarget(); }

            if (!BOT_RUNNING) return;
            if (!nextItem) {
                clearBOT();
                clearCompleted();
                BOT_RUNNING = false;
                gmDelete(CONFIG.STORAGE.PASIEN_AKTIF);
                playSound('selesai');
                updateStatus('SELESAI SEMUA PEMERIKSAAN\nSilakan pilih menu selanjutnya.');
                syncUI();
                showToast("BOT ANAK/REMAJA SUKSES INPUT SEMUA PEMERIKSAAN!", "success");
                return;
            }

            updateStatus('MEMBUKA TARGET:\n' + nextItem.title.toUpperCase());
            await sleep(800);
            triggerClick(nextItem.btn);
        } catch (e) {
            sendBotErrorLog("mainLoopCKG_Anak", e.message || e);
            await sleep(2000);
        }
    }

    // ============================================================
    // UI (MODERN, DRAGGABLE, ESTAFET-AWARE)
    // ============================================================
    function updateStatus(text) {
        const el = document.getElementById('bot-status');
        if (el) el.innerText = text;
    }

    function stopBOT() {
        BOT_RUNNING = false;
        clearBOT();
        clearCompleted();
        gmDelete(CONFIG.STORAGE.LAST_NIK);
        updateStatus('BOT DIHENTIKAN. DATA DIRESET.');
        showToast("Proses bot dihentikan secara paksa.", "warning");
        syncUI();
    }

    function syncUI() {
        const data = loadBOT();
        const btnStart = document.getElementById('run-bot');
        const inputNik = document.getElementById('nik-bot');
        const estafetWrap = document.getElementById('estafet-wrap');
        const statusEl = document.getElementById('bot-status');

        if (!btnStart || !inputNik || !estafetWrap) return;

        if (data) {
            btnStart.style.display = 'none';
            estafetWrap.style.display = 'none';
            inputNik.value = data.nik || '';
            inputNik.disabled = true;
        } else {
            btnStart.style.display = 'block';
            let lastNik = gmGet(CONFIG.STORAGE.LAST_NIK);
            if (lastNik) {
                estafetWrap.style.display = 'flex';
                if (inputNik.value === '') inputNik.value = lastNik;
                inputNik.disabled = false;
            } else {
                estafetWrap.style.display = 'none';
                inputNik.value = '';
                inputNik.disabled = false;
                if (statusEl && !statusEl.innerText.includes('DIHENTIKAN')) {
                    updateStatus('Siap Digunakan. Masukkan NIK.');
                }
            }
        }
    }

    function createUI() {
        if (document.getElementById(CONFIG.UI_ID)) return;
        const box = document.createElement('div');
        box.id = CONFIG.UI_ID;
        box.innerHTML = `
            <div id="drag-handle">INPUT CKG ANAK & REMAJA</div>
            <div id="bot-status">Menyiapkan Database, Klik Start !...</div>
            <input id="nik-bot" placeholder="Masukkan NIK">
            <div id="btn-wrap">
                <button id="run-bot">START</button><button id="stop-bot">BATAL</button>
            </div>
            <div id="estafet-wrap" style="display:none; gap:8px; margin-top:8px;">
                <button id="btn-to-skrining" style="flex:1; background:#3b82f6; color:#fff; border:none; padding:8px; border-radius:8px; cursor:pointer; font-weight:bold; transition:0.2s; box-shadow:0 2px 5px rgba(0,0,0,0.5);">⏮️ SKRINING</button>
                <button id="btn-to-daftar" style="flex:1; background:#6b7280; color:#fff; border:none; padding:8px; border-radius:8px; cursor:pointer; font-weight:bold; transition:0.2s; box-shadow:0 2px 5px rgba(0,0,0,0.5);">🔙 DAFTAR</button>
            </div>
        `;

        const style = document.createElement('style');
        style.textContent = `
            #auto-ckg-ui {
                position: fixed; top: 100px; right: 20px; width: 300px;
                background: rgba(15, 15, 15, 0.95); backdrop-filter: blur(15px);
                border: 1px solid rgba(255, 204, 0, 0.5); border-radius: 16px;
                z-index: 2147483647; padding: 15px; box-shadow: 0 8px 32px rgba(0,0,0,0.5);
                font-family: 'Segoe UI', sans-serif; color: white; cursor: default;
            }
            #drag-handle {
                padding: 5px; text-align: center; font-weight: bold; color: #ffcc00;
                cursor: move; margin-bottom: 10px; border-bottom: 1px solid #333;
            }
            #bot-status {
                background: rgba(0,0,0,0.4); border-radius: 8px; padding: 10px; font-weight:bold;
                min-height: 50px; margin-bottom: 10px; color: #ffcc00; display:flex; align-items:center; justify-content:center;
                font-size: 13px; text-align: center; white-space: pre-wrap;
            }
            #nik-bot {
                width: 100%; box-sizing: border-box; padding: 10px; border: 1px solid #ffcc00; outline:none; font-weight:bold; text-align:center;
                border-radius: 8px; background: #000; color: #ffcc00; margin-bottom: 10px;
            }
            #btn-wrap { display: flex; gap: 8px; }
            #run-bot, #stop-bot {
                flex: 1; border: none; padding: 10px; border-radius: 8px; box-shadow:0 2px 5px rgba(0,0,0,0.5);
                font-weight: bold; cursor: pointer; transition: 0.2s;
            }
            #run-bot { background: #ffcc00; color: #000; }
            #run-bot:hover { background: #e6b800; }
            #stop-bot { background: #ff4444; color: white; }
            #stop-bot:hover { background: #cc0000; }
            #btn-to-skrining:hover { background: #2563eb; }
            #btn-to-daftar:hover { background: #4b5563; }
        `;
        document.head.appendChild(style);
        document.body.appendChild(box);

        // Draggable
        const handle = document.getElementById('drag-handle');
        if (handle) {
            let isDragging = false, offsetX, offsetY;
            handle.onmousedown = (e) => { isDragging = true; offsetX = e.clientX - box.offsetLeft; offsetY = e.clientY - box.offsetTop; box.style.opacity = "0.8"; };
            document.onmousemove = (e) => { if (isDragging) { box.style.left = (e.clientX - offsetX) + 'px'; box.style.top = (e.clientY - offsetY) + 'px'; box.style.right = 'auto'; } };
            document.onmouseup = () => { isDragging = false; box.style.opacity = "1"; };
        }

        // START
        document.getElementById('run-bot').onclick = async () => {
            if (BOT_RUNNING) { showToast("Bot masih berjalan!", "warning"); return; }
            const nik = document.getElementById('nik-bot').value;
            if (!nik) { showToast("Masukkan NIK pasien!", "warning"); return; }

            updateStatus('MENGAMBIL DATA SPREADSHEET...');
            const data = await cariData(nik);
            if (!data) {
                showToast("Data Pasien Anak tidak ditemukan!", "error");
                return updateStatus('DATA TIDAK DITEMUKAN');
            }

            BOT_RUNNING = true;
            saveBOT(data);
            clearCompleted();
            syncUI();

            updateStatus('MEMULAI BOT ANAK...');
            showToast("Memulai Injeksi Form Input Anak...", "info");
            await sleep(500);
            await mainLoopCKG(data);
        };

        // STOP
        document.getElementById('stop-bot').onclick = stopBOT;

        // ESTAFET -> SKRINING
        const btnSkrining = document.getElementById('btn-to-skrining');
        if (btnSkrining) {
            btnSkrining.onclick = () => {
                const nik = document.getElementById('nik-bot').value;
                if (!confirm('Anda yakin ingin kembali ke Modul SKRINING?')) return;

                clearBOT(); clearCompleted(); gmDelete(CONFIG.STORAGE.LAST_NIK);
                gmSet(CONFIG.STORAGE.PASIEN_AKTIF, JSON.stringify({ nik: nik, kategori: 'skrining' }));
                gmSet(CONFIG.STORAGE.CKG_MODE, 'skrining');

                updateStatus('Beralih ke Skrining...');
                showToast("Beralih ke Modul Skrining...", "success");
                setTimeout(() => location.reload(), 500);
            };
        }

        // ESTAFET -> DAFTAR
        const btnDaftar = document.getElementById('btn-to-daftar');
        if (btnDaftar) {
            btnDaftar.onclick = () => {
                if (!confirm('Anda yakin ingin mereset memori dan kembali ke daftar awal?')) return;

                clearBOT(); clearCompleted(); gmDelete(CONFIG.STORAGE.LAST_NIK);
                gmDelete(CONFIG.STORAGE.PASIEN_AKTIF);
                gmSet(CONFIG.STORAGE.CKG_MODE, 'daftar');

                updateStatus('Membersihkan data & memuat ulang...');
                showToast("Beralih ke Modul Pendaftaran...", "success");
                setTimeout(() => location.reload(), 500);
            };
        }

        syncUI();
    }

    // ============================================================
    // INIT / AUTO RESUME SUPERVISOR
    // ============================================================
    // Ensure UI exists
    setInterval(createUI, 1000);

    // Supervisor loop: handles form pages & main page resume
    setInterval(async () => {
        try {
            if (BOT_RUNNING) return;

            const currentUrl = window.location.href;
            const isFormPage = currentUrl.includes('form.kemkes.go.id') ||
                document.querySelector('.sd-root-modern, .sv-root-modern, .sd-page');
            const isMainPage = currentUrl.includes('sehatindonesiaku.kemkes.go.id');

            if (isFormPage) {
                BOT_RUNNING = true;
                await autoContinueForm();
                BOT_RUNNING = false;
            } else if (isMainPage) {
                let data = loadBOT();
                let estafetRaw = gmGet(CONFIG.STORAGE.PASIEN_AKTIF);

                if (estafetRaw && !data) {
                    const estafet = JSON.parse(estafetRaw);
                    if (estafet.kategori === 'anak') {
                        updateStatus('Estafet Anak Diterima. Mengunduh data...');
                        data = await cariData(estafet.nik);
                        if (data) saveBOT(data);
                        playSound('sukses');
                    }
                }

                if (data) {
                    BOT_RUNNING = true;
                    updateStatus('MELANJUTKAN OTOMATIS...\nMencari Form Berikutnya');
                    await mainLoopCKG(data);
                }
            }
        } catch (e) {
            sendBotErrorLog("Interval_Supervisor_Anak", e.message || e);
        }
    }, 2000);

})(typeof GM_xmlhttpRequest !== "undefined" ? GM_xmlhttpRequest : null);
