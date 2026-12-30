(function () {
    let busy = false;
    let cachedPrograms = null;
    let cachedProgramsAt = 0;

    async function rpc(name, params) {
        const cfg = window.PASKI_CONFIG;
        const tok = sessionStorage.getItem("paski_session_token") || localStorage.getItem("paski_session_token");
        if (!cfg || !tok) return null;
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
        return res.json();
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

    async function loadImageCanvas(url) {
        const r = await fetch(url, { mode: "cors" });
        if (!r.ok) throw new Error("fetch");
        const blob = await r.blob();
        const u = URL.createObjectURL(blob);
        try {
            const im = await new Promise((res, rej) => {
                const el = new Image();
                el.onload = () => res(el);
                el.onerror = rej;
                el.src = u;
            });
            const c = document.createElement("canvas");
            c.width = im.naturalWidth; c.height = im.naturalHeight;
            c.getContext("2d", { willReadFrequently: true }).drawImage(im, 0, 0);
            return c;
        } finally { URL.revokeObjectURL(u); }
    }

    async function getActivePrograms() {
        if (cachedPrograms && (Date.now() - cachedProgramsAt < 300000)) return cachedPrograms;
        const pr = await rpc("rpc_list_programs");
        if (!pr || !pr.ok || !Array.isArray(pr.items)) return [];
        cachedPrograms = pr.items.filter(p => Array.isArray(p.rules) && p.rules.some(r => (r.markers || []).length > 0));
        cachedProgramsAt = Date.now();
        return cachedPrograms;
    }

    async function runAutoProgramTagger() {
        if (busy || document.hidden) return;
        const tok = sessionStorage.getItem("paski_session_token") || localStorage.getItem("paski_session_token");
        if (!tok) return;
        busy = true;
        try {
            const pendingRes = await rpc("rpc_get_unclassified_program_paski", { p_limit: 10 });
            if (!pendingRes || !pendingRes.ok || !Array.isArray(pendingRes.items) || !pendingRes.items.length) return;

            const programs = await getActivePrograms();
            if (!programs.length) return;

            const results = [];
            for (let i = 0; i < pendingRes.items.length; i += 2) {
                const chunk = pendingRes.items.slice(i, i + 2);
                await Promise.all(chunk.map(async (it) => {
                    try {
                        const cvs = await loadImageCanvas(it.image_url);
                        const matches = [];
                        for (const prog of programs) {
                            const score = evalProgram(cvs, prog);
                            if (score !== null) matches.push({ program_id: prog.id, score });
                        }
                        results.push({ pasek_id: it.id, matches });
                    } catch {
                        // Przy chwilowym błędzie pobierania obrazka NIE oznaczamy jako sprawdzonego
                    }
                }));
            }
            if (!results.length) return;

            const sub = await rpc("rpc_submit_auto_program_matches", { p_results: results });
            if (sub && sub.ok && sub.newly_tagged > 0) {
                window.dispatchEvent(new CustomEvent("paski:programs-tagged", {
                    detail: { newly_tagged: sub.newly_tagged, ids: results.map(r => r.pasek_id) }
                }));
            }
        } catch {
            // Ciche pominięcie — nie przerywa pracy strony
        } finally {
            busy = false;
        }
    }

    window.runAutoProgramTagger = runAutoProgramTagger;
    setTimeout(runAutoProgramTagger, 2200);
    setInterval(runAutoProgramTagger, 45000);
})();
