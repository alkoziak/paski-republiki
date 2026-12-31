(function () {
    "use strict";

    let busy = false;
    let cachedPrograms = null;
    let cachedProgramsAt = 0;
    let statusEl = null;
    let hideTimer = null;
    const failedCounts = new Map(); // pasek_id -> liczba błędów pobrania w tej sesji
    const skipUntil = new Map();    // pasek_id -> timestamp do kiedy pomijać

    const PROGRAM_CACHE_MS = 30000;
    const POLL_INTERVAL_MS = 10000;
    const BATCH_SIZE = 12;
    const CONCURRENCY = 4;
    const FETCH_TIMEOUT_MS = 10000;

    function getToken() {
        return sessionStorage.getItem("paski_session_token") || localStorage.getItem("paski_session_token");
    }

    function showMiniStatus(text, isDone) {
        if (!document.body) return;
        if (!statusEl) {
            statusEl = document.createElement("div");
            statusEl.style.cssText = [
                "position:fixed", "bottom:16px", "left:16px", "z-index:990",
                "background:rgba(15,23,42,0.94)", "border:1px solid rgba(59,130,246,0.5)",
                "color:#e2e8f0", "padding:8px 13px", "border-radius:10px",
                "font-size:12px", "font-weight:700", "box-shadow:0 10px 26px rgba(0,0,0,0.45)",
                "backdrop-filter:blur(8px)", "transition:opacity 0.25s",
                "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif",
                "pointer-events:none", "opacity:0"
            ].join(";");
            document.body.appendChild(statusEl);
        }
        clearTimeout(hideTimer);
        statusEl.textContent = text;
        statusEl.style.borderColor = isDone ? "rgba(34,197,94,0.55)" : "rgba(59,130,246,0.55)";
        statusEl.style.opacity = "1";
        if (isDone) {
            hideTimer = setTimeout(() => { if (statusEl) statusEl.style.opacity = "0"; }, 3500);
        }
    }

    async function rpc(name, params) {
        const cfg = window.PASKI_CONFIG;
        const tok = getToken();
        if (!cfg || !tok) return null;
        try {
            const res = await fetch(`${cfg.SUPABASE_URL}/rest/v1/rpc/${name}`, {
                method: "POST",
                headers: {
                    "apikey": cfg.SUPABASE_ANON_KEY,
                    "Authorization": `Bearer ${cfg.SUPABASE_ANON_KEY}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify(Object.assign({ p_token: tok }, params || {}))
            });
            if (!res.ok) return null;
            return await res.json();
        } catch (err) {
            console.warn("[AutoTagger] RPC error:", name, err);
            return null;
        }
    }

    function decodeSig(b64) {
        try {
            const bin = atob(b64);
            if (bin.length !== 432) return null;
            const arr = new Uint8Array(432);
            for (let i = 0; i < 432; i++) arr[i] = bin.charCodeAt(i);
            return arr;
        } catch { return null; }
    }

    function markerSim(cvs, m) {
        const ref = decodeSig(m.signature || "");
        if (!ref) return 0;
        const fw = cvs.width, fh = cvs.height;
        const mx = +m.x || 0, my = +m.y || 0;
        const mw = Math.max(0.005, +m.w || 0.05), mh = Math.max(0.005, +m.h || 0.1);
        const refLum = new Float32Array(144);
        let rm = 0;
        for (let i = 0; i < 144; i++) {
            const l = 0.299 * ref[i * 3] + 0.587 * ref[i * 3 + 1] + 0.114 * ref[i * 3 + 2];
            refLum[i] = l; rm += l;
        }
        rm /= 144;
        let rv = 0;
        for (let i = 0; i < 144; i++) rv += (refLum[i] - rm) ** 2;
        const rs = Math.sqrt(rv / 144);

        const tmp = document.createElement("canvas");
        tmp.width = 12; tmp.height = 12;
        const tctx = tmp.getContext("2d", { willReadFrequently: true });
        let best = 0;

        for (const dx of [0, -0.015, 0.015]) {
            for (const dy of [0, -0.025, 0.025]) {
                const x1 = Math.max(0, Math.min(fw - 2, Math.round((mx + dx) * fw)));
                const y1 = Math.max(0, Math.min(fh - 2, Math.round((my + dy) * fh)));
                const x2 = Math.max(x1 + 1, Math.min(fw, Math.round((mx + dx + mw) * fw)));
                const y2 = Math.max(y1 + 1, Math.min(fh, Math.round((my + dy + mh) * fh)));
                tctx.drawImage(cvs, x1, y1, x2 - x1, y2 - y1, 0, 0, 12, 12);
                const d = tctx.getImageData(0, 0, 12, 12).data;
                let abs = 0, cm = 0;
                const cl = new Float32Array(144);
                for (let i = 0; i < 144; i++) {
                    abs += Math.abs(d[i * 4] - ref[i * 3]) + Math.abs(d[i * 4 + 1] - ref[i * 3 + 1]) + Math.abs(d[i * 4 + 2] - ref[i * 3 + 2]);
                    const l = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
                    cl[i] = l; cm += l;
                }
                cm /= 144;
                const cs = 1 - abs / (144 * 3 * 255);
                let sc = cs;
                if (rs >= 8) {
                    let cov = 0, cv = 0;
                    for (let i = 0; i < 144; i++) {
                        const cd = cl[i] - cm;
                        cov += cd * (refLum[i] - rm);
                        cv += cd * cd;
                    }
                    const cstd = Math.sqrt(cv / 144);
                    sc = 0.55 * cs + 0.45 * Math.max(0, cstd < 4 ? 0 : (cov / 144) / (cstd * rs));
                }
                if (sc > best) best = sc;
            }
        }
        return best;
    }

    function evalProgram(cvs, prog) {
        const rules = Array.isArray(prog.rules) ? prog.rules : [];
        const thr = Number(prog.threshold || 0.72);
        const mode = prog.match_mode === "all" ? "all" : "any";
        for (const rule of rules) {
            const ms = Array.isArray(rule.markers) ? rule.markers : [];
            if (!ms.length) continue;
            const scores = ms.map(m => markerSim(cvs, m));
            const hits = scores.filter(s => s >= thr).length;
            const ok = mode === "all" ? hits === ms.length : hits >= 1;
            if (ok) {
                return Math.round((mode === "all" ? Math.min(...scores) : Math.max(...scores)) * 100) / 100;
            }
        }
        return null;
    }

    async function fetchBlobWithTimeout(url) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
        try {
            const r = await fetch(url, { mode: "cors", cache: "reload", signal: ac.signal });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return await r.blob();
        } finally {
            clearTimeout(timer);
        }
    }

    // Odporne na zatruty cache Chrome (non-CORS <img> -> fetch cors!)
    async function loadImageCanvas(url) {
        let blob;
        try {
            blob = await fetchBlobWithTimeout(url);
        } catch (firstErr) {
            const sep = url.includes("?") ? "&" : "?";
            blob = await fetchBlobWithTimeout(`${url}${sep}_at=${Date.now()}`);
        }
        const objUrl = URL.createObjectURL(blob);
        try {
            const im = await new Promise((res, rej) => {
                const el = new Image();
                el.onload = () => res(el);
                el.onerror = rej;
                el.src = objUrl;
            });
            const c = document.createElement("canvas");
            c.width = im.naturalWidth; c.height = im.naturalHeight;
            c.getContext("2d", { willReadFrequently: true }).drawImage(im, 0, 0);
            return c;
        } finally {
            URL.revokeObjectURL(objUrl);
        }
    }

    async function getActivePrograms(forceRefresh) {
        if (!forceRefresh && cachedPrograms && (Date.now() - cachedProgramsAt < PROGRAM_CACHE_MS)) {
            return cachedPrograms;
        }
        const pr = await rpc("rpc_list_programs");
        if (!pr || !pr.ok || !Array.isArray(pr.items)) return cachedPrograms || [];
        cachedPrograms = pr.items.filter(p => Array.isArray(p.rules) && p.rules.some(r => (r.markers || []).length > 0));
        cachedProgramsAt = Date.now();
        return cachedPrograms;
    }

    function getActiveExcludedIds() {
        const now = Date.now();
        const out = [];
        for (const [id, until] of skipUntil.entries()) {
            if (until > now) out.push(id);
            else skipUntil.delete(id);
        }
        return out;
    }

    async function runAutoProgramTagger(opts) {
        if (busy || document.hidden || !getToken()) return;
        busy = true;
        let totalProcessed = 0;
        let totalTagged = 0;

        try {
            const forcePrograms = Boolean(opts && opts.forcePrograms);
            const programs = await getActivePrograms(forcePrograms);
            if (!programs.length) return;

            // Pętla do zera: przetwarza WSZYSTKIE nowe paski (np. po nocy bez logowania!)
            for (let round = 0; round < 35; round++) {
                if (document.hidden || !getToken()) break;

                const excludeIds = getActiveExcludedIds();
                const pendingRes = await rpc("rpc_get_unclassified_program_paski", {
                    p_limit: BATCH_SIZE,
                    p_exclude_ids: excludeIds
                });
                if (!pendingRes || !pendingRes.ok || !Array.isArray(pendingRes.items) || !pendingRes.items.length) {
                    break;
                }

                const list = pendingRes.items;
                const rem = Number(pendingRes.remaining || list.length);
                if (round === 0 || totalProcessed % 12 === 0) {
                    showMiniStatus(`📺 Kategoryzacja nowych pasków... (${totalProcessed}/${totalProcessed + rem})`, false);
                }

                const results = [];
                for (let i = 0; i < list.length; i += CONCURRENCY) {
                    const chunk = list.slice(i, i + CONCURRENCY);
                    await Promise.all(chunk.map(async (it) => {
                        try {
                            const cvs = await loadImageCanvas(it.image_url);
                            const matches = [];
                            for (const prog of programs) {
                                const score = evalProgram(cvs, prog);
                                if (score !== null) matches.push({ program_id: prog.id, score });
                            }
                            results.push({ pasek_id: it.id, matches });
                            failedCounts.delete(it.id);
                        } catch (imgErr) {
                            const fc = (failedCounts.get(it.id) || 0) + 1;
                            failedCounts.set(it.id, fc);
                            console.warn(`[AutoTagger] Błąd obrazka #${it.id} (próba ${fc}/3):`, imgErr.message || imgErr);
                            if (fc >= 3) {
                                // Odłóż wadliwy obrazek na 2 min, żeby NIE blokował reszty nowych pasków!
                                skipUntil.set(it.id, Date.now() + 120000);
                            }
                        }
                    }));
                }

                if (!results.length) {
                    // Wszystkie w tej paczce padły — nie zapętlaj w nieskończoność
                    break;
                }

                const sub = await rpc("rpc_submit_auto_program_matches", { p_results: results });
                if (!sub || !sub.ok) {
                    console.warn("[AutoTagger] Błąd zapisu:", sub);
                    break;
                }

                totalProcessed += Number(sub.processed || 0);
                totalTagged += Number(sub.newly_tagged || 0);

                if (Number(sub.newly_tagged || 0) > 0) {
                    window.dispatchEvent(new CustomEvent("paski:programs-tagged", {
                        detail: { newly_tagged: sub.newly_tagged, ids: sub.tagged_ids || [] }
                    }));
                }

                // Jeśli ktoś inny w międzyczasie skategoryzował tę samą paczkę, sprawdź kolejną
                if (list.length < BATCH_SIZE && rem <= list.length) break;
                await new Promise(r => setTimeout(r, 120));
            }

            if (totalProcessed > 0) {
                console.info(`[AutoTagger] Sklasyfikowano ${totalProcessed} nowych pasków (przypisano tagów: ${totalTagged}).`);
                showMiniStatus(`✓ Auto-programy: sprawdzono ${totalProcessed}, otagowano ${totalTagged}`, true);
            }
        } catch (err) {
            console.warn("[AutoTagger] Wyjątek:", err);
        } finally {
            busy = false;
        }
    }

    window.runAutoProgramTagger = runAutoProgramTagger;

    // Natychmiastowe wyzwalacze: start, powrót do karty, focus, powrót sieci + co 10s!
    setTimeout(() => runAutoProgramTagger({ forcePrograms: true }), 2500);
    setInterval(() => runAutoProgramTagger({ forcePrograms: false }), POLL_INTERVAL_MS);
    document.addEventListener("visibilitychange", () => {
        if (!document.hidden) runAutoProgramTagger({ forcePrograms: true });
    });
    window.addEventListener("focus", () => runAutoProgramTagger({ forcePrograms: true }));
    window.addEventListener("online", () => runAutoProgramTagger({ forcePrograms: true }));
})();
