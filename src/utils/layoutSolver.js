/**
 * Layout-Solver für kleine Artikel-Anzeigen – reine Logik ohne InDesign.
 *
 * Eingaben: Layout-Modell (get_layout_model), Breiten-Tabellen der Textrahmen
 * (Zeilen relativ zur Rahmenoberkante), Bildmaske und -merkmale. Daraus werden
 * Kandidaten erzeugt (Bildzone × Textspalte × Textvarianten × Anker), per
 * harter Regeln vorgefiltert, als Szene mit scoreLayout() bewertet und divers
 * ausgewählt. Kandidaten sind serialisierbar (toSpec) und werden vom Handler
 * in InDesign angewandt.
 *
 * Längen in mm (Seitenkoordinaten), Schriftgrade/Zeilenabstände in pt.
 * Bounds [top, left, bottom, right], Rechtecke intern { top, left, bottom, right }.
 */
import { boundsToRect, intersectRect, rectDistance, unionRect, rectToArray, anyCloser } from './imageMask.js';
import { makeMappers } from './imageFeatures.js';
import { deepMerge, fracRange } from './layoutModel.js';
import { scoreLayout, scoringConfig, colorInk, placeImageData, zBefore, leadRole, sceneWeights, overhangArea, PT_MM } from './layoutScore.js';

export const SOLVER_DEFAULTS = {
    measure: {
        // Breiten-Tabelle: minWidth .. Satzspiegelbreite in step-Schritten (mm)
        minWidth: 20,
        step: 2.5,
        // Schriftgrad-Stufen je Richtung innerhalb allow.pointSize (2 → −15 %, −7,5 %, 0, +7,5 %, +15 %)
        sizeSteps: 2,
        // Trennvarianten je Rolle (Namen aus config.hyphenation.variants oder 'asIs'); default = übrige Rollen
        hyphenation: { headline: ['off'], default: ['off', 'on'] },
        // Eine Probe (Breite setzen + Zeilen lesen) kostet ~50 ms; größere Skripte riskieren Bridge-Timeout (30 s) und InDesign-Hänger
        maxProbesPerScript: 60,
    },
    // Faktoren auf den mitskalierten Zeilenabstand der Headline (geklemmt auf allow.leading)
    headlineLeading: [0.9, 1],
    topologies: ['imageLeft', 'imageRight', 'imageTop', 'imageBottom', 'overlay'],
    // Anteil der Bildzone am Satzspiegel (Breite bzw. Höhe)
    splits: [0.4, 0.5, 0.6],
    // Bild randabfallend an der Außenseite (und unten) erzeugen
    bleed: true,
    // Motivgröße relativ zu „passt in Zone“: contain ≤ 1, bleed > 1 (bis minPpi)
    // Bilder an Satzspiegellinien ragen um scoring.imageOverhang × Bildgröße darüber hinaus (0 = bündig)
    imageScales: { contain: [1, 0.85], bleed: [1.2, 1.4], overlay: [0.7, 0.6, 0.5] },
    // Abstand Text ↔ Bildzone und zwischen Textblöcken: Modulname (format.modules) oder mm
    textImageGap: 'margin',
    blockGap: 'gap',
    // vorausgewählte Textvarianten je Spaltenbreite
    variantsPerText: { headline: 3, default: 2 },
    // motifTop: Versalhöhe der ersten Zeile = Motiv-Oberkante; motifBottom: letzte Grundlinie = Standlinie
    stackAnchors: ['top', 'motifTop', 'motifBottom', 'center', 'bottom'],
    // underImage: unter dem Bild, bündig mit dessen Außenkante (nur Bild links/rechts)
    priceAnchors: ['below', 'belowRight', 'cornerBR', 'cornerBL', 'groundR', 'groundL', 'motifSide', 'besideDesc', 'underImage'],
    // Höchstzahl bewerteter Kandidaten (Rest geschichtet per seed gezogen)
    budget: 4000,
    polygon: { enabled: true, maxShapes: 24, gap: 1.5, minWidth: 12, slice: 0.5 },
    // Logos (Rollen roles) nach der Bewertung ohne Logo setzen: Skalierung gegenüber dem Original (≤ minPpi),
    // Abstand zu Text und Motiv (Modulname oder mm); für die refine besten Kandidaten und je Topologie die
    // perTopology besten je bis zu maxPlacements Positionen (vorsortiert nach Balance) voll bewerten
    // maskGrid: gröberes Raster als beim Hauptbild – Logo-Zellen gehen paarweise in S2/S6 ein
    logo: { roles: ['logo'], scales: [1, 0.85, 0.7, 1.15], gap: 'gap', refine: 60, perTopology: 10, maxPlacements: 10, maskGrid: 24 },
    // Auswahl: bester Kandidat, dann maximal verschiedene Merkmale unter Score ≥ minScore × bester; erreicht dort
    // keiner minDistance (Merkmals-Distanz 0..1), der beste ≥ fallbackScore × bester, der sie erreicht
    diversity: {
        minScore: 0.9, fallbackScore: 0.8, minDistance: 0.5,
        weights: { arrangement: 0.3, topology: 0.05, imageCell: 0.15, imageSize: 0.15, bleed: 0.1, textColumns: 0.1, order: 0.05, priceRel: 0.05, priceCol: 0.05, polygon: 0.05, logoCell: 0.1 },
    },
    seed: 1,
};

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const rd = (v, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d + 0 : v);
const clamp01 = v => Math.max(0, Math.min(1, v));
const mean = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
const std = a => { const m = mean(a); return a.length ? Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length) : 0; };
const area = r => (r ? Math.max(0, r.bottom - r.top) * Math.max(0, r.right - r.left) : 0);

/** Solver-Parameter: Defaults mit config.solver mischen und prüfen. */
export function solverConfig(config = {}, overrides = {}) {
    const s = deepMerge(deepMerge(SOLVER_DEFAULTS, isObj(config.solver) ? config.solver : {}), overrides);
    const pos = (v, l) => { if (!(typeof v === 'number' && v > 0)) throw new Error(`config.solver.${l} must be a number > 0`); };
    pos(s.measure.minWidth, 'measure.minWidth');
    pos(s.measure.step, 'measure.step');
    pos(s.budget, 'budget');
    if (!Array.isArray(s.topologies) || !s.topologies.length) throw new Error('config.solver.topologies must be a non-empty array');
    const known = ['imageLeft', 'imageRight', 'imageTop', 'imageBottom', 'overlay'];
    for (const t of s.topologies) if (!known.includes(t)) throw new Error(`config.solver.topologies: unknown '${t}' (allowed ${known.join(', ')})`);
    for (const f of s.splits) if (!(f > 0.15 && f < 0.85)) throw new Error('config.solver.splits must be fractions between 0.15 and 0.85');
    if (!(s.diversity.minScore > 0 && s.diversity.minScore <= 1)) throw new Error('config.solver.diversity.minScore must be a fraction 0..1 of the best score');
    return s;
}

/** Deterministischer Zufall (mulberry32). */
export function rng(seed = 1) {
    let a = (Number(seed) >>> 0) || 1;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function moduleMm(fmt, key) {
    if (typeof key === 'number') return key;
    return fmt.modules?.[key] ?? Math.min(...fmt.margins) / 2;
}

// ------------------------------------------------------------------ Messplan

/**
 * Parameter für das UXP-Messskript (wird als JSON eingebettet).
 * @param {object} config aufgelöste Projekt-Konfiguration
 * @param {object} sc solverConfig()
 * @param {{layer?:string|null}} opts
 */
export function measurePlan(config, sc, { layer = null } = {}) {
    const hy = config.hyphenation;
    const resolve = names => names.map(n => {
        if (n === 'asIs') return { name: n, props: {} };
        if (!hy.variants[n]) throw new Error(`config.solver.measure.hyphenation: unknown variant '${n}'`);
        return { name: n, props: hy.variants[n] };
    });
    const byRole = {};
    for (const [role, names] of Object.entries(sc.measure.hyphenation || {})) byRole[role] = resolve(names);
    if (!byRole.default) byRole.default = resolve(hy.default?.length ? hy.default : ['asIs']);
    return {
        layer,
        exclude: layer ? null : config.sourceLayers?.exclude || null,
        rules: config.match,
        roles: config.roles,
        hyph: byRole,
        minW: sc.measure.minWidth,
        step: sc.measure.step,
        sizeSteps: sc.measure.sizeSteps,
        maxProbes: sc.measure.maxProbesPerScript,
    };
}

/** Erlaubte Schriftgrade (pt, auf 0,25 pt gerundet) gegenüber ref innerhalb allow.pointSize. */
export function plannedSizes(ref, allow, steps) {
    const [lo, hi] = fracRange(allow?.pointSize);
    if ((!lo && !hi) || !steps) return [ref];
    const out = [];
    for (let k = -steps; k <= steps; k++) {
        let v = Math.round(ref * (1 + (k < 0 ? -lo : hi) * k / steps) * 4) / 4;
        v = Math.min(ref * (1 + hi), Math.max(ref * (1 + lo), v));
        v = Math.round(v * 100) / 100;
        if (!out.includes(v)) out.push(v);
    }
    // Referenzgrad zuerst
    return out.sort((a, b) => Math.abs(a - ref) - Math.abs(b - ref) || a - b);
}

/**
 * Mess-Aufträge aus dem Modell: je Textrahmen × Grad × Trennvariante eine
 * Breitenliste (keepTogether: nur Satzspiegelbreite, Trennung aus).
 * @returns {Array<{id:number, role:string, pt:number, ref:number, hyph:{name:string, props:object}, keep:boolean, widths:number[]}>}
 */
export function planMeasureJobs(model, plan) {
    const ta = model.format.typeArea;
    const maxW = Math.round((ta[3] - ta[1]) * 100) / 100;
    const widths = [];
    for (let w = plan.minW; w < maxW - 1e-6; w += plan.step) widths.push(Math.round(w * 100) / 100);
    widths.push(maxW);
    const jobs = [];
    for (const it of model.items) {
        if (it.kind !== 'text' || !it.style) continue;
        const allow = plan.roles[it.role]?.allow || {};
        const keep = !!allow.keepTogether;
        const sizes = plannedSizes(it.style.size, allow, plan.sizeSteps);
        const vars = keep ? [{ name: 'off', props: { hyphenation: false } }]
            : allow.hyphenation ? (plan.hyph[it.role] || plan.hyph.default) : [{ name: 'asIs', props: {} }];
        for (const pt of sizes) for (const hyph of vars) {
            jobs.push({ id: it.id, role: it.role, pt, ref: it.style.size, hyph, keep, widths: keep ? [maxW] : widths });
        }
    }
    return jobs;
}

/** Aufträge in Skript-Pakete mit höchstens max Proben teilen (lange Breitenlisten werden aufgeteilt). */
export function batchJobs(jobs, max = 60) {
    const batches = [];
    let cur = [], n = 0;
    for (const job of jobs) {
        let rest = job.widths;
        while (rest.length) {
            const room = max - n;
            if (room <= 0) { batches.push(cur); cur = []; n = 0; continue; }
            const part = rest.slice(0, room);
            rest = rest.slice(room);
            cur.push({ ...job, widths: part });
            n += part.length;
        }
    }
    if (cur.length) batches.push(cur);
    return batches;
}

/**
 * Messergebnisse aller Pakete zu Rahmen-Tabellen zusammenführen; gleiche
 * Umbrüche benachbarter Breiten werden zu Bereichen w:[min, max] vereinigt.
 * @param {Array<object>} results je Paket { frames:[{id, role, ref, refLd, align, paras, rows:[{w, pt, ld, hyph, ov, lines}]}] }
 */
export function mergeMeasurements(results) {
    const frames = new Map();
    for (const r of results) for (const f of r.frames || []) {
        if (!frames.has(f.id)) frames.set(f.id, { ...f, rows: [] });
        const F = frames.get(f.id);
        if (f.error) { F.error = f.error; continue; }
        F.rows.push(...(f.rows || []));
    }
    for (const F of frames.values()) {
        const groups = new Map();
        for (const row of F.rows) {
            const k = `${row.pt}|${row.hyph}`;
            if (!groups.has(k)) groups.set(k, []);
            groups.get(k).push(row);
        }
        const merged = [];
        for (const rows of groups.values()) {
            rows.sort((a, b) => a.w[0] - b.w[0]);
            for (const row of rows) {
                const last = merged[merged.length - 1];
                const sig = row.ov ? '#ov' : (row.lines || []).map(l => l[0]).join('|');
                if (last && last.pt === row.pt && last.hyph === row.hyph && last._sig === sig) { last.w[1] = Math.max(last.w[1], row.w[1]); continue; }
                merged.push({ ...row, w: [...row.w], _sig: sig });
            }
        }
        F.rows = merged.map(({ _sig, ...r }) => r);
    }
    return { frames: [...frames.values()] };
}

// ------------------------------------------------------------------ Textvarianten

/**
 * Textvarianten eines gemessenen Rahmens. Zeilen bleiben relativ zur
 * Rahmenoberkante/-linken. Headline-Zeilenabstand wird synthetisch variiert
 * (Grundlinien-Abstände skaliert; gilt für einen Absatz mit einheitlichem Durchschuss).
 * @param {object} m Messung { id, role, ref, refLd, align, paras, inset, rows:[{w:[min,max], pt, ld, hyph, ov, lines}] }
 * @param {object} allow config.roles[role].allow
 * @param {{origLeading:number, leadingFactors:number[]}} o
 */
export function textVariants(m, allow = {}, { origLeading = m.refLd, leadingFactors = [1] } = {}) {
    const out = [];
    const lf = typeof allow.leading === 'number' ? allow.leading : 0;
    const ldLo = origLeading * (1 - lf), ldHi = origLeading * (1 + lf);
    for (const row of m.rows || []) {
        if (row.ov || !row.lines?.length) continue;
        const base = row.lines.map(l => ({ text: l[0], base: l[1], asc: l[2], desc: l[3], x: l[4], width: l[5], pe: !!l[6], hy: !!l[7] }));
        const lds = new Set();
        const canLead = lf > 0 && m.paras === 1 && base.length > 1;
        for (const f of canLead ? leadingFactors : [1]) lds.add(rd(Math.min(ldHi, Math.max(ldLo, row.ld * f)), 2));
        if (!canLead) { lds.clear(); lds.add(rd(row.ld, 2)); }
        for (const ld of lds) {
            const k = row.ld ? ld / row.ld : 1;
            const fb = base[0].base;
            const lines = base.map(l => ({ ...l, base: fb + (l.base - fb) * k }));
            const vis = lines.filter(l => String(l.text).trim() !== '');
            if (!vis.length) continue;
            const last = vis[vis.length - 1];
            out.push({
                key: `${m.id}|${row.pt}|${ld}|${row.hyph}|${row.w[0]}`,
                elId: m.id, role: m.role, pt: row.pt, ld, ldAuto: Math.abs(ld - row.ld) < 0.01, hyph: row.hyph,
                wMin: row.w[0], wMax: row.w[1], align: m.align,
                lines,
                n: vis.length,
                top: Math.min(...vis.map(l => l.base - l.asc)),
                bottom: Math.max(...vis.map(l => l.base + l.desc)),
                fb, lb: last.base,
                maxW: Math.max(...vis.map(l => l.x + l.width)),
                hyphens: lines.filter(l => l.hy).length,
            });
        }
    }
    return out;
}

/** Lokale typografische Güte einer Variante 0..1 (Vorauswahl, angelehnt an S8). */
export function variantQuality(tv, role, ty = {}) {
    const vis = tv.lines.filter(l => String(l.text).trim() !== '');
    const ws = vis.map(l => l.width);
    const parts = [];
    if (role === 'headline') {
        const [lo, hi] = ty.headlineBalance || [0.3, 0.75];
        parts.push(vis.length > 1 ? clamp01((Math.min(...ws) / Math.max(...ws) - lo) / (hi - lo)) : 1);
        parts.push(tv.hyphens ? 0.3 : 1);
        parts.push(vis.length <= 3 ? 1 : 0.5);
    } else {
        if (vis.length > 1) {
            const maxW = Math.max(...ws), rel = ws[ws.length - 1] / maxW;
            parts.push(rel < (ty.shortLastLine ?? 0.2) ? 0 : /\s/.test(String(vis[vis.length - 1].text).trim()) ? 1 : 0.5);
            const body = ws.slice(0, -1);
            if (body.length > 1) parts.push(1 - clamp01(std(body) / maxW / (ty.ragMax ?? 0.15)));
            parts.push(clamp01(1 - tv.hyphens * (ty.hyphenPenalty ?? 0.15)));
            const cpl = mean(vis.slice(0, -1).map(l => String(l.text).length));
            const [lo, hi] = ty.charsPerLine || [30, 60];
            parts.push(cpl < lo ? clamp01(1 - (lo - cpl) / 15) : cpl > hi ? clamp01(1 - (cpl - hi) / 15) : 1);
        } else parts.push(1);
    }
    return mean(parts);
}

/**
 * Varianten, die in eine Spalte der Breite W passen: Rahmenbreite = min(W, wMax).
 * Top-k nach Güte, verschieden nach (Zeilenzahl, Grad).
 */
export function pickVariants(tvs, W, k, role, ty) {
    const fit = tvs.filter(tv => tv.wMin <= W + 1e-6);
    const scored = fit.map(tv => ({ tv, q: variantQuality(tv, role, ty) + (role === 'headline' ? 0.05 * (tv.pt / (tvs[0]?.pt || tv.pt)) : 0) }))
        .sort((a, b) => b.q - a.q || b.tv.wMin - a.tv.wMin);
    const out = [], seen = new Set();
    for (const s of scored) {
        const key = `${s.tv.n}|${s.tv.pt}|${s.tv.ld}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ ...s.tv, W: rd(Math.min(W, s.tv.wMax), 2), q: s.q });
        if (out.length >= k) break;
    }
    return out;
}

/** Zeilen einer Variante an Rahmenposition (x, y) und Rahmenbreite W; Ausrichtung center/right verschiebt. */
export function placeLines(tv, x, y, W = tv.wMin) {
    const a = String(tv.align || '').toUpperCase();
    const dx = /CENTER/.test(a) ? (W - tv.wMin) / 2 : /RIGHT/.test(a) && !/JUSTIFIED/.test(a) ? W - tv.wMin : 0;
    return tv.lines.map(l => ({
        text: l.text, baseline: y + l.base, top: y + l.base - l.asc, bottom: y + l.base + l.desc,
        x: x + l.x + dx, width: l.width, hyphenated: l.hy, paragraphEnd: l.pe,
    }));
}

// ------------------------------------------------------------------ Bild

/**
 * Platzierungsunabhängige Bilddaten in normierten Koordinaten (Seitenorientierung):
 * Motiv-BBox, Mindestausschnitt (safeCrop), Standlinie.
 */
export function imageNorm(mask, feat, { flipH = false, flipV = false } = {}) {
    const m = makeMappers({ imageBounds: [0, 0, 1, 1], flipH, flipV });
    let motif = null, safe = null, ground = null;
    if (feat?.motif) {
        motif = m.nRect(feat.motif);
        if (feat.focus) {
            const bx = (feat.motif[2] - feat.motif[0]) * 0.1, by = (feat.motif[3] - feat.motif[1]) * 0.1;
            const r = feat.focus.region;
            safe = m.nRect([Math.max(feat.motif[0], r[0] - bx), Math.max(feat.motif[1], r[1] - by), Math.min(feat.motif[2], r[2] + bx), Math.min(feat.motif[3], r[3] + by)]);
        }
        if (feat.ground) {
            const y = (feat.ground.p0[1] + feat.ground.p1[1]) / 2;
            ground = flipV ? 1 - y : y;
        }
    } else if (mask?.cells?.length) {
        let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
        for (const c of mask.cells) { x0 = Math.min(x0, c[2]); y0 = Math.min(y0, c[3]); x1 = Math.max(x1, c[4]); y1 = Math.max(y1, c[5]); }
        motif = m.nRect([x0, y0, x1, y1]);
    }
    if (!motif) motif = [0, 0, 1, 1];
    // Motivzellen [x0, y0, x1, y1] in Seitenorientierung für den sichtbaren Motivanteil (H12)
    const cells = mask?.cells?.length
        ? mask.cells.map(c => [flipH ? 1 - c[4] : c[2], flipV ? 1 - c[5] : c[3], flipH ? 1 - c[2] : c[4], flipV ? 1 - c[3] : c[5]])
        : [[motif[1], motif[0], motif[3], motif[2]]];
    const cellsArea = cells.reduce((a, c) => a + (c[2] - c[0]) * (c[3] - c[1]), 0);
    return { motif, safe: safe || motif, ground, cells, cellsArea };
}

/** Anteil der Motivfläche im sichtbaren Bereich vis bei Bildbounds ib (Rechtecke in mm). */
export function motifVisibleShare(norm, ib, vis) {
    if (!vis || !(norm.cellsArea > 0)) return 0;
    const w = ib.right - ib.left, h = ib.bottom - ib.top;
    let a = 0;
    for (const [x0, y0, x1, y1] of norm.cells) {
        const dx = Math.min(ib.left + x1 * w, vis.right) - Math.max(ib.left + x0 * w, vis.left);
        const dy = Math.min(ib.top + y1 * h, vis.bottom) - Math.max(ib.top + y0 * h, vis.top);
        if (dx > 0 && dy > 0) a += dx * dy;
    }
    return a / (norm.cellsArea * w * h);
}

const snap = (v, step, base = 0) => base + Math.round((v - base) / step) * step;

/**
 * Bild-Setups: Topologie, Bildzone, Textspalte, Platzierung (Bild-/Rahmenbounds),
 * sichtbare Motivrechtecke und Merkmale in Seiten-mm. Setups mit sichtbarem
 * Motivanteil < minMotifVisible (H12) entfallen; Anzahl in out.motifHidden.
 */
export function imageSetups(P, sc) {
    const { fmt, img } = P;
    const TA = boundsToRect(fmt.typeArea), PB = boundsToRect(fmt.page.bounds), BB = boundsToRect(fmt.imageBleedBox);
    const g = moduleMm(fmt, sc.blockGap), gTI = moduleMm(fmt, sc.textImageGap);
    if (!img) return [{ key: 'text', topo: 'textOnly', C: TA, image: null }];
    const out = [];
    const taW = TA.right - TA.left, taH = TA.bottom - TA.top;
    const [mt, ml, mb, mr] = img.norm.motif;
    const mbw = mr - ml, mbh = mb - mt;
    const maxImgW = img.px ? img.px[0] / img.minPpi * 25.4 : Infinity;
    const allowCut = P.config?.allowMotifCut !== false;
    const scc = scoringConfig(P.config);
    const minVis = scc.rules.H12?.enabled === false ? 0 : (P.config?.minMotifVisible ?? 0);
    const ovh = scc.imageOverhang;
    let motifHidden = 0;

    /** Motiv mit Skalierung f und Anker ha/va in Zone Zz eingepasst; Rahmen = Zone (Anschnitt-Seiten bis BB) ∩ Bild. */
    const fit = (Zz, bleedSides, f, ha, va) => {
        const Zw = Zz.right - Zz.left, Zh = Zz.bottom - Zz.top;
        const imgW = Math.min(Zw / mbw, Zh * img.aspect / mbh) * f;
        const imgH = imgW / img.aspect;
        const mW = mbw * imgW, mH = mbh * imgH;
        const mx = ha === 'left' ? Zz.left : ha === 'right' ? Zz.right - mW : Zz.left + (Zw - mW) / 2;
        const my = va === 'top' ? Zz.top : va === 'bottom' ? Zz.bottom - mH : Zz.top + (Zh - mH) / 2;
        const ib = { left: mx - ml * imgW, top: my - mt * imgH };
        ib.right = ib.left + imgW; ib.bottom = ib.top + imgH;
        const fz = { ...Zz };
        for (const s of bleedSides) fz[s] = BB[s];
        // Rahmen höchstens im Ausschnitt der Vorlage (img.crop, Seitenorientierung)
        const [cx0, cy0, cx1, cy1] = img.crop || [0, 0, 1, 1];
        let src = intersectRect(ib, { left: ib.left + cx0 * imgW, top: ib.top + cy0 * imgH, right: ib.left + cx1 * imgW, bottom: ib.top + cy1 * imgH });
        // Rechteck-Bild (imageCutout: false): Rahmen = Motivrechteck
        if (img.rect && src) src = intersectRect(src, { left: mx, top: my, right: mx + mW, bottom: my + mH });
        return { imgW, imgH, mx, my, mW, mH, ib, frame: src && intersectRect(fz, src) };
    };

    const push = (topo, split, Z, C, bleedSides, kind, scales, anchors) => {
        // Zonenseiten auf Satzspiegellinien (ohne Anschnitt-Seiten): dort ragt das Bild um ovh × eigene Größe hinaus
        const ovSides = ovh > 0 ? ['top', 'left', 'bottom', 'right'].filter(s => !bleedSides.includes(s) && Math.abs(Z[s] - TA[s]) < 0.01) : [];
        for (const f of scales) {
            for (const [ha, va] of anchors) {
                let pl = fit(Z, bleedSides, f, ha, va);
                // Zone um ovh × Rahmengröße erweitern und neu einpassen; der Rahmen wächst mit, daher wenige Runden bis zum Fixpunkt
                for (let it = 0; it < 4 && ovSides.length && pl.frame; it++) {
                    const fw = pl.frame.right - pl.frame.left, fh = pl.frame.bottom - pl.frame.top, Zo = { ...Z };
                    for (const s of ovSides) {
                        const d = ovh * (s === 'left' || s === 'right' ? fw : fh);
                        Zo[s] = s === 'top' || s === 'left' ? Math.max(PB[s], Z[s] - d) : Math.min(PB[s], Z[s] + d);
                    }
                    pl = fit(Zo, bleedSides, f, ha, va);
                }
                const { imgW, imgH, mx, my, mW, mH, ib, frame } = pl;
                if (!frame || imgW > maxImgW + 1e-6) continue;
                if (ovSides.length) {
                    const a = overhangArea(TA, frame, ovh);
                    if (ovSides.some(s => (s === 'top' || s === 'left' ? frame[s] < a[s] - 0.05 : frame[s] > a[s] + 0.05))) continue;
                }
                // Rahmenkante an Anschnitt-Seite muss den Bildanschnitt erreichen
                if (bleedSides.some(s => (s === 'top' || s === 'left' ? frame[s] > BB[s] + 0.01 : frame[s] < BB[s] - 0.01))) continue;
                const motifR = { left: mx, top: my, right: mx + mW, bottom: my + mH };
                const visible = intersectRect(frame, PB);
                // Motiv nur an Anschnitt-Seiten beschneiden, mit allowMotifCut: false gar nicht
                const cutSides = ['top', 'left', 'bottom', 'right'].filter(s => (s === 'top' || s === 'left' ? motifR[s] < visible[s] - 0.05 : motifR[s] > visible[s] + 0.05));
                if (cutSides.some(s => !allowCut || !bleedSides.includes(s))) continue;
                const [st, sl, sb, sr] = img.norm.safe;
                const safeR = { left: ib.left + sl * imgW, top: ib.top + st * imgH, right: ib.left + sr * imgW, bottom: ib.top + sb * imgH };
                if (safeR.left < visible.left - 0.05 || safeR.top < visible.top - 0.05 || safeR.right > visible.right + 0.05 || safeR.bottom > visible.bottom + 0.05) continue;
                const share = cutSides.length ? motifVisibleShare(img.norm, ib, visible) : 1;
                if (share < minVis - 1e-3) { motifHidden++; continue; }
                const ppi = img.px ? img.px[0] / (imgW / 25.4) : null;
                out.push({
                    key: `${topo}|${split ?? ''}|${bleedSides.join('')}|${kind}${f}|${ha}${va}`,
                    topo, split, bleed: bleedSides, kind, scale: f, anchor: `${ha}-${va}`,
                    Z, C,
                    image: {
                        frame: [frame.top, frame.left, frame.bottom, frame.right].map(v => rd(v, 3)),
                        imageBounds: [ib.top, ib.left, ib.bottom, ib.right].map(v => rd(v, 3)),
                        effPpi: ppi ? [rd(ppi, 0), rd(ppi, 0)] : null,
                        widthMm: rd(imgW, 2),
                        motifVisible: rd(share, 3),
                    },
                });
            }
        }
    };

    const contain = sc.imageScales.contain, bleedS = sc.imageScales.bleed;
    // Bild links/rechts: zusätzlich eine Zone so breit wie das größte Bild (minPpi, Satzspiegelhöhe), Rest für die Textspalte
    const sideW = Math.min(mbw * maxImgW, taH * img.aspect * mbw / mbh) / (1 + ovh) - g / 2;
    const sideSplits = [...sc.splits];
    const fSide = sideW / taW;
    if (fSide > 0.15 && fSide < 0.85 && sideSplits.every(f => Math.abs(f - fSide) > 0.02)) sideSplits.push(fSide);
    // H14 (alles im Satzspiegel): Varianten ohne Anschnitt liegen schon in der Zone ⊂ Satzspiegel
    const bleed = sc.bleed && scc.rules.H14?.enabled !== true;
    for (const topo of sc.topologies) {
        if (topo === 'overlay') {
            // Text auf dem Bild braucht Freiflächen aus der Freistellung
            if (img.rect) continue;
            const anchors = [['right', 'bottom'], ['left', 'bottom'], ['center', 'bottom']];
            push(topo, null, TA, TA, [], 'overlay', sc.imageScales.overlay, anchors);
            continue;
        }
        const side = topo === 'imageLeft' || topo === 'imageRight';
        for (const f of side ? sideSplits : sc.splits) {
            if (side) {
                const left = topo === 'imageLeft';
                // Zone aus der Bildgröße abrunden, damit das Bild bei minPpi hineinpasst
                const zw = f === fSide ? Math.floor(f * taW / g + 1e-9) * g : null;
                const xs = zw != null ? (left ? TA.left + zw : TA.right - zw) : snap(left ? TA.left + f * taW : TA.right - f * taW, g, TA.left);
                const Z = left ? { ...TA, right: xs } : { ...TA, left: xs };
                const C = left ? { ...TA, left: xs + gTI } : { ...TA, right: xs - gTI };
                if (C.right - C.left < sc.measure.minWidth) continue;
                const outer = left ? 'left' : 'right', inner = left ? 'right' : 'left';
                // inner: Motivkante an der Zonengrenze → gleichmäßiger Abstand zur Textspalte
                // outer-top: Platz unter dem Bild für Preis oder Logo
                push(topo, f, Z, C, [], 'contain', contain, [[outer, 'top'], [outer, 'center'], [outer, 'bottom'], [inner, 'bottom'], ['center', 'center']]);
                if (bleed) {
                    push(topo, f, { ...Z, [outer]: PB[outer] }, C, [outer], 'bleed', bleedS, [[inner, 'center'], [inner, 'bottom']]);
                    push(topo, f, { ...Z, [outer]: PB[outer], bottom: PB.bottom }, C, [outer, 'bottom'], 'bleed', bleedS, [[inner, 'top']]);
                }
            } else {
                const top = topo === 'imageTop';
                const ys = snap(top ? TA.top + f * taH : TA.bottom - f * taH, g, TA.top);
                const Z = top ? { ...TA, bottom: ys } : { ...TA, top: ys };
                const C = top ? { ...TA, top: ys + gTI } : { ...TA, bottom: ys - gTI };
                if (C.bottom - C.top < 8) continue;
                const outer = top ? 'top' : 'bottom', inner = top ? 'bottom' : 'top';
                push(topo, f, Z, C, [], 'contain', contain, [['center', outer], ['left', outer], ['right', outer]]);
                if (bleed) push(topo, f, { ...Z, [outer]: PB[outer] }, C, [outer], 'bleed', bleedS, [['center', inner], ['right', inner]]);
            }
        }
    }
    out.motifHidden = motifHidden;
    return out;
}

/** Motivrechtecke, -BBox, Standlinie und Merkmale eines Setups in Seiten-mm (gecacht am Setup). */
export function placeSetupImage(setup, P) {
    if (!setup.image || setup.placed) return setup.placed;
    const { img, fmt } = P;
    const d = placeImageData(img.mask, img.feat, {
        imageBounds: setup.image.imageBounds, frameBounds: setup.image.frame, pageBounds: fmt.page.bounds, flip: img.flip,
    });
    const motif = d.motifRects || [];
    const box = unionRect(motif);
    const gl = d.features?.groundLine;
    setup.placed = {
        motifRects: motif, motifFullArea: d.motifFullArea, motifBox: box, features: d.features,
        ground: gl && Math.abs(gl.angle) <= 2 ? (gl.yLeft + gl.yRight) / 2 : box?.bottom ?? null,
    };
    return setup.placed;
}

// ------------------------------------------------------------------ Kandidaten

/** Rechteck einer Zeile. */
const lineRect = l => ({ top: l.top, bottom: l.bottom, left: l.x, right: l.x + l.width });
const visLines = t => t.lines.filter(l => String(l.text).trim() !== '');
/** Versalhöhe einer Textvariante in mm. */
const capOf = (T, tv) => (T.metrics?.cap ? T.metrics.cap * tv.pt / T.ref : tv.pt * PT_MM * 0.7);

function blockBox(lines) {
    return unionRect(lines.filter(l => String(l.text).trim() !== '').map(lineRect));
}

/** Optionen für prefilter aus scoring: abgeschaltete Regeln (scoring.rules.Hx.enabled false) prüft auch die Vorprüfung nicht. */
export function prefilterOptions(scoring, roles) {
    const R = scoring.rules, on = k => R[k]?.enabled !== false;
    return {
        typeArea: on('H2'),
        textGap: on('H9') ? 1 : 0,
        minGap: on('H8') ? (R.H8?.minGap ?? 1) : 0,
        lead: on('H11') ? leadRole(roles) : null,
        rowOverlap: scoring.readingFlow.rowOverlap,
    };
}

/** Harte Vorprüfung ohne Scorer: Satzspiegel (H2), Textabstände (H9), Motivabstand (H8), Headline zuerst (H11). Liefert Verstöße je Element-id. */
export function prefilter(cand, P, { minGap = 1, textGap = 1, typeArea = true, lead = null, rowOverlap = 0.3 } = {}) {
    const TA = boundsToRect(P.fmt.typeArea);
    const bad = {};
    const tol = 0.05;
    if (lead) {
        const ro = cand.texts.filter(t => t.box && Number.isFinite(P.config.roles?.[t.role]?.readingOrder));
        for (const a of ro.filter(t => t.role === lead)) for (const b of ro) {
            if (b.role !== lead && !zBefore(a.box, b.box, rowOverlap)) (bad[b.id] ||= []).push(`order:${a.id}`);
        }
    }
    if (typeArea) for (const t of cand.texts) {
        const b = t.box;
        // unten zählt die letzte Grundlinie (wie H2)
        if (!b || b.top < TA.top - tol || b.left < TA.left - tol || Math.max(...visLines(t).map(l => l.baseline)) > TA.bottom + tol || b.right > TA.right + tol) (bad[t.id] ||= []).push('typeArea');
    }
    for (let i = 0; i < cand.texts.length; i++) for (let j = i + 1; j < cand.texts.length; j++) {
        const a = cand.texts[i], b = cand.texts[j];
        if (rectDistance(a.box, b.box) >= textGap) continue;
        const close = a.lines.some(la => b.lines.some(lb => String(la.text).trim() && String(lb.text).trim() && rectDistance(lineRect(la), lineRect(lb)) < textGap));
        if (close) { (bad[a.id] ||= []).push(`text:${b.id}`); (bad[b.id] ||= []).push(`text:${a.id}`); }
    }
    const pl = cand.placed;
    if (pl?.motifBox) {
        for (const t of cand.texts) {
            if (rectDistance(t.box, pl.motifBox) >= minGap) continue;
            const hit = t.lines.some(l => {
                if (!String(l.text).trim()) return false;
                const r = lineRect(l);
                if (rectDistance(r, pl.motifBox) >= minGap) return false;
                return anyCloser(r, pl.motifRects, minGap);
            });
            if (hit) (bad[t.id] ||= []).push('motif');
        }
    }
    return bad;
}

/** Element-Eintrag eines Kandidaten aus Variante und Rahmenposition. */
function placeText(T, tv, x, y, W) {
    const lines = placeLines(tv, x, y, W);
    const box = blockBox(lines);
    return {
        id: T.id, role: T.role, tv, x, y, W,
        frame: [y, x, y + tv.bottom + 0.3, x + W].map(v => rd(v, 3)),
        lines, box,
    };
}

/**
 * Alle Kandidaten eines Setups. Texte mit readingOrder (ohne keepTogether)
 * werden gestapelt, keepTogether-Texte (Preis) frei an Ankern platziert.
 */
export function candidatesForSetup(setup, P, sc, out, stats) {
    const { fmt } = P;
    const TA = boundsToRect(fmt.typeArea);
    const g = moduleMm(fmt, sc.blockGap);
    const C = setup.C;
    const pl = placeSetupImage(setup, P);
    const stackEls = P.texts.filter(t => !t.keep && Number.isFinite(t.ro)).sort((a, b) => a.ro - b.ro);
    const freeEls = P.texts.filter(t => t.keep);
    const fixedEls = P.texts.filter(t => !t.keep && !Number.isFinite(t.ro));
    const ty = scoringConfig(P.config).typography;
    const Wc = C.right - C.left;
    const colWidths = setup.topo === 'overlay' ? [Wc, Wc * 0.75, Wc * 0.6, Wc * 0.5].map(w => snap(w, 0.5)) : [Wc];
    const price = freeEls[0] || null;
    // Preis-Anker vor der Headline (Z-Muster) gar nicht erst erzeugen (H11)
    const scoring = scoringConfig(P.config);
    const lead = scoring.rules.H11?.enabled === false ? null : leadRole(P.config.roles);
    const leadIdx = price && lead && price.role !== lead ? stackEls.findIndex(T => T.role === lead) : -1;

    // Preis in jeder gemessenen Größe (allow.pointSize, je Grad eine Variante); ohne Spielraum nur der Originalgrad
    const priceTvs = price ? [...new Map(price.tvs.map(tv => [tv.pt, tv])).values()] : [null];
    for (const ptv of priceTvs) {
        const pw = ptv ? ptv.maxW + 0.2 : 0;
        for (const W of colWidths) {
            for (const side of setup.topo === 'overlay' ? ['left', 'right'] : ['left']) {
                const cl = side === 'left' ? C.left : C.right - W;
                const cr = cl + W;
                // Varianten je Stack-Element, letzte Stack-Zeile ggf. schmaler (Preis daneben)
                const lastIdx = stackEls.length - 1;
                const choices = stackEls.map((T, i) => {
                    const k = sc.variantsPerText[T.role] ?? sc.variantsPerText.default;
                    const res = pickVariants(T.tvs, W, k, T.role, ty).map(tv => ({ tv, narrow: false }));
                    if (i === lastIdx && price && W - pw - g >= sc.measure.minWidth) {
                        for (const tv of pickVariants(T.tvs, W - pw - g, Math.max(1, k - 1), T.role, ty)) res.push({ tv, narrow: true });
                    }
                    return res;
                });
                if (choices.some(c => !c.length)) { stats.noVariant++; continue; }
                // kartesisches Produkt der Stack-Varianten
                let combos = [[]];
                for (const c of choices) combos = combos.flatMap(prev => c.map(x => [...prev, x]));

                for (const combo of combos) {
                    const narrow = combo.length && combo[combo.length - 1].narrow;
                    // Stack-Höhe (Zeilenboxen, Abstand g)
                    const rel = []; let h = 0;
                    combo.forEach(({ tv }, i) => {
                        if (i) h += g;
                        rel.push(h - tv.top);
                        h += tv.bottom - tv.top;
                    });
                    const priceModes = price ? sc.priceAnchors.filter(a => (a === 'besideDesc') === !!narrow) : [null];
                    for (const pm of priceModes) {
                        const inStack = pm === 'below' || pm === 'belowRight';
                        const H = inStack ? h + g + (ptv.bottom - ptv.top) : h;
                        // unten am Satzspiegel steht die letzte Grundlinie auf der Kante (Unterlänge im Rand), sonst die Zeilenbox
                        const li = combo.length - 1;
                        const desc = inStack ? ptv.bottom - ptv.lb : combo[li].tv.bottom - combo[li].tv.lb;
                        const bottomTop = C.bottom - H + (C.bottom >= TA.bottom - 0.01 ? desc : 0);
                        for (const anchor of sc.stackAnchors) {
                            let top;
                            if (anchor === 'top') top = C.top;
                            else if (anchor === 'bottom') top = bottomTop;
                            else if (anchor === 'center') top = snap(C.top + (C.bottom - C.top - H) / 2, 0.5);
                            else if (anchor === 'motifTop') {
                                if (!pl?.motifBox) continue;
                                const first = combo[0].tv, T0 = stackEls[0];
                                // Versalhöhe der ersten Zeile = Motiv-Oberkante
                                top = pl.motifBox.top - (first.fb - capOf(T0, first)) + first.top;
                                if (Math.abs(top - C.top) < 0.3) continue;
                            } else if (anchor === 'motifBottom') {
                                if (pl?.ground == null) continue;
                                // letzte Grundlinie des Stapels (bzw. des Preises darunter) = Standlinie/Motiv-Unterkante
                                top = pl.ground - (inStack ? h + g - ptv.top + ptv.lb : rel[li] + combo[li].tv.lb);
                                if (Math.abs(top - bottomTop) < 0.3) continue;
                            }
                            stats.generated++;
                            const texts = combo.map(({ tv }, i) => placeText(stackEls[i], tv, cl, rd(top + rel[i], 3), tv.W));
                            if (price) {
                                const last = texts[texts.length - 1];
                                let px, py;
                                const pBox = ptv.bottom - ptv.top;
                                if (pm === 'below') { px = cl; py = top + h + g - ptv.top; }
                                else if (pm === 'belowRight') { px = cr - pw; py = top + h + g - ptv.top; }
                                else if (pm === 'cornerBR') { px = TA.right - pw; py = TA.bottom - ptv.lb; }
                                else if (pm === 'cornerBL') { px = TA.left; py = TA.bottom - ptv.lb; }
                                else if (pm === 'groundR' || pm === 'groundL') {
                                    if (pl?.ground == null) continue;
                                    px = pm === 'groundR' ? cr - pw : cl;
                                    py = pl.ground - ptv.lb;
                                } else if (pm === 'motifSide') {
                                    // auf der Standlinie direkt neben dem Motiv (Seite mit mehr Platz)
                                    if (pl?.ground == null || !pl.motifBox) continue;
                                    const gI = moduleMm(fmt, sc.textImageGap);
                                    const leftRoom = pl.motifBox.left - TA.left, rightRoom = TA.right - pl.motifBox.right;
                                    px = leftRoom >= rightRoom ? pl.motifBox.left - gI - pw : pl.motifBox.right + gI;
                                    py = pl.ground - ptv.lb;
                                } else if (pm === 'underImage') {
                                    // unter dem sichtbaren Bild, bündig mit dessen Außenkante (Satzspiegelseite)
                                    if (setup.topo !== 'imageLeft' && setup.topo !== 'imageRight' || !setup.image) continue;
                                    const [, fl, fb, fr] = setup.image.frame;
                                    px = setup.topo === 'imageLeft' ? Math.max(fl, TA.left) : Math.min(fr, TA.right) - pw;
                                    py = fb + g - ptv.top;
                                } else if (pm === 'besideDesc') { px = cr - pw; py = last.lines.filter(l => String(l.text).trim()).slice(-1)[0].baseline - ptv.lb; }
                                if (pBox <= 0) continue;
                                const pt = placeText(price, ptv, rd(px, 3), rd(py, 3), rd(pw, 3));
                                if (leadIdx >= 0 && !zBefore(texts[leadIdx].box, pt.box, scoring.readingFlow.rowOverlap)) { stats.leadOrder++; continue; }
                                texts.push(pt);
                            }
                            for (const T of fixedEls) texts.push(T.fixed);
                            const cand = { setup, placed: pl, texts, params: { colW: rd(W, 2), side, anchor, price: pm, narrow: !!narrow } };
                            out.push(cand);
                        }
                    }
                }
            }
        }
    }
}

// ------------------------------------------------------------------ Szene / Bewertung

/** Szene für den Scorer (Vertrag mit layoutScore.js). */
export function buildScene(cand, P) {
    const elements = cand.texts.map(t => {
        const T = P.byId.get(t.id);
        const tv = t.tv;
        const style = { ...T.style };
        if (tv) {
            style.size = tv.pt;
            style.leading = tv.ld;
            for (const [k, m] of [['capHeight', 'cap'], ['ascGlyph', 'ascGlyph'], ['descGlyph', 'descGlyph']]) {
                if (T.metrics?.[m]) style[k] = T.metrics[m] * tv.pt / T.ref;
            }
        }
        return { id: t.id, role: t.role, frame: t.frame, overset: t.overset || 0, lines: t.lines, style, original: T.original, align: tv?.align ?? T.align };
    });
    const images = [];
    if (cand.setup.image && P.img) {
        const pl = cand.placed;
        images.push({
            id: P.img.id, role: 'image', frame: cand.setup.image.frame, imageBounds: cand.setup.image.imageBounds,
            effPpi: cand.setup.image.effPpi, motifRects: pl.motifRects, motifFullArea: pl.motifFullArea, features: pl.features,
            ...(P.img.rect ? { frameVisible: true } : {}),
            ...(typeof P.img.ink === 'number' ? { ink: P.img.ink } : {}),
        });
    }
    for (const fx of P.fixedImages || []) images.push(fx);
    for (const lg of cand.logos || []) images.push(logoSceneImage(P.logos.find(L => L.id === lg.id), lg, P));
    return { format: P.fmt, config: P.config, elements, images };
}

/** Bewertung (Scorer aus layoutScore.js). */
export function evaluate(cand, P) {
    const r = scoreLayout(buildScene(cand, P), { skipScoreIfInvalid: true });
    cand.valid = r.valid;
    cand.score = r.score;
    cand.violations = r.violations;
    cand.breakdown = r.breakdown;
    return cand;
}

/** Drittel (0, 1, 2) eines Werts innerhalb [a, b]. */
const third = (v, a, b) => (v < a + (b - a) / 3 ? 0 : v > a + 2 * (b - a) / 3 ? 2 : 1);

/**
 * Anordnungs-Merkmale eines Kandidaten für die Vielfalt: Richtung Textblock →
 * Motiv in Grad (relativ zur Seite, unabhängig von der Topologie), Topologie,
 * Motiv-Drittel und Größenklasse, randabfallend, Textspalten, Stapelreihenfolge,
 * Preis relativ zur Beschreibung und Preis-Drittel, Polygon-Textfläche.
 * @param {object} c Kandidat
 * @param {{top,left,bottom,right}} page Seitenrechteck
 */
export function layoutFeatures(c, page) {
    if (c._feat) return c._feat;
    const W = page.right - page.left, H = page.bottom - page.top;
    const mb = c.placed?.motifBox || null;
    const texts = (c.texts || []).filter(t => t.box && !t.fixed);
    const u = unionRect(texts.map(t => t.box));
    let arrangement = null;
    if (mb && u) {
        const dx = ((mb.left + mb.right) - (u.left + u.right)) / 2 / W, dy = ((mb.top + mb.bottom) - (u.top + u.bottom)) / 2 / H;
        arrangement = Math.round(Math.atan2(dy, dx) * 180 / Math.PI);
    }
    const f = {
        arrangement,
        topology: c.setup?.topo ?? 'none',
        bleed: (c.setup?.bleed?.length ?? 0) > 0,
        polygon: !!c.params?.polygon,
        imageCell: mb ? [third((mb.left + mb.right) / 2, page.left, page.right), third((mb.top + mb.bottom) / 2, page.top, page.bottom)] : null,
        // Motivfläche / Seitenfläche: klein < 10 %, mittel < 22 %, groß
        imageSize: mb ? ((s => (s < 0.1 ? 0 : s < 0.22 ? 1 : 2))(area(mb) / (W * H))) : null,
    };
    // Textspalten: Gruppen von Textblöcken mit überlappender Breite
    const cols = [];
    for (const t of [...texts].sort((a, b) => a.box.left - b.box.left)) {
        const col = cols.find(k => t.box.left < k.right - 0.5 && t.box.right > k.left + 0.5);
        if (col) { col.left = Math.min(col.left, t.box.left); col.right = Math.max(col.right, t.box.right); } else cols.push({ left: t.box.left, right: t.box.right });
    }
    f.textColumns = Math.min(cols.length, 2);
    f.order = [...texts].sort((a, b) => (zBefore(a.box, b.box) ? -1 : 1)).map(t => t.role).join('>');
    const pr = texts.find(t => t.role === 'price') || null;
    const de = texts.find(t => t.role === 'description') || null;
    if (pr && de) {
        const xo = Math.min(pr.box.right, de.box.right) - Math.max(pr.box.left, de.box.left) > 0;
        f.priceRel = pr.box.top >= de.box.bottom - 0.5 && xo ? 'below' : pr.box.bottom <= de.box.top + 0.5 && xo ? 'above' : pr.box.left >= de.box.right - 0.5 ? 'right' : pr.box.right <= de.box.left + 0.5 ? 'left' : 'other';
    } else f.priceRel = null;
    f.priceCol = pr ? third((pr.box.left + pr.box.right) / 2, page.left, page.right) : null;
    const lg = c.logos?.[0]?.ink;
    f.logoCell = lg ? `${third((lg.left + lg.right) / 2, page.left, page.right)}${third((lg.top + lg.bottom) / 2, page.top, page.bottom)}` : null;
    c._feat = f;
    return f;
}

/**
 * Merkmals-Distanz zweier Kandidaten 0..1 (gewichteter Anteil verschiedener
 * Merkmale; Richtung anteilig bis 90°, Motiv-Drittel halb, wenn nur Spalte oder Zeile abweicht).
 * @param {{page?:object, weights?:object}} [o]
 */
export function layoutDistance(a, b, { page = null, weights = SOLVER_DEFAULTS.diversity.weights } = {}) {
    const pg = page || pageOf([a, b]);
    const A = layoutFeatures(a, pg), B = layoutFeatures(b, pg);
    let acc = 0, ws = 0;
    for (const [k, w] of Object.entries(weights)) {
        if (!(w > 0)) continue;
        // Merkmal nur mit Logo: ohne Logo in beiden zählt es nicht
        if (k === 'logoCell' && A[k] == null && B[k] == null) continue;
        let d;
        if (k === 'arrangement' && A[k] != null && B[k] != null) d = Math.min(1, Math.abs(((A[k] - B[k] + 540) % 360) - 180) / 90);
        else if (k === 'imageCell' && A.imageCell && B.imageCell) d = ((A.imageCell[0] !== B.imageCell[0]) + (A.imageCell[1] !== B.imageCell[1])) / 2;
        else d = A[k] === B[k] ? 0 : 1;
        acc += w * d; ws += w;
    }
    return ws ? acc / ws : 0;
}

/** Seitenrechteck aus den Elementen der Kandidaten (Fallback ohne Format). */
function pageOf(cands) {
    return unionRect(cands.flatMap(c => [...(c.texts || []).map(t => t.box), c.placed?.motifBox].filter(Boolean))) || { top: 0, left: 0, bottom: 1, right: 1 };
}

/**
 * Top-N divers: bester Kandidat, dann gierig der mit der größten kleinsten
 * Merkmals-Distanz zu den gewählten unter allen mit Score ≥ minScore × bester
 * (Gleichstand: höherer Score). Erreicht dort keiner minDistance, gewinnt der
 * beste Kandidat ≥ fallbackScore × bester, der sie erreicht; sonst der
 * verschiedenste aus der Spitze, zuletzt nach Score.
 * @param {object[]} cands gültige, bewertete Kandidaten
 * @param {number} n
 * @param {{minScore?:number, fallbackScore?:number, minDistance?:number, weights?:object, page?:object}} [o] page = Seitenrechteck
 */
export function selectDiverse(cands, n, o = {}) {
    const D = SOLVER_DEFAULTS.diversity;
    const { minScore = D.minScore, fallbackScore = D.fallbackScore, minDistance = D.minDistance, weights = D.weights, page = null } = isObj(o) ? o : {};
    const sorted = [...cands].sort((a, b) => b.score - a.score);
    if (!sorted.length) return [];
    const pg = page || pageOf(sorted);
    const best = sorted[0].score;
    const top = sorted.filter(c => c.score >= best * minScore - 1e-9);
    const wide = sorted.filter(c => c.score >= best * Math.min(minScore, fallbackScore) - 1e-9);
    const sel = [sorted[0]];
    const dist = c => Math.min(...sel.map(s => layoutDistance(c, s, { page: pg, weights })));
    const farthest = list => {
        let bestC = null, bestD = 1e-9;
        for (const c of list) {
            if (sel.includes(c)) continue;
            const d = dist(c);
            if (d > bestD + 1e-9) { bestD = d; bestC = c; }
        }
        return bestC && { c: bestC, d: bestD };
    };
    while (sel.length < Math.min(n, sorted.length)) {
        const f = farthest(top);
        let c = f && f.d >= minDistance - 1e-9 ? f.c : null;
        if (!c) c = wide.find(x => !sel.includes(x) && dist(x) >= minDistance - 1e-9) || null;
        if (!c) c = f?.c || farthest(sorted)?.c || sorted.find(x => !sel.includes(x));
        sel.push(c);
    }
    return sel;
}

// ------------------------------------------------------------------ Polygone

/**
 * Textfläche entlang des Motivumrisses: Rechteck R, an der Motivseite je
 * Streifen (slice mm) bis Motiv − gap beschnitten; endet, wenn die Breite
 * minWidth unterschreitet. Liefert Punkte [x, y] im Uhrzeigersinn oder null.
 */
export function motifPolygon(R, motifRects, { gap = 1.5, minWidth = 12, slice = 0.5, side = null } = {}) {
    const mb = unionRect(motifRects);
    if (!mb) return null;
    const cutRight = side ? side === 'right' : (mb.left + mb.right) / 2 > (R.left + R.right) / 2;
    const rows = [];
    for (let y = R.top; y < R.bottom - 1e-6; y += slice) {
        const y1 = Math.min(R.bottom, y + slice);
        let lim = cutRight ? R.right : R.left;
        for (const m of motifRects) {
            if (m.top >= y1 + gap || m.bottom <= y - gap) continue;
            if (cutRight && m.right > R.left) lim = Math.min(lim, m.left - gap);
            if (!cutRight && m.left < R.right) lim = Math.max(lim, m.right + gap);
        }
        lim = cutRight ? Math.floor(lim * 2) / 2 : Math.ceil(lim * 2) / 2;
        const w = cutRight ? lim - R.left : R.right - lim;
        if (w < minWidth) break;
        rows.push([y, y1, lim]);
    }
    if (!rows.length) return null;
    // gleiche Grenzen zusammenfassen
    const runs = [];
    for (const r of rows) {
        const last = runs[runs.length - 1];
        if (last && Math.abs(last[2] - r[2]) < 1e-6) last[1] = r[1]; else runs.push([...r]);
    }
    if (runs.length === 1 && Math.abs(runs[0][2] - (cutRight ? R.right : R.left)) < 1e-6) return null;
    const top = runs[0][0], bottom = runs[runs.length - 1][1];
    const pts = [];
    if (cutRight) {
        pts.push([R.left, top]);
        for (const [y0, y1, x] of runs) { pts.push([x, y0]); pts.push([x, y1]); }
        pts.push([R.left, bottom]);
    } else {
        for (const [y0, y1, x] of runs) { pts.push([x, y0]); pts.push([x, y1]); }
        pts.push([R.right, bottom]);
        pts.push([R.right, top]);
    }
    return dedupePts(pts).map(p => p.map(v => rd(v, 2)));
}

function dedupePts(pts) {
    const out = [];
    for (const p of pts) {
        const l = out[out.length - 1];
        if (!l || Math.abs(l[0] - p[0]) > 1e-6 || Math.abs(l[1] - p[1]) > 1e-6) out.push(p);
    }
    // kollineare Mittelpunkte entfernen
    return out.filter((p, i) => {
        const a = out[(i - 1 + out.length) % out.length], b = out[(i + 1) % out.length];
        return Math.abs((p[0] - a[0]) * (b[1] - a[1]) - (p[1] - a[1]) * (b[0] - a[0])) > 1e-6;
    });
}

/**
 * Polygon-Aufträge aus Fast-Kandidaten, bei denen genau ein umbrechbarer Text
 * (nicht keepTogether) ins Motiv ragt: Fläche von seiner Oberkante bis zum
 * nächsten Block darunter (− Abstand) bzw. Satzspiegelunterkante.
 */
export function polygonJob(cand, elId, P, sc) {
    const TA = boundsToRect(P.fmt.typeArea);
    const g = moduleMm(P.fmt, sc.blockGap);
    const t = cand.texts.find(x => x.id === elId);
    const below = cand.texts.filter(x => x.id !== elId && x.box.top >= t.box.top && x.box.left < t.x + t.W && x.box.right > t.x);
    // am Satzspiegel unten darf die Unterlänge der letzten Zeile in den Rand
    const bottom = Math.min(TA.bottom + (t.tv.bottom - t.tv.lb), ...below.map(x => x.box.top - g));
    const R = { top: t.y, left: t.x, right: t.x + t.W, bottom };
    // Schmalere Polygonzeilen brauchen mehr Höhe als das Rechteck
    if (R.bottom - R.top < (t.tv.bottom - t.tv.top) * 1.5) return null;
    const pts = motifPolygon(R, cand.placed.motifRects, sc.polygon);
    if (!pts) return null;
    return { elId, pt: t.tv.pt, ld: t.tv.ldAuto ? null : t.tv.ld, hyph: t.tv.hyph, points: pts };
}

/** Polygon-Messung in einen Kandidaten übernehmen (Zeilen absolut). */
export function applyPolygonResult(cand, elId, job, res) {
    const i = cand.texts.findIndex(x => x.id === elId);
    const t = cand.texts[i];
    const lines = res.lines.map(l => ({ text: l[0], baseline: l[1], top: l[1] - l[2], bottom: l[1] + l[3], x: l[4], width: l[5], paragraphEnd: !!l[6], hyphenated: !!l[7] }));
    const xs = job.points.map(p => p[0]), ys = job.points.map(p => p[1]);
    const nt = {
        ...t, lines, box: blockBox(lines), overset: res.overset,
        frame: [Math.min(...ys), Math.min(...xs), Math.max(...ys), Math.max(...xs)].map(v => rd(v, 3)),
        shape: job.points,
    };
    const texts = [...cand.texts];
    texts[i] = nt;
    return { ...cand, texts, params: { ...cand.params, polygon: elId } };
}

// ------------------------------------------------------------------ Logo

/** Zusammenhängende Maskenzellen je Rasterzeile zu einem Lauf vereinigen (gleiche Fläche, weniger Rechtecke). */
export function mergeMaskRows(mask) {
    if (!mask?.cells?.length) return mask;
    const runs = [];
    for (const c of [...mask.cells].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
        const l = runs[runs.length - 1];
        if (l && l.cell[0] === c[0] && l.cell[1] + l.n === c[1]) { l.cell[4] = c[4]; l.n++; } else runs.push({ cell: [...c], n: 1 });
    }
    return { ...mask, cells: runs.map(r => r.cell) };
}

/**
 * Logo aus dem Modell: Tintenbox (Motiv-BBox der Maske, sonst sichtbarer Bildbereich)
 * in Seiten-mm und erlaubte Skalierungen (≤ effektive ppi / minPpi).
 * @param {object} it Modell-Item mit image
 * @param {{mask?, feat?, ink?}|undefined} data Bilddaten der Logo-Datei
 */
export function logoInfo(it, data, config, sc) {
    const allow = config.roles?.[it.role]?.allow || {};
    const fr = boundsToRect(it.bounds), ib = boundsToRect(it.image.bounds);
    const flip = String(it.image.flip || '').toUpperCase();
    const mask = mergeMaskRows(data?.mask) || null;
    const norm = mask || data?.feat ? imageNorm(mask, data.feat, { flipH: /HORIZONTAL|BOTH/.test(flip), flipV: /VERTICAL|BOTH/.test(flip) }) : null;
    const vis = intersectRect(fr, ib) || ib;
    const iw = ib.right - ib.left, ih = ib.bottom - ib.top;
    const [mt, ml, mb, mr] = norm ? norm.motif : [0, 0, 1, 1];
    // Tintenbox wie im Scorer (Vereinigung der platzierten Maskenzellen), sonst weicht H15 um Bruchteile einer Zelle ab
    const placed = mask ? placeImageData(mask, null, { imageBounds: it.image.bounds, frameBounds: it.bounds, flip: it.image.flip }) : null;
    const cellBox = placed?.motifRects?.length ? unionRect(placed.motifRects.map(r => intersectRect(r, vis)).filter(Boolean)) : null;
    const ink = cellBox || intersectRect({ top: ib.top + mt * ih, left: ib.left + ml * iw, bottom: ib.top + mb * ih, right: ib.left + mr * iw }, vis) || vis;
    const minPpi = it.image.minPpi ?? allow.minPpi ?? config.minPpi ?? 200;
    const ppi = Array.isArray(it.image.effPpi) ? Math.min(...it.image.effPpi) : null;
    const maxScale = ppi ? ppi / minPpi : Infinity;
    let scales = allow.scale ? sc.logo.scales.filter(s => s <= maxScale + 1e-6) : [1];
    // schon im Original unter minPpi: so weit verkleinern, dass es reicht
    if (!scales.length) scales = [Math.floor(maxScale * 100) / 100];
    return {
        id: it.id, role: it.role, move: allow.move !== false, frame: fr, ib, ink, scales,
        effPpi: Array.isArray(it.image.effPpi) ? it.image.effPpi : null,
        mask, feat: data?.feat || null, inkLevel: data?.ink ?? null, flip: it.image.flip || '',
        // Anteil der Tintenbox, den das Motiv bedeckt (Gewicht für die Balance)
        fill: norm ? clamp01(norm.cellsArea / Math.max(1e-9, (mr - ml) * (mb - mt))) : 1,
        cache: new Map(),
    };
}

/** Logo mit Skalierung s, Tintenbox oben links bei (x, y). */
function placeLogo(L, s, x, y, slot) {
    const tf = r => [y + (r.top - L.ink.top) * s, x + (r.left - L.ink.left) * s, y + (r.bottom - L.ink.top) * s, x + (r.right - L.ink.left) * s].map(v => rd(v, 3));
    return {
        id: L.id, role: L.role, s, slot,
        ink: { top: y, left: x, bottom: y + (L.ink.bottom - L.ink.top) * s, right: x + (L.ink.right - L.ink.left) * s },
        frame: tf(L.frame), imageBounds: tf(L.ib),
        effPpi: L.effPpi ? L.effPpi.map(v => rd(v / s, 0)) : null,
    };
}

/** Szenen-Bild eines platzierten Logos; Maske und Merkmale je Platzierung gecacht. */
function logoSceneImage(L, lg, P) {
    const key = `${lg.frame.join(',')}|${lg.imageBounds.join(',')}`;
    let d = L.cache.get(key);
    if (!d) {
        d = L.mask || L.feat ? placeImageData(L.mask, L.feat, { imageBounds: lg.imageBounds, frameBounds: lg.frame, pageBounds: P.fmt.page.bounds, flip: L.flip }) : {};
        L.cache.set(key, d);
    }
    return { id: L.id, role: L.role, frame: lg.frame, imageBounds: lg.imageBounds, effPpi: lg.effPpi, ...d, ...(typeof L.inkLevel === 'number' ? { ink: L.inkLevel } : {}) };
}

/**
 * Logo-Positionen auf Gestaltungslinien: senkrecht Satzspiegel-, Textspalten- und
 * Motivkanten, waagerecht Satzspiegel, Versalhöhe und letzte Grundlinie je Text,
 * Motiv oben/unten, Standlinie. Tintenbox im Satzspiegel, Abstand ≥ logo.gap
 * zu Textzeilen, Motiv und schon gesetzten Logos.
 */
export function logoPlacements(cand, L, P, sc) {
    const TA = boundsToRect(P.fmt.typeArea);
    const corner = cornerRule(P);
    const g = moduleMm(P.fmt, sc.logo.gap), tol = 0.05;
    const texts = cand.texts.filter(t => t.box);
    const lines = texts.flatMap(t => visLines(t).map(lineRect));
    const pl = cand.placed;
    const mRects = pl?.motifRects || [], mb = pl?.motifBox || null;
    const others = (cand.logos || []).map(o => o.ink);
    const clear = R => {
        if (R.left < TA.left - tol || R.top < TA.top - tol || R.right > TA.right + tol || R.bottom > TA.bottom + tol) return false;
        const near = r => rectDistance(R, r) < g - 1e-6;
        if (lines.some(near) || others.some(near)) return false;
        return !(mb && near(mb) && mRects.some(near));
    };
    const stack = texts.filter(t => !t.fixed);
    const u = unionRect(stack.map(t => t.box));
    const capTops = [], baselines = [];
    for (const t of stack) {
        const vis = visLines(t);
        if (!vis.length || !t.tv) continue;
        capTops.push([`cap:${t.role}`, vis[0].baseline - capOf(P.byId.get(t.id), t.tv)]);
        baselines.push([`base:${t.role}`, vis[vis.length - 1].baseline]);
    }
    const out = [], seen = new Set();
    for (const s of L.scales) {
        const w = (L.ink.right - L.ink.left) * s, h = (L.ink.bottom - L.ink.top) * s;
        let xs = [['orig', L.ink.left]], ys = [['orig', L.ink.top]];
        if (L.move && corner) {
            // H15: nur die vier Satzspiegelecken
            xs = [['taL', TA.left], ['taR', TA.right - w]];
            ys = [['taT', TA.top], ['taB', TA.bottom - h]];
        } else if (L.move) {
            xs = [['taL', TA.left], ['taR', TA.right - w]];
            if (u) xs.push(['colL', u.left], ['colR', u.right - w]);
            if (mb) xs.push(['motifL', mb.left], ['motifR', mb.right - w]);
            ys = [['taT', TA.top], ['taB', TA.bottom - h], ...capTops, ...baselines.map(([n, v]) => [n, v - h])];
            if (mb) ys.push(['motifT', mb.top], ['motifB', mb.bottom - h]);
            if (pl?.ground != null) ys.push(['ground', pl.ground - h]);
        }
        for (const [xn, x] of xs) for (const [yn, y] of ys) {
            const k = `${s}|${rd(x, 1)}|${rd(y, 1)}`;
            if (seen.has(k)) continue;
            seen.add(k);
            if (clear({ left: x, top: y, right: x + w, bottom: y + h })) out.push(placeLogo(L, s, x, y, `${xn}/${yn}`));
        }
    }
    return out;
}

/** H15 (Logo in einer Ecke), falls eingeschaltet: { prefer } */
function cornerRule(P) {
    const r = scoringConfig(P.config).rules.H15;
    return r && r.enabled !== false ? { prefer: r.prefer || [] } : null;
}

const SLOT_SIDE = { taL: 'left', taR: 'right', taT: 'top', taB: 'bottom' };
/** Liegt die Logo-Position auf einer bevorzugten Seite (H15.prefer)? */
const preferredSlot = (slot, prefer) => slot.split('/').some(n => prefer.includes(SLOT_SIDE[n]));

/**
 * Vorauswahl: Positionen nach Balance-Abweichung mit Logo (wie S5) sortiert,
 * dann reihum je Position (slot) die nächstbeste Skalierung, höchstens max.
 */
export function orderLogoPlacements(cand, L, opts, P, max = Infinity) {
    if (opts.length <= 1) return opts;
    const scc = scoringConfig(P.config);
    let w = 0, sx = 0, sy = 0;
    for (const e of sceneWeights(buildScene(cand, P))) { w += e.w; sx += e.c[0] * e.w; sy += e.c[1] * e.w; }
    const pb = boundsToRect(P.fmt.page.bounds), PW = pb.right - pb.left, PH = pb.bottom - pb.top;
    const tx = pb.left + scc.balance.center[0] * PW, ty = pb.top + scc.balance.center[1] * PH;
    const [mx, my] = scc.balance.maxDistance;
    const ink = L.inkLevel ?? scc.hierarchy.imageInk;
    const ranked = opts.map(o => {
        const a = L.fill * area(o.ink) * ink;
        const cx = (sx + a * (o.ink.left + o.ink.right) / 2) / (w + a), cy = (sy + a * (o.ink.top + o.ink.bottom) / 2) / (w + a);
        return { o, d: Math.hypot((cx - tx) / PW / mx, (cy - ty) / PH / my) };
    }).sort((a, b) => a.d - b.d);
    const bySlot = new Map();
    for (const { o } of ranked) { if (!bySlot.has(o.slot)) bySlot.set(o.slot, []); bySlot.get(o.slot).push(o); }
    const lists = [...bySlot.values()], out = [];
    for (let r = 0; out.length < max && lists.some(l => l.length > r); r++) {
        for (const l of lists) if (l.length > r && out.length < max) out.push(l[r]);
    }
    return out;
}

/** Kandidat mit zusätzlichem Logo (neues Objekt, Bewertung und Merkmale neu). */
function withLogo(cand, lg) {
    const { _feat, ...rest } = cand;
    return { ...rest, logos: [...(cand.logos || []), lg], params: { ...cand.params, logo: [cand.params?.logo, lg.slot].filter(Boolean).join('+') } };
}

/** Hat jedes Logo mindestens eine Position? */
export function logoRoom(cand, P, sc) {
    return (P.logos || []).every(L => logoPlacements(cand, L, P, sc).length > 0);
}

/**
 * Logos in bewertete Kandidaten setzen: die refine besten und je Topologie die
 * perTopology besten; je Logo nacheinander die vorsortierten Positionen voll
 * bewerten, die beste gültige bleibt. Kandidaten ohne gültige Position entfallen.
 */
export function refineLogos(cands, P, sc, stats = {}) {
    if (!P.logos?.length) return cands;
    const S = sc.logo;
    const sorted = [...cands].sort((a, b) => b.score - a.score);
    // je Preisgröße die volle Anzahl, sonst verdrängen die Varianten einander
    const k = new Set(cands.map(c => c.texts.find(t => t.keep || P.byId.get(t.id)?.keep)?.tv?.pt).filter(v => v != null)).size || 1;
    const pick = new Set(sorted.slice(0, S.refine * k));
    const perTopo = new Map();
    for (const c of sorted) {
        const n = perTopo.get(c.setup.topo) || 0;
        if (n < S.perTopology * k) { pick.add(c); perTopo.set(c.setup.topo, n + 1); }
    }
    stats.logoScored ??= 0;
    stats.logoNoFit ??= 0;
    const corner = cornerRule(P);
    const out = [];
    for (const c of sorted.filter(x => pick.has(x))) {
        let cur = c;
        for (const L of P.logos) {
            let best = null;
            const opts = logoPlacements(cur, L, P, sc);
            // H15.prefer: erst die bevorzugten Ecken, die übrigen nur, wenn dort keine gültige Position frei ist
            const groups = corner?.prefer.length ? [opts.filter(o => preferredSlot(o.slot, corner.prefer)), opts.filter(o => !preferredSlot(o.slot, corner.prefer))] : [opts];
            for (const g of groups) {
                for (const o of orderLogoPlacements(cur, L, g, P, S.maxPlacements)) {
                    const lc = evaluate(withLogo(cur, o), P);
                    stats.logoScored++;
                    if (lc.valid && (!best || lc.score > best.score)) best = lc;
                }
                if (best) break;
            }
            cur = best;
            if (!cur) break;
        }
        if (cur) out.push(cur); else stats.logoNoFit++;
    }
    return out;
}

// ------------------------------------------------------------------ Problem

/** Stil eines Modell-Elements im Scorer-Format. */
export function sceneStyle(style, colors) {
    if (!style) return {};
    const c = colors?.[style.color];
    let col = null;
    if (Array.isArray(c) && c.length > 1 && typeof c[1] === 'number') {
        const ti = c.indexOf('tint');
        col = { space: c[0], values: c.slice(1, ti > 0 ? ti : undefined).filter(v => typeof v === 'number'), tint: ti > 0 ? c[ti + 1] : undefined };
    }
    const { ink, accent } = colorInk(col);
    return { size: style.size, leading: style.leading, font: style.font, fontStyle: style.fontStyle, color: style.color ?? null, ink, accent };
}

/**
 * Problem aus Modell, Messung und Bilddaten.
 * @param {object} model buildModel()-Ergebnis
 * @param {object} meas Messung { frames:[…] }
 * @param {object|null} imageData { mask, feat, ink } des Hauptbildes
 * @param {object} config aufgelöste Projekt-Konfiguration
 * @param {object} sc solverConfig()
 * @param {Map<number, {mask, feat, ink}>} [logoData] Bilddaten je Logo-Item-id
 */
export function buildProblem(model, meas, imageData, config, sc, logoData = new Map()) {
    const fmt = model.format;
    const texts = [];
    const byId = new Map();
    for (const m of meas.frames || []) {
        if (m.error) continue;
        const it = model.items.find(i => i.id === m.id);
        if (!it) continue;
        const role = config.roles[m.role] ? m.role : it.role;
        const def = config.roles[role] || {};
        const allow = def.allow || {};
        const tvs = textVariants(m, allow, { origLeading: m.refLd, leadingFactors: role === 'headline' ? sc.headlineLeading : [1] });
        const T = {
            id: m.id, role, ro: def.readingOrder, keep: !!allow.keepTogether, allow, ref: m.ref, refLd: m.refLd,
            style: sceneStyle(it.style, model.colors), metrics: it.style?.metrics, tvs,
        };
        T.original = { ...T.style };
        texts.push(T);
        byId.set(T.id, T);
    }
    // Texte ohne Lesereihenfolge bleiben an ihrer Stelle
    for (const T of texts) {
        if (T.keep || Number.isFinite(T.ro)) continue;
        const it = model.items.find(i => i.id === T.id);
        const lines = (it.lines?.rows || []).map(r => ({ text: 'x', baseline: r[0], top: r[0] - 3, bottom: r[0] + 1, x: r[1], width: r[2], hyphenated: !!r[3] }));
        T.fixed = { id: T.id, role: T.role, frame: it.bounds, lines, box: blockBox(lines) || boundsToRect(it.bounds), fixed: true };
    }
    let img = null;
    const graphics = model.items.filter(i => i.image && (i.role === 'image' || i.role === 'unknown'));
    const main = graphics.sort((a, b) => area(boundsToRect(b.bounds)) - area(boundsToRect(a.bounds)))[0];
    if (main && imageData) {
        const ib = main.image.bounds;
        const flip = String(main.image.flip || '').toUpperCase();
        const flipH = /HORIZONTAL/.test(flip) || /BOTH/.test(flip), flipV = /VERTICAL/.test(flip) || /BOTH/.test(flip);
        img = {
            id: main.id, graphicId: main.image.id, path: main.image.path,
            aspect: (ib[3] - ib[1]) / (ib[2] - ib[0]),
            px: main.image.px, minPpi: main.image.minPpi ?? config.minPpi,
            mask: imageData.mask, feat: imageData.feat, ink: imageData.ink, flip: main.image.flip || '', rect: !!imageData.mask?.rect, crop: imageData.crop || null,
            norm: imageNorm(imageData.mask, imageData.feat, { flipH, flipV }),
        };
    }
    const logos = model.items.filter(i => i.image && sc.logo.roles.includes(i.role)).map(it => logoInfo(it, logoData.get(it.id), config, sc));
    return { fmt, config, texts, byId, img, logos, imageItemIds: graphics.map(g => g.id) };
}

/**
 * Kompletter Offline-Lauf: Setups → Kandidaten → Vorfilter → Bewertung.
 * @returns {{ valid:object[], near:object[], stats:object, setups:object[] }}
 */
export function solve(P, sc) {
    const t0 = Date.now();
    const stats = { setups: 0, motifHidden: 0, generated: 0, leadOrder: 0, prefiltered: 0, scored: 0, valid: 0, noVariant: 0 };
    if (P.logos?.length) Object.assign(stats, { logoNoRoom: 0, logoScored: 0, logoNoFit: 0 });
    const setups = imageSetups(P, sc);
    stats.setups = setups.length;
    stats.motifHidden = setups.motifHidden || 0;
    const scoring = scoringConfig(P.config);
    const pfo = prefilterOptions(scoring, P.config.roles);
    const pass = [], near = [];
    for (const s of setups) {
        const raw = [];
        candidatesForSetup(s, P, sc, raw, stats);
        for (const c of raw) {
            const bad = prefilter(c, P, pfo);
            const ids = Object.keys(bad);
            if (!ids.length) {
                if (logoRoom(c, P, sc)) pass.push(c); else stats.logoNoRoom++;
                continue;
            }
            // Fast-Kandidat: nur ein umbrechbarer Text kollidiert mit dem Motiv
            if (sc.polygon.enabled && ids.length === 1 && bad[ids[0]].every(x => x === 'motif')) {
                const T = P.byId.get(Number(ids[0]));
                if (T && !T.keep && T.allow.reflow) near.push({ cand: c, elId: T.id });
            }
        }
    }
    stats.prefiltered = pass.length;
    // Budget: geschichtet nach Setup ziehen
    let pool = pass;
    if (pass.length > sc.budget) {
        const rand = rng(sc.seed);
        const bySetup = new Map();
        for (const c of pass) { if (!bySetup.has(c.setup.key)) bySetup.set(c.setup.key, []); bySetup.get(c.setup.key).push(c); }
        const per = Math.max(1, Math.floor(sc.budget / bySetup.size));
        pool = [];
        for (const list of bySetup.values()) {
            if (list.length <= per) { pool.push(...list); continue; }
            const idx = list.map((c, i) => [rand(), i]).sort((a, b) => a[0] - b[0]).slice(0, per).map(x => x[1]);
            pool.push(...idx.map(i => list[i]));
        }
    }
    for (const c of pool) evaluate(c, P);
    stats.scored = pool.length;
    const valid = refineLogos(pool.filter(c => c.valid && typeof c.score === 'number'), P, sc, stats);
    stats.valid = valid.length;
    stats.ms = Date.now() - t0;
    return { valid, near, stats, setups };
}

/** Fast-Kandidaten für die Polygon-Messung: geschätzt bewertet, beste je Setup/Element, höchstens maxShapes. */
export function polygonJobs(near, P, sc) {
    const jobs = [];
    const seen = new Set();
    const est = near.map(n => {
        const r = scoreLayout(buildScene(n.cand, P));
        // Schätzung: Score ohne den erwarteten Motiv-Verstoß
        return { ...n, est: r.score ?? 0, otherViolations: r.violations.filter(v => v.rule !== 'H8').length };
    }).filter(n => !n.otherViolations).sort((a, b) => b.est - a.est);
    for (const n of est) {
        if (jobs.length >= sc.polygon.maxShapes) break;
        const key = `${n.cand.setup.key}|${n.elId}`;
        if (seen.has(key)) continue;
        const job = polygonJob(n.cand, n.elId, P, sc);
        if (!job) continue;
        seen.add(key);
        jobs.push({ ...job, id: `p${jobs.length}`, cand: n.cand, est: n.est });
    }
    return jobs;
}

// ------------------------------------------------------------------ Serialisierung

/**
 * Serialisierbarer Kandidat (Eingabe für artwork_apply):
 * { id, topology, score, breakdown, params,
 *   texts: [{ id, role, frame:[t,l,b,r], shape?:[[x,y]…], pointSize, leading, leadingAuto, hyphenation, noBreak?,
 *             predicted:{ lines:[text…], firstBaseline, lastBaseline } }],
 *   images: [{ id, role, frame:[t,l,b,r], imageBounds:[t,l,b,r], effPpi, zOrder?:'front', scale? }] }
 */
export function toSpec(cand, P, id) {
    const texts = cand.texts.filter(t => !t.fixed).map(t => {
        const T = P.byId.get(t.id);
        const vis = t.lines.filter(l => String(l.text).trim() !== '');
        const o = {
            id: t.id, role: t.role, frame: t.frame,
            pointSize: t.tv.pt, leading: t.tv.ld, leadingAuto: !!t.tv.ldAuto, hyphenation: t.tv.hyph,
            predicted: { lines: t.lines.map(l => l.text), firstBaseline: rd(vis[0]?.baseline, 2), lastBaseline: rd(vis[vis.length - 1]?.baseline, 2) },
        };
        if (t.shape) o.shape = t.shape;
        if (T?.keep) o.noBreak = true;
        return o;
    });
    const images = cand.setup.image && P.img ? [{ id: P.img.id, role: 'image', ...cand.setup.image }] : [];
    // zOrder front: vor die Texte (Hauptbild kommt nach hinten)
    for (const lg of cand.logos || []) images.push({ id: lg.id, role: lg.role, zOrder: 'front', frame: lg.frame, imageBounds: lg.imageBounds, effPpi: lg.effPpi, scale: lg.s });
    const bd = cand.breakdown ? Object.fromEntries(Object.entries(cand.breakdown).map(([k, b]) => [k, b.v])) : null;
    return {
        id, topology: cand.setup.topo, score: rd(cand.score, 3), breakdown: bd,
        params: {
            split: cand.setup.split, bleed: cand.setup.bleed, imageKind: cand.setup.kind, imageScale: cand.setup.scale, imageAnchor: cand.setup.anchor,
            ...cand.params,
        },
        texts, images,
    };
}

/** Prüft ein Kandidaten-Spec (artwork_apply). */
export function validateSpec(c, i = 0) {
    const L = `candidates[${i}]`;
    const box = (b, l) => { if (!Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite) || b[2] <= b[0] || b[3] <= b[1]) throw new Error(`${l} must be [top, left, bottom, right] in mm`); };
    if (!isObj(c)) throw new Error(`${L} must be an object`);
    for (const [k, t] of (c.texts || []).entries()) {
        if (!Number.isInteger(t.id)) throw new Error(`${L}.texts[${k}].id must be an item id`);
        box(t.frame, `${L}.texts[${k}].frame`);
        if (t.shape && (!Array.isArray(t.shape) || t.shape.length < 3 || !t.shape.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)))) throw new Error(`${L}.texts[${k}].shape must be [[x, y], …] (mm)`);
        for (const k2 of ['pointSize', 'leading']) if (t[k2] != null && !(t[k2] > 0)) throw new Error(`${L}.texts[${k}].${k2} must be > 0 (pt)`);
    }
    for (const [k, im] of (c.images || []).entries()) {
        if (!Number.isInteger(im.id)) throw new Error(`${L}.images[${k}].id must be an item id (graphic frame)`);
        box(im.frame, `${L}.images[${k}].frame`);
        box(im.imageBounds, `${L}.images[${k}].imageBounds`);
    }
    return c;
}

/**
 * Vergleich Vorhersage ↔ InDesign nach dem Anwenden.
 * @param {object} spec Kandidat
 * @param {object} actual { texts:[{id, overset, lines:[[text, baseline]]}], images:[{id, effPpi}] }
 */
export function compareApplied(spec, actual, { tol = 0.15 } = {}) {
    const dev = [];
    for (const t of spec.texts) {
        const a = actual.texts?.find(x => x.id === t.id || x.sourceId === t.id);
        if (!a) { dev.push(`${t.role} ${t.id}: not applied`); continue; }
        if (a.error) { dev.push(`${t.role} ${t.id}: ${a.error}`); continue; }
        if (a.overset) dev.push(`${t.role} ${t.id}: ${a.overset} overset characters`);
        if (!t.predicted?.lines?.length) continue;
        const pl = t.predicted.lines.filter(x => String(x).trim()), al = a.lines.map(l => l[0]).filter(x => String(x).trim());
        if (pl.length !== al.length) dev.push(`${t.role} ${t.id}: ${al.length} lines, predicted ${pl.length}`);
        else if (pl.some((x, i) => x.trim() !== String(al[i]).trim())) dev.push(`${t.role} ${t.id}: line breaks differ`);
        const vis = a.lines.filter(l => String(l[0]).trim());
        if (vis.length && t.predicted.firstBaseline != null && Math.abs(vis[0][1] - t.predicted.firstBaseline) > tol) dev.push(`${t.role} ${t.id}: first baseline ${rd(vis[0][1])} mm, predicted ${t.predicted.firstBaseline}`);
        if (vis.length && t.predicted.lastBaseline != null && Math.abs(vis[vis.length - 1][1] - t.predicted.lastBaseline) > tol) dev.push(`${t.role} ${t.id}: last baseline ${rd(vis[vis.length - 1][1])} mm, predicted ${t.predicted.lastBaseline}`);
    }
    for (const im of spec.images) {
        const a = actual.images?.find(x => x.id === im.id || x.sourceId === im.id);
        if (!a) { dev.push(`image ${im.id}: not applied`); continue; }
        if (a.error) { dev.push(`image ${im.id}: ${a.error}`); continue; }
        if (Array.isArray(a.effPpi) && Array.isArray(im.effPpi) && Math.abs(Math.min(...a.effPpi) - Math.min(...im.effPpi)) > 3) dev.push(`image ${im.id}: effective ${Math.round(Math.min(...a.effPpi))} ppi, predicted ${Math.min(...im.effPpi)}`);
    }
    return dev;
}

export { rectToArray };
