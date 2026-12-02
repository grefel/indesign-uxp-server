/**
 * Layout-Bewertung für kleine Artikel-Anzeigen – reine Logik ohne InDesign.
 *
 * Eingabe ist eine Szene (s. Typedefs unten), die score_layout aus InDesign
 * liest und ein Solver auch synthetisch bauen kann. Ausgabe: harte Regeln
 * H1–H12 (Verstoß ⇒ ungültig) und gewichteter Score aus S1–S10 (je 0..1,
 * 1 = gut). Fehlen Daten für ein Kriterium, ist es null und zählt nicht.
 *
 * Längen in mm (Seiten-/Linealkoordinaten), Schriftgrade in pt.
 * Bounds [top, left, bottom, right]; Rechtecke intern { top, left, bottom, right }.
 */
import { boundsToRect, intersectRect, rectDistance, unionRect, rectToArray, placementFromGeometry, placeMask, motifRects, rectChunks } from './imageMask.js';
import { placeFeatures } from './imageFeatures.js';
import { deepMerge, fracRange, GOALS } from './layoutModel.js';

/**
 * @typedef {number[]} Bounds [top, left, bottom, right] in mm
 *
 * @typedef {object} SceneLine Zeile eines Textrahmens (InDesign: Line)
 * @property {number} top Baseline − Ascent (Oberlänge der Zeilenbox), mm
 * @property {number} bottom Baseline + Descent, mm
 * @property {number} baseline mm
 * @property {number} x Zeilenbeginn (horizontalOffset), mm
 * @property {number} width Zeilenbreite (endHorizontalOffset − horizontalOffset), mm
 * @property {string} text Zeileninhalt ohne Absatz-/Zeilenende
 * @property {boolean} [hyphenated] Zeile endet mit automatischer Trennung
 * @property {boolean} [paragraphEnd] letzte Zeile eines Absatzes
 *
 * @typedef {object} SceneStyle Stil des ersten Textbereichs
 * @property {number} size Schriftgrad pt
 * @property {number} leading Zeilenabstand pt
 * @property {string} [font] Schriftfamilie
 * @property {string} [fontStyle] Schriftschnitt (Bold, Regular …)
 * @property {string} [color] Farbfeldname (für H4)
 * @property {number} [ink] Schwärze 0..1 (Default 1), s. colorInk()
 * @property {number} [accent] Farbsättigung 0..1 (Default 0), s. colorInk()
 * @property {number} [capHeight] Versalhöhe mm (Default size × capHeightRatio)
 * @property {number} [ascGlyph] Höhe einer Oberlängen-Glyphe (d) über der Grundlinie, mm (Default size × ascenderRatio)
 * @property {number} [descGlyph] Tiefe einer Unterlängen-Glyphe (p) unter der Grundlinie, mm (Default size × descenderRatio)
 *
 * @typedef {object} SceneElement Textelement
 * @property {string|number} id
 * @property {string} role Rolle aus config.roles (headline, description, price …)
 * @property {Bounds} frame Rahmen
 * @property {number} [overset] Übersatz-Zeichen (Default 0)
 * @property {SceneLine[]} lines alle Zeilen (auch leere)
 * @property {SceneStyle} style
 * @property {SceneStyle|null} [original] Stil des Quell-Objekts auf der Quell-Ebene (für H4)
 * @property {string} [align] Absatzausrichtung (InDesign Justification, z. B. LEFT_ALIGN) für die bündige Kante in S1
 *
 * @typedef {object} SceneImage Platzierte Grafik
 * @property {string|number} id
 * @property {string} [role] Default 'image'
 * @property {Bounds} frame Bildrahmen
 * @property {Bounds} imageBounds Bild (Inhalt) im Rahmen
 * @property {number[]} [effPpi] effektive Auflösung [x, y]
 * @property {Array<{top:number,left:number,bottom:number,right:number}>} [motifRects]
 *   sichtbare Motivzellen in Seiten-mm (imageMask: motifRects(placeMask(mask, placement)))
 * @property {number} [motifFullArea] Fläche des ganzen Motivs (alle Maskenzellen, unbeschnitten) in mm² – für H12
 * @property {object|null} [features] placeFeatures()-Ergebnis in Seiten-mm (safeCrop, extremes, edges, groundLine, direction, centroid)
 * @property {number} [ink] mittlere Tinte des Motivs 0..1 (Default scoring.hierarchy.imageInk)
 * @property {boolean} [frameVisible] Rahmenkanten sichtbar (Bild mit Hintergrund); Default scoring.alignment.imageFrameVisible
 *
 * @typedef {object} Scene
 * @property {object} format buildFormat()-Ergebnis: page.bounds, typeArea, margins, imageBleedBox, modules
 * @property {object} config aufgelöste Projekt-Konfiguration (roles, minPpi, scoring …)
 * @property {SceneElement[]} elements
 * @property {SceneImage[]} [images]
 */

export const PT_MM = 25.4 / 72;
// Motiv gilt als ganz sichtbar (allowMotifCut: false); Rest = Rasterungenauigkeit der Maske
const MOTIF_WHOLE = 0.99;
const RULES = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7', 'H8', 'H9', 'H10', 'H11', 'H12', 'H13', 'H14', 'H15'];
const CRITERIA = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10', 'S11'];

/**
 * Prüfgruppen der harten Regeln für die Anzeige. Wählbar sind nur H14 (design.imageEdge),
 * H15 (design.logo) und die Strenge von H7 (design.motifCut); die übrigen hält der Solver per Konstruktion ein.
 */
export const RULE_GROUPS = [
    { key: 'typeArea', label: 'Satzspiegel & Bildkante', rules: ['H2', 'H6', 'H14'] },
    { key: 'overlap', label: 'Nichts überlappt', rules: ['H8', 'H9'] },
    { key: 'text', label: 'Text sauber', rules: ['H1', 'H3', 'H10', 'H11'] },
    { key: 'source', label: 'Bild & Vorlage', rules: ['H4', 'H5', 'H7', 'H12'] },
    { key: 'logo', label: 'Logo', rules: ['H13', 'H15'] },
];

/** Werte der Gestaltungsziele (GOALS) aus einem breakdown: gewichtetes Mittel der Kriterien mit Wert, sonst null. */
export function goalScores(breakdown) {
    const out = {};
    for (const [k, def] of Object.entries(GOALS)) {
        let a = 0, s = 0;
        for (const [c, f] of Object.entries(def.criteria)) {
            const v = breakdown?.[c]?.v;
            if (typeof v === 'number') { a += f * v; s += f; }
        }
        out[k] = s ? rd(a / s) : null;
    }
    return out;
}

export const SCORING_DEFAULTS = {
    // Quell-Ebene für H4 (Originalstile); null = erste Ebene, die nicht sourceLayers.exclude passt
    sourceLayer: null,
    // Versalhöhe / Schriftgrad, wenn style.capHeight fehlt (Noto Sans 0,714)
    capHeightRatio: 0.7,
    // Oberlänge (d) bzw. Unterlänge (p) / Schriftgrad, wenn style.ascGlyph/descGlyph fehlen (Noto Sans 0,76 / 0,24)
    ascenderRatio: 0.76,
    descenderRatio: 0.24,
    // Raster der Motivmaske für H8/S-Kriterien (Zellen auf der längeren Bildseite)
    maskGrid: 64,
    rules: {
        H1: { enabled: true },
        // Zeilenboxen im Satzspiegel; unten zählt die letzte Grundlinie, Unterlängen dürfen in den Rand
        H2: { enabled: true, tolerance: 0.05 },
        H3: { enabled: true },
        H4: { enabled: true, tolerance: 0.01 },
        H5: { enabled: true },
        // motifGap: Rahmenkante zählt nur, wenn das Motiv näher als motifGap mm an ihr liegt (sonst weiß und unsichtbar)
        H6: { enabled: true, tolerance: 0.1, motifGap: 1 },
        H7: { enabled: true, tolerance: 0.1 },
        H8: { enabled: true, minGap: 1 },
        H9: { enabled: true, tolerance: 0.05 },
        H10: { enabled: true, minFragment: 3 },
        // Rolle mit kleinster readingOrder (Headline) steht im Z-Muster vor allen anderen Lesetexten
        H11: { enabled: true },
        // sichtbarer Motivanteil ≥ config.minMotifVisible
        H12: { enabled: true },
        // Logo (roles): unbeschnitten, im Satzspiegel (inTypeArea), Abstand ≥ minGap zum Hauptmotiv
        H13: { enabled: true, minGap: 1, tolerance: 0.1, inTypeArea: true, roles: ['logo'] },
        // Alles im Satzspiegel: sichtbarer Bildbereich (Rahmen ∩ Bild) jedes Bildes und Logos, kein Anschnitt; Standard aus
        H14: { enabled: false, tolerance: 0.1 },
        // Logo (roles) mit der Tintenbox in einer Satzspiegelecke; prefer: Solver nimmt diese Seiten, wenn dort eine gültige Position frei ist
        H15: { enabled: true, tolerance: 0.1, roles: ['logo'], prefer: ['top'] },
    },
    // Bilder dürfen über Satzspiegellinien hinausragen: Anteil der sichtbaren Bildgröße je Achse (H6, H14, Solver)
    imageOverhang: 0.05,
    // 0..1, 0 = Kriterium aus; der Score ist ein gewichtetes Mittel, nur die Verhältnisse zählen
    // S4 folgt fast nur der Bildgröße (S7), S9 garantiert der Solver: beide standardmäßig aus; Gruppen s. GOALS (layoutModel.js)
    weights: { S1: 1, S2: 0.5, S3: 0.5, S4: 0, S5: 0.5, S6: 0.5, S7: 0.5, S8: 0.5, S9: 0, S10: 0.25, S11: 0.5 },
    // Spielraum harter Regeln (nur detail.margins): „bind“ = Grenze erreicht oder näher als
    // mm (Abstände), ratio × erlaubte Änderung (H4), ppi × minPpi (H5), share über minMotifVisible (H12)
    margins: { mm: 2, ratio: 0.8, ppi: 1.25, share: 0.1 },
    alignment: {
        tolerance: 0.3,
        // Linien knapp daneben (tolerance < d ≤ nearMiss) wirken unruhig
        nearMiss: 1.5,
        nearMissPenalty: 0.5,
        // waagerechte Kanten zählen nur bei Nachbarn in derselben Höhe oder näher als reach mm am Satzspiegelrand
        reach: 5,
        // Anteile: senkrechte Kanten auf Linie, waagerechte Kanten auf Linie, wenige vertikale Fluchtlinien
        parts: { x: 0.45, y: 0.25, lines: 0.3 },
        imageFrameVisible: false,
        wishWeight: 0.3,
        wishFalloff: 2,
        wishes: [
            { a: 'price.lastBaseline', b: ['image.groundLine', 'image.motifBottom'], tol: 0.5, weight: 1 },
            { a: 'text.capTop', b: ['image.motifTop', 'image.top'], tol: 0.5, weight: 1 },
        ],
    },
    spacing: { module: 'gap', maxModules: 4, equalityWeight: 0.4 },
    // S11: Element liegt an einer Satzspiegelseite, wenn seine Kante näher als tolerance mm an ihr liegt (oder darüber hinaus);
    // hang: Rollen, die oben am Satzspiegel hängen sollen (null = Lead-Rolle); steht in ihrer Spalte etwas darüber,
    // dann an diesem mit höchstens aboveGap (Modul oder mm) Abstand; 1 bis tolerance, 0 bei falloff mm mehr; hangWeight = Anteil
    edges: { tolerance: 0.5, falloff: 10, hang: null, aboveGap: 'margin', hangWeight: 0.5 },
    grouping: { targetRatio: 1.5, minRatio: 0.75 },
    // textCoverage: Tintenanteil einer Zeilenbox (Glyphen statt Box), damit Text und Motivfläche × Tinte vergleichbar sind
    hierarchy: { textCoverage: 0.35, boldFactor: 1.4, sizeRef: 10, sizeExponent: 0.5, accentFactor: 1.5, imageInk: 0.5 },
    // Schwerpunkt-Abweichung je Achse (Anteil der Seite), bei der S5 = 0 ist; horizontal enger als vertikal
    balance: { center: [0.5, 0.5], maxDistance: [0.2, 0.3] },
    whitespace: { module: 'gap', holeMax: 0.12, holeSoft: 0.12, gridMm: 1, holeWeight: 0.5 },
    // zero: Anteil mit S7 = 0, linear bis range[0]; über range[1] weich bis 0 über soft
    imageShare: { zero: 0.05, range: [0.35, 0.55], soft: 0.2, roles: ['image'] },
    typography: {
        ragMax: 0.15, shortLastLine: 0.2, hyphenPenalty: 0.15,
        headlineBalance: [0.3, 0.75], bodyRoles: ['description'], charsPerLine: [30, 60], charsSoft: 15,
    },
    readingFlow: { rowOverlap: 0.3 },
    gaze: { minConfidence: 0.3, fullConfidence: 0.6 },
};

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const clamp01 = v => Math.max(0, Math.min(1, v));
const rd = (v, d = 3) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d + 0 : v);
const mean = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
const std = a => { const m = mean(a); return a.length ? Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length) : 0; };
const area = r => (r ? Math.max(0, r.bottom - r.top) * Math.max(0, r.right - r.left) : 0);
const center = r => [(r.left + r.right) / 2, (r.top + r.bottom) / 2];

// Aufgelöste Scoring-Konfiguration je Config-Objekt (Solver bewertet tausende Szenen mit derselben Config)
const scCache = new WeakMap();

/** Scoring-Konfiguration: Defaults mit config.scoring mischen; Regeln als true/false oder Objekt. Ergebnis je Config-Objekt gecacht. */
export function scoringConfig(config = {}) {
    if (isObj(config) && scCache.has(config)) return scCache.get(config);
    const s = resolveScoring(config);
    if (isObj(config)) scCache.set(config, s);
    return s;
}

function resolveScoring(config) {
    const s = deepMerge(SCORING_DEFAULTS, isObj(config.scoring) ? config.scoring : {});
    const rules = {};
    for (const k of RULES) {
        const v = config.scoring?.rules?.[k];
        if (v === false || v === true) rules[k] = { ...SCORING_DEFAULTS.rules[k], enabled: v };
        else rules[k] = s.rules[k];
    }
    s.rules = rules;
    return validateScoring(s);
}

/** Prüft den Scoring-Abschnitt; wirft mit verständlicher Meldung. */
export function validateScoring(s) {
    for (const k of CRITERIA) {
        const w = s.weights[k];
        if (typeof w !== 'number' || !(w >= 0 && w <= 1)) throw new Error(`config.scoring.weights.${k} must be a number between 0 and 1`);
    }
    if (!CRITERIA.some(k => s.weights[k] > 0)) throw new Error('config.scoring.weights: at least one criterion needs a weight > 0');
    for (const k of Object.keys(s.weights)) if (!CRITERIA.includes(k)) throw new Error(`config.scoring.weights: unknown criterion '${k}' (allowed ${CRITERIA.join(', ')})`);
    for (const k of Object.keys(s.rules)) if (!RULES.includes(k)) throw new Error(`config.scoring.rules: unknown rule '${k}'`);
    const range = (v, label) => { if (!Array.isArray(v) || v.length !== 2 || !(v[0] <= v[1])) throw new Error(`config.scoring.${label} must be [min, max]`); };
    range(s.imageShare.range, 'imageShare.range');
    if (!(s.imageShare.zero >= 0 && s.imageShare.zero < s.imageShare.range[0])) throw new Error('config.scoring.imageShare.zero must be >= 0 and < range[0]');
    if (typeof s.balance.maxDistance === 'number') s.balance.maxDistance = [s.balance.maxDistance, s.balance.maxDistance];
    if (!Array.isArray(s.balance.maxDistance) || s.balance.maxDistance.length !== 2 || !s.balance.maxDistance.every(v => v > 0)) throw new Error('config.scoring.balance.maxDistance must be [x, y] > 0');
    range(s.typography.charsPerLine, 'typography.charsPerLine');
    range(s.typography.headlineBalance, 'typography.headlineBalance');
    if (!Array.isArray(s.alignment.wishes)) throw new Error('config.scoring.alignment.wishes must be an array');
    s.alignment.wishes.forEach((w, i) => {
        for (const ref of [w?.a, ...[].concat(w?.b ?? [])]) {
            if (!parseAnchor(ref)) throw new Error(`config.scoring.alignment.wishes[${i}]: invalid anchor '${ref}' (e.g. 'price.lastBaseline', 'image.groundLine')`);
        }
        const axes = new Set([w.a, ...[].concat(w.b)].map(r => parseAnchor(r).axis));
        if (axes.size > 1) throw new Error(`config.scoring.alignment.wishes[${i}]: anchors mix x and y`);
    });
    if (typeof s.imageOverhang !== 'number' || !(s.imageOverhang >= 0 && s.imageOverhang <= 0.25)) throw new Error('config.scoring.imageOverhang must be a number between 0 and 0.25');
    if (s.sourceLayer !== null && typeof s.sourceLayer !== 'string') throw new Error('config.scoring.sourceLayer must be a layer name or null');
    return s;
}

// ------------------------------------------------------------------ Farbe

/**
 * Schwärze und Farbakzent einer Farbe: { space: 'CMYK'|'RGB'|'LAB', values, tint? }.
 * ink = 1 − relative Luminanz, accent = Sättigung (max − min der RGB-Kanäle), je 0..1.
 */
export function colorInk(c) {
    if (!c || !Array.isArray(c.values)) return { ink: 1, accent: 0 };
    const space = String(c.space || '').toUpperCase();
    const v = c.values;
    let rgb;
    if (space.includes('CMYK')) {
        const [C, M, Y, K] = v.map(x => x / 100);
        rgb = [(1 - C) * (1 - K), (1 - M) * (1 - K), (1 - Y) * (1 - K)];
    } else if (space.includes('RGB')) rgb = v.slice(0, 3).map(x => x / 255);
    else if (space.includes('LAB')) rgb = [v[0] / 100, v[0] / 100, v[0] / 100];
    else return { ink: 1, accent: 0 };
    const t = typeof c.tint === 'number' && c.tint >= 0 && c.tint <= 100 ? c.tint / 100 : 1;
    rgb = rgb.map(x => 1 - (1 - x) * t);
    const lum = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    return { ink: rd(clamp01(1 - lum)), accent: rd(Math.max(...rgb) - Math.min(...rgb)) };
}

// ------------------------------------------------------------------ Szene vorbereiten

const DASH_START = /^\s*[-–—‒]/;
const BOLD = /(bold|black|heavy|semi|demi|fett|halbfett|extra)/i;
// Glyphen über der Versalhöhe bzw. unter der Grundlinie (Text in NFD, Akzente als Kombinationszeichen)
const ASC_GLYPH = /[bdfhklijß()[\]{}|/]|\p{Ll}[\u0300-\u036f]/u;
const ACCENT_CAP = /\p{Lu}[\u0300-\u036f]/u;
const DESC_GLYPH = /[gjpqyQ(),;[\]{}|_µ]/u;
// Versal mit Akzent (Ä) ≈ 1,26 × Versalhöhe (Noto Sans)
const ACCENT_CAP_FACTOR = 1.26;

/**
 * Glyphen-Box einer Zeile: oben Grundlinie − max(Versalhöhe, Oberlänge falls
 * Oberlängen-Glyphen vorkommen), unten Grundlinie + Unterlänge falls
 * Unterlängen-Glyphen vorkommen. Enger als die Zeilenbox (Ascent/Descent).
 */
function glyphRect(l, m) {
    const t = String(l.text ?? '').normalize('NFD');
    let up = m.cap;
    if (ASC_GLYPH.test(t)) up = Math.max(up, m.asc);
    if (ACCENT_CAP.test(t)) up = Math.max(up, m.cap * ACCENT_CAP_FACTOR);
    const down = DESC_GLYPH.test(t) ? m.desc : 0;
    return { top: Math.max(l.top, l.baseline - up), bottom: Math.min(l.bottom, l.baseline + down), left: l.x, right: l.x + l.width };
}

/** Zeilenabstand im selben Verhältnis wie der Schriftgrad geändert (±0,5 %). */
function propLeading(st, o) {
    if (![st.size, st.leading, o.size, o.leading].every(v => typeof v === 'number' && v > 0)) return false;
    return Math.abs(st.leading / o.leading - st.size / o.size) <= 0.005 * (st.size / o.size);
}

function prepare(scene, sc) {
    const fmt = scene.format;
    const page = boundsToRect(fmt.page.bounds);
    const typeArea = boundsToRect(fmt.typeArea);
    const texts = (scene.elements || []).map(el => {
        const st = el.style || {};
        const em = st.size ? st.size * PT_MM : null;
        const capHeight = st.capHeight ?? (em ? em * sc.capHeightRatio : null);
        const gm = em || capHeight != null ? {
            cap: capHeight ?? 0,
            asc: st.ascGlyph ?? (em ? em * sc.ascenderRatio : capHeight),
            desc: st.descGlyph ?? (em ? em * sc.descenderRatio : 0),
        } : null;
        const lines = (el.lines || []).map((l, i) => {
            const rect = { top: l.top, bottom: l.bottom, left: l.x, right: l.x + l.width };
            return { ...l, i, rect, glyph: gm ? glyphRect(l, gm) : rect };
        });
        const vis = lines.filter(l => String(l.text ?? '').trim() !== '');
        const block = unionRect(vis.map(l => l.rect));
        return { ...el, kind: 'text', lines, vis, block, capHeight, style: st };
    });
    const images = (scene.images || []).map(im => {
        const role = im.role || 'image';
        const frame = boundsToRect(im.frame);
        const ib = boundsToRect(im.imageBounds || im.frame);
        const visible = intersectRect(intersectRect(frame, ib) || { top: 0, left: 0, bottom: 0, right: 0 }, page);
        const motif = (im.motifRects || []).map(r => (visible ? intersectRect(r, visible) : null)).filter(Boolean);
        const motifBox = unionRect(motif);
        const motifArea = motif.reduce((s, r) => s + area(r), 0);
        let mc = null;
        if (motifArea > 0) {
            const sx = motif.reduce((s, r) => s + center(r)[0] * area(r), 0), sy = motif.reduce((s, r) => s + center(r)[1] * area(r), 0);
            mc = [sx / motifArea, sy / motifArea];
        }
        const frameVisible = im.frameVisible ?? sc.alignment.imageFrameVisible;
        const motifShare = im.motifFullArea > 0 ? motifArea / im.motifFullArea : null;
        return { ...im, role, kind: 'image', frameRect: frame, visible, motif, motifBox, motifArea, motifShare, motifCenter: mc, frameVisible };
    });
    return { page, typeArea, texts, images, fmt };
}

/** Elementare Rechtecke eines Blocks: Glyphen-Boxen der Zeilen bzw. sichtbare Motivzellen (Rahmen, wenn sichtbar). */
function partsOf(b) {
    if (b.kind === 'text') return b.vis.map(l => l.glyph);
    if (b.frameVisible && b.visible) return [b.visible];
    return b.motif;
}

function boxOf(b) {
    if (b.kind === 'text') return b.block;
    return b.frameVisible ? b.visible : b.motifBox;
}

/**
 * Kleinster Abstand zweier Blöcke und das nächstgelegene Paar elementarer Rechtecke
 * (bei Gleichstand das erste in der Reihenfolge A×B). Gruppen, deren Hüllbox nicht
 * näher liegt als das bisher beste Paar, werden übersprungen (rectChunks).
 */
function blockDistance(A, B) {
    const pa = partsOf(A), pb = partsOf(B);
    if (!pa.length || !pb.length) return null;
    const ca = rectChunks(pa), cb = rectChunks(pb);
    const boxB = unionRect(cb.map(g => g.box));
    let best = null;
    for (const ga of ca) {
        if (best && (best.d === 0 || rectDistance(ga.box, boxB) >= best.d)) { if (best.d === 0) break; continue; }
        for (const a of ga.rects) for (const gb of cb) {
            if (best && rectDistance(a, gb.box) >= best.d) continue;
            for (const b of gb.rects) {
                const d = rectDistance(a, b);
                if (!best || d < best.d) best = { d, a, b };
            }
        }
    }
    return best;
}

/** Lücken-Rechteck zwischen zwei Rechtecken und die Achse der Lücke ('v' übereinander, 'h' nebeneinander, 'd' diagonal). */
function gapBetween(a, b) {
    const xs = a.right <= b.left ? [a.right, b.left] : b.right <= a.left ? [b.right, a.left] : [Math.max(a.left, b.left), Math.min(a.right, b.right)];
    const ys = a.bottom <= b.top ? [a.bottom, b.top] : b.bottom <= a.top ? [b.bottom, a.top] : [Math.max(a.top, b.top), Math.min(a.bottom, b.bottom)];
    const xOverlap = !(a.right <= b.left || b.right <= a.left);
    const yOverlap = !(a.bottom <= b.top || b.bottom <= a.top);
    const axis = xOverlap && !yOverlap ? 'v' : yOverlap && !xOverlap ? 'h' : xOverlap && yOverlap ? 'o' : 'd';
    return { rect: { top: ys[0], bottom: ys[1], left: xs[0], right: xs[1] }, axis };
}

/**
 * Benachbarte Blockpaare: kürzeste Verbindung zwischen ihren elementaren
 * Rechtecken, ohne dass ein dritter Block in der Lücke liegt.
 */
function adjacentGaps(blocks) {
    const out = [];
    for (let i = 0; i < blocks.length; i++) for (let j = i + 1; j < blocks.length; j++) {
        const A = blocks[i], B = blocks[j];
        const near = blockDistance(A, B);
        if (!near) continue;
        const g = gapBetween(near.a, near.b);
        const probe = { top: g.rect.top + 0.01, left: g.rect.left + 0.01, bottom: g.rect.bottom - 0.01, right: g.rect.right - 0.01 };
        const blocked = probe.top < probe.bottom && probe.left < probe.right
            && blocks.some((C, k) => k !== i && k !== j && partsOf(C).some(r => intersectRect(r, probe)));
        if (blocked) continue;
        out.push({ a: A, b: B, gap: near.d, axis: g.axis, rect: g.rect });
    }
    return out;
}

// ------------------------------------------------------------------ Harte Regeln

/**
 * H6: Rahmenkanten, an denen Bildinhalt sichtbar ist. Ohne Maske oder mit
 * frameVisible alle Kanten; sonst nur Kanten, denen das sichtbare Motiv näher
 * als gap kommt (angeschnitten oder knapp davor). Ein nicht weißer
 * Bildhintergrund liegt in der Maske selbst als Motiv bis an die Bildkante.
 */
function seenEdges(im, vis, page, gap) {
    const all = { top: true, left: true, bottom: true, right: true };
    if (im.frameVisible || !Array.isArray(im.motifRects)) return all;
    const mb = im.motifBox;
    const clip = intersectRect(vis, page);
    if (!mb || !clip) return { top: false, left: false, bottom: false, right: false };
    return {
        top: mb.top - clip.top < gap, left: mb.left - clip.left < gap,
        bottom: clip.bottom - mb.bottom < gap, right: clip.right - mb.right < gap,
    };
}

/**
 * Z-Muster: A vor B, wenn beide in einer Zeile liegen (vertikale Überlappung
 * > rowOverlap der kleineren Höhe) und A links beginnt, sonst wenn A höher beginnt.
 */
export function zBefore(A, B, rowOverlap = 0.3) {
    const ov = Math.min(A.bottom, B.bottom) - Math.max(A.top, B.top);
    const minH = Math.min(A.bottom - A.top, B.bottom - B.top);
    if (ov > rowOverlap * minH) return A.left < B.left;
    return A.top < B.top;
}

/** Rolle mit der kleinsten readingOrder (Headline) oder null. */
export function leadRole(roles = {}) {
    let best = null;
    for (const [name, def] of Object.entries(roles)) {
        if (Number.isFinite(def?.readingOrder) && (best === null || def.readingOrder < roles[best].readingOrder)) best = name;
    }
    return best;
}

/** Dürfen zwei Rollen in der Lesefolge tauschen? readingOrderFlexible: true = mit allen, Array = mit diesen Rollen. */
export function orderFlexible(roles, a, b) {
    const fa = roles?.[a]?.readingOrderFlexible, fb = roles?.[b]?.readingOrderFlexible;
    return fa === true || fb === true || (Array.isArray(fa) && fa.includes(b)) || (Array.isArray(fb) && fb.includes(a));
}

function checkRules(P, scene, sc) {
    const cfg = scene.config || {};
    const R = sc.rules;
    const violations = [], skipped = [];
    const v = (rule, ids, detail) => violations.push({ rule, ids: [].concat(ids), detail });
    const on = k => R[k]?.enabled !== false;
    const ta = P.typeArea;

    if (on('H1')) for (const t of P.texts) if ((t.overset || 0) > 0) v('H1', t.id, `${t.overset} overset characters`);

    if (on('H2')) {
        const tol = R.H2.tolerance ?? 0.05;
        for (const t of P.texts) {
            const out = t.vis.filter(l => l.rect.top < ta.top - tol || baseOf(l) > ta.bottom + tol || l.rect.left < ta.left - tol || l.rect.right > ta.right + tol);
            if (out.length) {
                const u = textBox(out);
                const over = [ta.top - u.top, ta.left - u.left, u.bottom - ta.bottom, u.right - ta.right].map(x => rd(Math.max(0, x), 2));
                v('H2', t.id, `${out.length} line(s) outside type area, overhang [t,l,b,r] ${over.join(', ')} mm`);
            }
        }
    }

    if (on('H3')) {
        for (const t of P.texts) {
            if (!cfg.roles?.[t.role]?.allow?.keepTogether) continue;
            if (t.vis.length > 1) v('H3', t.id, `${t.role} set in ${t.vis.length} lines, must be one`);
        }
    }

    if (on('H4')) {
        const tol = R.H4.tolerance ?? 0.01;
        for (const t of P.texts) {
            const o = t.original;
            if (!o) { skipped.push({ rule: 'H4', ids: [t.id], reason: `no original (source object) for ${t.role} on source layer` }); continue; }
            const allow = cfg.roles?.[t.role]?.allow || {};
            for (const [k, f] of [['size', allow.pointSize], ['leading', allow.leading]]) {
                const cur = t.style[k], ref = o[k];
                if (typeof cur !== 'number' || typeof ref !== 'number') continue;
                // Zeilenabstand, der proportional zum Schriftgrad mitwächst (z. B. automatischer), ist keine eigene Änderung
                if (k === 'leading' && propLeading(t.style, o)) continue;
                const [lo, hi] = fracRange(f);
                if (cur < ref * (1 + lo) - tol || cur > ref * (1 + hi) + tol) {
                    const span = lo === -hi ? `±${rd(hi * 100, 1)} %` : `${rd(lo * 100, 1)}…+${rd(hi * 100, 1)} %`;
                    v('H4', t.id, `${k} ${rd(cur, 2)} pt outside ${lo || hi ? `${span} of ` : ''}original ${rd(ref, 2)} pt`);
                }
            }
            for (const k of ['font', 'fontStyle', 'color']) {
                if (o[k] != null && t.style[k] != null && o[k] !== t.style[k]) v('H4', t.id, `${k} changed: '${o[k]}' → '${t.style[k]}'`);
            }
        }
    }

    if (on('H5')) {
        for (const im of P.images) {
            const min = cfg.roles?.[im.role]?.allow?.minPpi ?? cfg.minPpi ?? 200;
            if (!Array.isArray(im.effPpi)) { skipped.push({ rule: 'H5', ids: [im.id], reason: 'no effective ppi' }); continue; }
            const eff = Math.min(...im.effPpi);
            if (eff < min - 0.5) v('H5', im.id, `effective ${Math.round(eff)} ppi < ${min}`);
        }
    }

    if (on('H6')) {
        const tol = R.H6.tolerance ?? 0.1, gap = R.H6.motifGap ?? 1;
        const pg = P.page, m = P.fmt.margins, bb = boundsToRect(P.fmt.imageBleedBox);
        const bleed = [pg.top - bb.top, pg.left - bb.left, bb.bottom - pg.bottom, bb.right - pg.right];
        // Logos (H13.roles) nicht: deren weißer Rand darf im Satzspiegelrand liegen, H13 prüft die Tintenbox
        const logoRoles = R.H13?.roles ?? ['logo'];
        for (const im of P.images) {
            if (logoRoles.includes(im.role)) continue;
            const ib = boundsToRect(im.imageBounds || im.frame);
            const vis = intersectRect(im.frameRect, ib);
            if (!vis) continue;
            const seen = seenEdges(im, vis, pg, gap);
            // Abstand der sichtbaren Kante zur Seitenkante, nach innen positiv; Überstand über den Satzspiegel erlaubt
            const d = [vis.top - pg.top, vis.left - pg.left, pg.bottom - vis.bottom, pg.right - vis.right];
            const allow = overhangAllow(vis, sc.imageOverhang);
            const bad = [];
            ['top', 'left', 'bottom', 'right'].forEach((s, k) => {
                if (seen[s] && d[k] < m[k] - allow[k] - tol && d[k] > -bleed[k] + tol) bad.push(`${s} ${rd(d[k], 2)} mm from page edge`);
            });
            if (bad.length) v('H6', im.id, `image edge neither ≥ margin nor bleeding ≥ ${rd(Math.min(...bleed), 2)} mm: ${bad.join(', ')}`);
        }
    }

    if (on('H7')) {
        const tol = R.H7.tolerance ?? 0.1;
        for (const im of P.images) {
            const sc0 = im.features?.safeCrop?.min?.page;
            if (!sc0) { if (im.role === 'image') skipped.push({ rule: 'H7', ids: [im.id], reason: 'no image features (safeCrop)' }); continue; }
            const need = boundsToRect(sc0), vis = im.visible;
            const cut = !vis ? ['all'] : ['top', 'left', 'bottom', 'right'].filter((s, k) => (k < 2 ? need[s] < vis[s] - tol : need[s] > vis[s] + tol));
            if (cut.length) v('H7', im.id, `safe crop cut at ${cut.join(', ')}`);
        }
        // Angeschnitten = Teil der Motivfläche liegt außerhalb des sichtbaren Bereichs; ein Motiv, das nur
        // die Bildkante berührt (Foto knapp beschnitten, Cover-Ausschnitt), ist nicht angeschnitten
        if (cfg.allowMotifCut === false) {
            for (const im of P.images) {
                if (im.motifShare == null || im.motifShare >= MOTIF_WHOLE) continue;
                v('H7', im.id, `motif cut, ${rd(im.motifShare * 100, 1)} % visible (allowMotifCut: false)`);
            }
        }
    }

    if (on('H8')) {
        const gap = R.H8.minGap ?? 0;
        for (const im of P.images) if (!Array.isArray(im.motifRects)) skipped.push({ rule: 'H8', ids: [im.id], reason: 'no motif mask' });
        for (const t of P.texts) for (const im of P.images) {
            const lim = gap - 1e-6, chunks = rectChunks(im.motif);
            const near = (l, r) => rectDistance(l.rect, r) < lim || (gap === 0 && intersectRect(l.rect, r));
            const hits = t.vis.filter(l => chunks.some(g => near(l, g.box) && g.rects.some(r => near(l, r))));
            if (hits.length) {
                const d = Math.min(...hits.map(l => Math.min(...im.motif.map(r => rectDistance(l.rect, r)))));
                v('H8', [t.id, im.id], `${hits.length} line(s) closer than ${gap} mm to motif (min ${rd(d, 2)} mm): ${hits.slice(0, 2).map(l => `'${String(l.text).slice(0, 20)}'`).join(', ')}`);
            }
        }
    }

    if (on('H9')) {
        const tol = R.H9.tolerance ?? 0.05;
        for (let i = 0; i < P.texts.length; i++) for (let j = i + 1; j < P.texts.length; j++) {
            const A = P.texts[i], B = P.texts[j];
            let worst = 0;
            for (const a of A.vis) for (const b of B.vis) {
                const x = intersectRect(a.glyph, b.glyph);
                if (x) worst = Math.max(worst, Math.min(x.bottom - x.top, x.right - x.left));
            }
            if (worst > tol) v('H9', [A.id, B.id], `glyph boxes overlap by ${rd(worst, 2)} mm`);
        }
    }

    if (on('H10')) {
        const minF = R.H10.minFragment ?? 3;
        for (const t of P.texts) {
            // Strich am Absatzanfang ist erlaubt (Aufzählung), nur ein Umbruch davor nicht
            const dash = t.lines.filter((l, k) => k > 0 && !t.lines[k - 1].paragraphEnd && DASH_START.test(String(l.text ?? '')));
            if (dash.length) v('H10', t.id, `line starts with dash: '${String(dash[0].text).slice(0, 20)}'`);
            t.lines.forEach((l, k) => {
                if (!l.hyphenated) return;
                const before = (String(l.text).match(/\p{L}+$/u) || [''])[0].length;
                const after = (String(t.lines[k + 1]?.text ?? '').match(/^\p{L}+/u) || [''])[0].length;
                if (before < minF || after < minF) v('H10', t.id, `hyphenation leaves ${before}/${after} characters (min ${minF})`);
            });
        }
    }

    if (on('H11')) {
        const lead = leadRole(cfg.roles);
        const ro = P.texts.filter(t => t.vis.length && Number.isFinite(cfg.roles?.[t.role]?.readingOrder));
        for (const a of ro.filter(t => t.role === lead)) for (const b of ro) {
            if (b.role !== lead && !zBefore(a.block, b.block, sc.readingFlow.rowOverlap)) v('H11', [a.id, b.id], `${b.role} before ${lead} in Z order`);
        }
    }

    if (on('H12')) {
        const min = cfg.minMotifVisible ?? 0;
        for (const im of P.images) {
            if (!(min > 0) || im.role !== 'image') continue;
            if (im.motifShare == null) { skipped.push({ rule: 'H12', ids: [im.id], reason: 'no motif mask (motifFullArea)' }); continue; }
            if (im.motifShare < min - 1e-3) v('H12', im.id, `${rd(im.motifShare * 100, 0)} % of motif visible < ${rd(min * 100, 0)} %`);
        }
    }

    if (on('H13')) {
        const { minGap = 1, tolerance: tol = 0.1, inTypeArea = true, roles = ['logo'] } = R.H13;
        const main = mainImage(P);
        for (const im of P.images) {
            if (!roles.includes(im.role)) continue;
            // ohne Maske: ganzes Bild muss sichtbar sein
            const ib = boundsToRect(im.imageBounds || im.frame), vis = im.visible;
            const cut = im.motifShare != null ? im.motifShare < 1 - 1e-3
                : !vis || vis.top > ib.top + tol || vis.left > ib.left + tol || vis.bottom < ib.bottom - tol || vis.right < ib.right - tol;
            if (cut) v('H13', im.id, `${im.role} cut${im.motifShare != null ? ` (${rd(im.motifShare * 100, 0)} % visible)` : ''}`);
            const box = im.motifBox || vis;
            if (inTypeArea && box) {
                const over = [ta.top - box.top, ta.left - box.left, box.bottom - ta.bottom, box.right - ta.right];
                if (over.some(x => x > tol)) v('H13', im.id, `${im.role} outside type area, overhang [t,l,b,r] ${over.map(x => rd(Math.max(0, x), 2)).join(', ')} mm`);
            }
            if (main && main !== im && box && main.motifBox && rectDistance(box, main.motifBox) < minGap) {
                let d = Infinity;
                for (const a of im.motif.length ? im.motif : [box]) for (const b of main.motif) d = Math.min(d, rectDistance(a, b));
                if (d < minGap - 1e-6) v('H13', [im.id, main.id], `${im.role} closer than ${minGap} mm to motif (${rd(d, 2)} mm)`);
            }
        }
    }
    if (on('H14')) {
        const tol = R.H14.tolerance ?? 0.1;
        for (const im of P.images) {
            const b = imageBox(im, sc), a = overhangArea(ta, b, sc.imageOverhang);
            const over = [a.top - b.top, a.left - b.left, b.bottom - a.bottom, b.right - a.right];
            if (over.some(x => x > tol)) v('H14', im.id, `${im.role} outside type area (+${rd(sc.imageOverhang * 100, 0)} % overhang), beyond [t,l,b,r] ${over.map(x => rd(Math.max(0, x), 2)).join(', ')} mm`);
        }
    }
    if (on('H15')) {
        const { tolerance: tol = 0.1, roles = ['logo'] } = R.H15;
        for (const im of P.images) {
            const box = roles.includes(im.role) ? im.motifBox || im.visible : null;
            if (!box) continue;
            const c = cornerOf(box, ta);
            if (c.d > tol) v('H15', im.id, `${im.role} not in a type area corner (${rd(c.dx, 2)} mm horizontally, ${rd(c.dy, 2)} mm vertically off)`);
        }
    }
    return { violations, skipped };
}

/** Grundlinie einer Zeile (ohne Angabe die Zeilenbox-Unterkante). */
const baseOf = l => l.baseline ?? l.rect.bottom;

/** Zeilenboxen vereinigt, unten bis zur letzten Grundlinie: was gegen den Satzspiegel geprüft wird (H2). */
function textBox(lines) {
    const u = unionRect(lines.map(l => l.rect));
    return { ...u, bottom: Math.max(...lines.map(baseOf)) };
}

/** Erlaubter Überstand je Seite [t, l, b, r]: imageOverhang × Bildhöhe bzw. -breite. */
function overhangAllow(b, p) {
    const ax = p * (b.right - b.left), ay = p * (b.bottom - b.top);
    return [ay, ax, ay, ax];
}

/** Satzspiegel um den erlaubten Überstand des Bildbereichs b erweitert (H14). */
export function overhangArea(ta, b, p) {
    const [ay, ax] = overhangAllow(b, p);
    return { top: ta.top - ay, left: ta.left - ax, bottom: ta.bottom + ay, right: ta.right + ax };
}

/** Nächste Satzspiegelecke einer Box: Seiten v/h, Abstände dx/dy zu den Kanten, d = größerer (H15). */
export function cornerOf(box, ta) {
    const l = Math.abs(box.left - ta.left), r = Math.abs(ta.right - box.right), t = Math.abs(box.top - ta.top), b = Math.abs(ta.bottom - box.bottom);
    const dx = Math.min(l, r), dy = Math.min(t, b);
    return { v: t <= b ? 'top' : 'bottom', h: l <= r ? 'left' : 'right', dx, dy, d: Math.max(dx, dy) };
}

/**
 * Was im Satzspiegel liegen muss (H14): sichtbarer Bildbereich ohne Seitenbeschnitt (Rahmen ∩ Bild),
 * bei Logos (H13.roles) wie in H13 die Tintenbox, weißer Rand zählt nicht.
 */
function imageBox(im, sc) {
    const vis = intersectRect(im.frameRect, boundsToRect(im.imageBounds || im.frame)) || im.frameRect;
    return (sc.rules.H13?.roles ?? ['logo']).includes(im.role) ? im.motifBox || im.visible || vis : vis;
}

// ------------------------------------------------------------------ Score-Kriterien

/** Anker 'rolle.merkmal' (rolle 'text'/'image' = beliebiges Element dieser Art). */
export function parseAnchor(ref) {
    const m = /^([\w-]+)\.(left|right|firstBaseline|lastBaseline|capTop|top|bottom|groundLine|motifTop|motifBottom|motifLeft|motifRight)$/.exec(String(ref ?? ''));
    if (!m) return null;
    const axis = ['left', 'right', 'motifLeft', 'motifRight'].includes(m[2]) ? 'x' : 'y';
    return { role: m[1], prop: m[2], axis };
}

/** Kanten des sichtbaren Bildbereichs, an denen das Motiv angeschnitten (also die Kante sichtbar) ist. */
function visibleFrameEdges(im, page, tol = 0.3) {
    const v = im.visible;
    if (!v) return {};
    const mb = im.motifBox;
    const out = {};
    for (const s of ['top', 'bottom', 'left', 'right']) {
        // Seitenkante (randabfallend) ist keine Gestaltungslinie
        if (Math.abs(v[s] - page[s]) <= tol) continue;
        const cut = mb && (s === 'top' || s === 'left' ? mb[s] <= v[s] + tol : mb[s] >= v[s] - tol);
        if (im.frameVisible || cut) out[s] = v[s];
    }
    return out;
}

/** Werte eines Ankers je passendem Element. */
function anchorValues(P, ref) {
    const a = parseAnchor(ref);
    const vals = [];
    for (const t of P.texts) {
        if (!(a.role === 'text' || a.role === t.role) || !t.vis.length) continue;
        const first = t.vis[0], last = t.vis[t.vis.length - 1];
        const val = {
            left: t.block.left, right: t.block.right, top: t.block.top, bottom: t.block.bottom,
            firstBaseline: first.baseline, lastBaseline: last.baseline,
            capTop: t.capHeight != null ? first.baseline - t.capHeight : null,
        }[a.prop];
        if (val != null) vals.push({ id: t.id, v: val });
    }
    for (const im of P.images) {
        if (!(a.role === 'image' || a.role === im.role)) continue;
        const f = im.features || {};
        const fe = visibleFrameEdges(im, P.page);
        let val = null;
        if (a.prop === 'groundLine') val = f.groundLine && Math.abs(f.groundLine.angle) <= 2 ? (f.groundLine.yLeft + f.groundLine.yRight) / 2 : null;
        else if (a.prop === 'motifTop') val = im.motifBox?.top;
        else if (a.prop === 'motifBottom') val = im.motifBox?.bottom;
        else if (a.prop === 'motifLeft') val = im.motifBox?.left;
        else if (a.prop === 'motifRight') val = im.motifBox?.right;
        else if (['top', 'bottom', 'left', 'right'].includes(a.prop)) val = fe[a.prop];
        if (val != null) vals.push({ id: im.id, v: val });
    }
    return vals;
}

/** Bündige Seiten eines Textblocks aus der Absatzausrichtung (InDesign-Enum als Text); ohne Angabe aus den Zeilenkanten geschätzt. */
function flushSides(t, tol) {
    const a = String(t.align || '').toUpperCase();
    if (a) {
        if (/CENTER/.test(a) && !/JUSTIFIED/.test(a)) return [];
        if (/FULLY|JUSTIFIED/.test(a)) return ['left', 'right'];
        if (/RIGHT/.test(a) || /AWAY_FROM_BINDING/.test(a)) return ['right'];
        return ['left'];
    }
    const out = [];
    if (std(t.vis.map(l => l.rect.left)) <= tol) out.push('left');
    if (t.vis.length > 1 && std(t.vis.map(l => l.rect.right)) <= tol) out.push('right');
    return out.length ? out : ['left'];
}

/**
 * Kanten je Element für S1. Text: bündige Kante(n), oben Versalhöhe/erste
 * Grundlinie, unten letzte Grundlinie; Zeilenbox-Ober-/Unterkante (frame)
 * nur gegen den Satzspiegel. Bild: sichtbare Rahmenkanten, sonst Motiv-
 * Außenkanten (weiche nur als Ziel) und Standlinie; Kanten an der Seitenkante
 * (randabfallend) entfallen. Innere Motivkanten sind nur Ziele.
 * @returns {Array<{id, kind, x:{start?,end?}, y:{start?,end?}, range:[top,bottom], targets:Array<{axis,v,label}>}>}
 */
function alignmentEdges(P, tol) {
    const els = [];
    const edge = (vals, label, frame = []) => ({ vals: vals.filter(Number.isFinite), frame: frame.filter(Number.isFinite), label });
    for (const t of P.texts) {
        if (!t.vis.length) continue;
        const first = t.vis[0], last = t.vis[t.vis.length - 1];
        const cap = t.capHeight != null ? first.baseline - t.capHeight : null;
        const sides = flushSides(t, tol);
        // einzeilig: beide Enden sind klare Kanten (z. B. Preis rechtsbündig zur Spalte)
        const one = t.vis.length === 1;
        const x = {};
        if (one || sides.includes('left')) x.start = { ...edge([t.block.left], 'left'), primary: sides.includes('left') || !sides.length };
        if (one || sides.includes('right')) x.end = { ...edge([t.block.right], 'right'), primary: sides.includes('right') };
        const y = { start: edge([cap, first.baseline], 'capTop', [t.block.top]), end: edge([last.baseline], 'lastBaseline', [t.block.bottom]) };
        const targets = [
            ...[x.start, x.end].filter(Boolean).flatMap(e => e.vals.map(v => ({ axis: 'x', v, label: e.label }))),
            { axis: 'y', v: cap, label: 'capTop' }, { axis: 'y', v: first.baseline, label: 'firstBaseline' }, { axis: 'y', v: last.baseline, label: 'lastBaseline' },
        ].filter(o => Number.isFinite(o.v));
        els.push({ id: t.id, kind: 'text', x, y, range: [t.block.top, t.block.bottom], targets });
    }
    for (const im of P.images) {
        if (!im.visible) continue;
        const fe = visibleFrameEdges(im, P.page);
        const box = im.motifBox;
        if (!box && !Object.keys(fe).length) continue;
        const ex = im.features?.extremes;
        const onPage = (s, v) => Math.abs(v - P.page[s]) > 0.3;
        const side = s => {
            if (fe[s] != null) return { v: fe[s], hard: true, label: `frame.${s}` };
            if (!box) return null;
            const e = ex?.[s];
            const ev = e ? (s === 'left' || s === 'right' ? e.x : e.y) : null;
            // Extremwert außerhalb des sichtbaren Motivs (angeschnitten) → sichtbare Motivkante
            const v = Number.isFinite(ev) && Math.abs(ev - box[s]) <= 0.5 ? ev : box[s];
            return { v, hard: e ? e.hard !== false : true, label: `motif.${s}` };
        };
        const S = Object.fromEntries(['left', 'right', 'top', 'bottom'].map(s => [s, side(s)]));
        const req = s => (S[s] && S[s].hard && onPage(s, S[s].v) ? edge([S[s].v], S[s].label) : undefined);
        const gl = im.features?.groundLine;
        const g0 = gl && Math.abs(gl.angle) <= 2 ? (gl.yLeft + gl.yRight) / 2 : null;
        // Standlinie nur, wenn sie im sichtbaren Bild liegt
        const ground = g0 != null && g0 >= im.visible.top - tol && g0 <= im.visible.bottom + tol ? g0 : null;
        const x = { start: req('left'), end: req('right') };
        const y = { start: req('top'), end: req('bottom') };
        if (Number.isFinite(ground)) y.end = { vals: [...(y.end?.vals || []), ground], frame: [], label: y.end ? `${y.end.label}|groundLine` : 'groundLine' };
        for (const k of ['start', 'end']) { if (!x[k]) delete x[k]; if (!y[k]) delete y[k]; }
        const targets = [];
        for (const s of ['left', 'right', 'top', 'bottom']) if (S[s]) targets.push({ axis: s === 'left' || s === 'right' ? 'x' : 'y', v: S[s].v, label: S[s].label });
        if (Number.isFinite(ground)) targets.push({ axis: 'y', v: ground, label: 'groundLine' });
        for (const e of im.features?.edges || []) {
            if (e.cls === 'horizontal') targets.push({ axis: 'y', v: (e.from[1] + e.to[1]) / 2, label: 'edge.h', inner: true });
            else if (e.cls === 'vertical') targets.push({ axis: 'x', v: (e.from[0] + e.to[0]) / 2, label: 'edge.v', inner: true });
        }
        const vb = box ? intersectRect(box, im.visible) || box : im.visible;
        els.push({ id: im.id, kind: 'image', x, y, range: [im.frameVisible ? im.visible.top : vb.top, im.frameVisible ? im.visible.bottom : vb.bottom], targets });
    }
    return els;
}

/**
 * S1 Ausrichtung: Anteil der Elemente, deren Kanten auf einer gemeinsamen
 * Linie mit einem anderen Element oder dem Satzspiegel liegen (je Achse eine
 * Kante genügt), Strafe für Beinahe-Treffer, Anzahl vertikaler Fluchtlinien
 * außerhalb des Satzspiegels (weniger = ruhiger), Wunsch-Ausrichtungen als Bonus.
 * Waagerechte Kanten zählen nur, wenn ein anderes Element in derselben Höhe
 * steht oder der Block näher als reach am Satzspiegelrand liegt – Texte im
 * Stapel brauchen keine waagerechte Linie.
 */
function scoreAlignment(P, sc, detail) {
    const al = sc.alignment, tol = al.tolerance, nm = al.nearMiss;
    const ta = P.typeArea;
    const els = alignmentEdges(P, tol);
    if (!els.length) return { v: null, note: 'no text or visible image edges' };
    const taLines = { x: [ta.left, ta.right], y: [ta.top, ta.bottom] };
    // Bilder: auch Satzspiegel + Überstand (imageOverhang × Bildgröße) ist eine Linie
    const linesOf = (axis, owner) => {
        const im = owner.kind === 'image' && sc.imageOverhang > 0 ? P.images.find(i => i.id === owner.id) : null;
        if (!im) return taLines[axis];
        const a = overhangArea(ta, imageBox(im, sc), sc.imageOverhang);
        return axis === 'x' ? [ta.left, ta.right, a.left, a.right] : [ta.top, ta.bottom, a.top, a.bottom];
    };
    const status = (axis, e, owner) => {
        const tl = linesOf(axis, owner);
        let d = Infinity, dOuter = Infinity, by = null;
        for (const v of e.vals) {
            for (const o of els) {
                if (o.id === owner.id) continue;
                for (const t of o.targets) {
                    if (t.axis !== axis) continue;
                    const x = Math.abs(t.v - v);
                    if (x < d) { d = x; by = `${o.id}.${t.label}`; }
                    if (!t.inner) dOuter = Math.min(dOuter, x);
                }
            }
            for (const tv of tl) { const x = Math.abs(tv - v); if (x < d) { d = x; by = 'typeArea'; } dOuter = Math.min(dOuter, x); }
        }
        for (const v of e.frame) for (const tv of tl) { const x = Math.abs(tv - v); if (x < d) { d = x; by = 'typeArea'; } dOuter = Math.min(dOuter, x); }
        // innere Motivkanten zählen als Treffer, nicht als Beinahe-Treffer
        return { d, by, hit: d <= tol, near: d > tol && dOuter <= nm };
    };
    const reach = al.reach ?? 5;
    const rows = [], edgeLog = [];
    for (const el of els) {
        for (const axis of ['x', 'y']) {
            const E = el[axis];
            const keys = Object.keys(E);
            if (!keys.length) continue;
            if (axis === 'y') {
                const [t0, b0] = el.range;
                const beside = els.some(o => o.id !== el.id && Math.min(b0, o.range[1]) - Math.max(t0, o.range[0]) > 0.5);
                const nearTA = t0 - ta.top < reach || ta.bottom - b0 < reach;
                if (!beside && !nearTA) continue;
            }
            const st = keys.map(k => ({ k, ...status(axis, E[k], el), label: E[k].label, v: E[k].vals[0] ?? E[k].frame[0] }));
            const hit = st.some(s => s.hit), near = st.some(s => s.near);
            rows.push({ id: el.id, axis, hit, near });
            for (const s of st) edgeLog.push({ name: `${el.id}.${s.label}`, axis, v: s.v, d: s.d, by: s.by, hit: s.hit, near: s.near, primary: E[s.k].primary !== false });
        }
    }
    // vertikale Fluchtlinien: Cluster der bündigen oder getroffenen x-Kanten außerhalb des Satzspiegelrands
    const xs = edgeLog.filter(e => e.axis === 'x' && (e.primary || e.hit)).map(e => e.v).filter(v => !taLines.x.some(t => Math.abs(t - v) <= tol)).sort((a, b) => a - b);
    let k = 0;
    for (let i = 0; i < xs.length; i++) if (!i || xs[i] - xs[i - 1] > tol) k++;
    const nX = els.filter(el => Object.keys(el.x).length).length;
    const calm = nX ? clamp01(1 - Math.max(0, k - 1) / nX) : 1;

    const part = axis => { const r = rows.filter(x => x.axis === axis); return r.length ? r.filter(x => x.hit).length / r.length : null; };
    const fx = part('x'), fy = part('y');
    const nearFrac = rows.length ? rows.filter(r => r.near).length / rows.length : 0;
    const pw = { x: 0.45, y: 0.25, lines: 0.3, ...(al.parts || {}) };
    let acc = pw.lines * calm, ws = pw.lines;
    if (fx !== null) { acc += pw.x * fx; ws += pw.x; }
    if (fy !== null) { acc += pw.y * fy; ws += pw.y; }
    const base = clamp01(acc / ws - al.nearMissPenalty * nearFrac);

    const wishRes = [];
    for (const w of al.wishes || []) {
        const A = anchorValues(P, w.a), B = [].concat(w.b).flatMap(r => anchorValues(P, r));
        if (!A.length || !B.length) continue;
        let d = Infinity;
        for (const a of A) for (const b of B) if (a.id !== b.id) d = Math.min(d, Math.abs(a.v - b.v));
        if (!Number.isFinite(d)) continue;
        const t0 = w.tol ?? tol;
        const s = d <= t0 ? 1 : clamp01(1 - (d - t0) / (al.wishFalloff || 2));
        wishRes.push({ wish: `${w.a} = ${[].concat(w.b).join('|')}`, d: rd(d, 2), s, weight: w.weight ?? 1 });
    }
    let v = base;
    if (wishRes.length && al.wishWeight > 0) {
        const wsum = wishRes.reduce((s, x) => s + x.weight, 0);
        const wv = wsum ? wishRes.reduce((s, x) => s + x.s * x.weight, 0) / wsum : 0;
        v = (1 - al.wishWeight) * base + al.wishWeight * wv;
    }
    if (detail) {
        const lines = {};
        for (const axis of ['x', 'y']) {
            const hits = edgeLog.filter(e => e.axis === axis && e.hit).sort((a, b) => a.v - b.v);
            const groups = [];
            for (const e of hits) {
                const g = groups[groups.length - 1];
                if (g && e.v - g.v0 <= tol) { g.vs.push(e.v); g.names.add(e.name).add(e.by); } else groups.push({ v0: e.v, vs: [e.v], names: new Set([e.name, e.by]) });
            }
            lines[axis] = groups.map(g => [rd(mean(g.vs), 2), [...g.names].join(' ')]);
        }
        detail.alignment = {
            lines,
            unanchored: edgeLog.filter(e => !e.hit).map(e => `${e.name}@${rd(e.v, 2)}${e.near ? `~${rd(e.d, 2)}` : ''}`),
            verticalLines: k,
            wishes: wishRes.map(({ wish, d }) => [wish, d]),
        };
    }
    const pct = x => (x === null ? '–' : `${rd(x * 100, 0)} %`);
    const note = `x ${pct(fx)}, y ${pct(fy)} on lines, ${rows.filter(r => r.near).length} near-miss, ${k} extra vertical line(s)${wishRes.length ? `, wishes ${wishRes.map(w => `${w.s >= 0.99 ? '✓' : rd(w.d, 1)}`).join('/')}` : ''}`;
    return { v, note };
}

function moduleMm(P, key) {
    if (typeof key === 'number') return key;
    return P.fmt.modules?.[key] ?? Math.min(...P.fmt.margins) / 2;
}

function blocksOf(P) {
    return [...P.texts.filter(t => t.vis.length), ...P.images.filter(im => (im.frameVisible ? im.visible : im.motif.length))];
}

/** S2 Abstands-Rhythmus: Lücken benachbarter Blöcke als Vielfache des Moduls, gleiche Beziehungen gleich. */
function scoreSpacing(P, sc, gaps, detail) {
    const mod = moduleMm(P, sc.spacing.module);
    const rel = gaps.filter(g => g.axis !== 'd' && g.axis !== 'o' && g.gap > 0.05 && g.gap <= sc.spacing.maxModules * mod);
    if (!rel.length) return { v: null, note: 'no adjacent gaps' };
    const fit = rel.map(g => {
        const k = Math.max(1, Math.round(g.gap / mod));
        return 1 - Math.min(1, Math.abs(g.gap - k * mod) / (mod / 2));
    });
    const classes = {};
    for (const g of rel) {
        const key = `${[g.a.kind, g.b.kind].sort().join('-')}:${g.axis}`;
        (classes[key] ||= []).push(g.gap);
    }
    const eq = Object.values(classes).filter(a => a.length > 1).map(a => 1 - Math.min(1, std(a) / mean(a)));
    const f = mean(fit);
    const v = eq.length ? (1 - sc.spacing.equalityWeight) * f + sc.spacing.equalityWeight * mean(eq) : f;
    if (detail) detail.gaps = gaps.map(g => [`${g.a.id}-${g.b.id}`, g.axis, rd(g.gap, 2), rectArr(g.rect)]);
    return { v, note: `module ${rd(mod, 2)} mm, ${rel.length} gaps ${rel.map(g => rd(g.gap, 1)).join('/')}` };
}

/**
 * S3 Gruppierung (Gesetz der Nähe): je Text mit readingOrder das Verhältnis
 * Abstand zum Motiv / Abstand zum nächsten Text der Gruppe; ≥ targetRatio = 1,
 * ≤ minRatio = 0, Mittel über die Texte. Nächster statt lesefolge-benachbarter
 * Text, weil die Reihenfolge schon S9 bewertet.
 */
function scoreGrouping(P, sc, cfg, detail) {
    const ro = P.texts.filter(t => t.vis.length && Number.isFinite(cfg.roles?.[t.role]?.readingOrder));
    const main = mainImage(P);
    if (ro.length < 2) return { v: null, note: 'fewer than 2 texts with readingOrder' };
    if (!main) return { v: null, note: 'no image motif' };
    const { targetRatio: hi, minRatio: lo } = sc.grouping;
    const parts = [], notes = [], geo = [];
    for (const t of ro) {
        const nt = ro.filter(o => o !== t).map(o => blockDistance(t, o)).sort((a, b) => a.d - b.d)[0];
        const nm = blockDistance(t, main);
        const dt = nt.d, dm = nm.d;
        geo.push({ id: t.id, role: t.role, motif: [rd(dm, 2), ...nearestSegment(nm.a, nm.b)], text: [rd(dt, 2), ...nearestSegment(nt.a, nt.b)] });
        const r = dm <= 0.01 ? 0 : dt > 0.01 ? dm / dt : Infinity;
        parts.push(r >= hi ? 1 : r <= lo ? 0 : (r - lo) / (hi - lo));
        notes.push(`${t.role} ${rd(dm, 1)}/${rd(dt, 1)}`);
    }
    if (detail) detail.grouping = geo;
    return { v: mean(parts), note: `motif/text distance mm: ${notes.join(', ')}` };
}

function mainImage(P) {
    const imgs = P.images.filter(im => (im.role === 'image') && im.motifArea > 0);
    return imgs.sort((a, b) => b.motifArea - a.motifArea)[0] || null;
}

/** Optisches Gewicht und Schwerpunkt je Element (für S4/S5). */
function weights(P, sc) {
    const h = sc.hierarchy;
    const out = [];
    for (const t of P.texts) {
        if (!t.vis.length) continue;
        const st = t.style;
        const ink = typeof st.ink === 'number' ? st.ink : 1;
        const accent = typeof st.accent === 'number' ? st.accent : 0;
        const bold = BOLD.test(String(st.fontStyle || '')) ? h.boldFactor : 1;
        const sizeF = st.size ? (st.size / h.sizeRef) ** h.sizeExponent : 1;
        let a = 0, sx = 0, sy = 0;
        for (const l of t.vis) { const A = area(l.rect), c = center(l.rect); a += A; sx += c[0] * A; sy += c[1] * A; }
        const w = a * h.textCoverage * ink * bold * sizeF * (1 + (h.accentFactor - 1) * accent);
        out.push({ id: t.id, role: t.role, w, c: a ? [sx / a, sy / a] : center(t.block) });
    }
    for (const im of P.images) {
        if (!im.motifArea) continue;
        const ink = typeof im.ink === 'number' ? im.ink : h.imageInk;
        out.push({ id: im.id, role: im.role, w: im.motifArea * ink, c: im.motifCenter });
    }
    return out;
}

function ranks(arr) {
    const idx = arr.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
    const r = new Array(arr.length);
    for (let i = 0; i < idx.length;) {
        let j = i;
        while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
        for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
        i = j + 1;
    }
    return r;
}

/** Spearman-Rangkorrelation; null bei konstanter Reihe. */
export function spearman(x, y) {
    const rx = ranks(x), ry = ranks(y);
    const mx = mean(rx), my = mean(ry);
    let num = 0, dx = 0, dy = 0;
    for (let i = 0; i < rx.length; i++) { num += (rx[i] - mx) * (ry[i] - my); dx += (rx[i] - mx) ** 2; dy += (ry[i] - my) ** 2; }
    return dx && dy ? num / Math.sqrt(dx * dy) : null;
}

/** S4 Hierarchie: optisches Gewicht soll der Rangfolge (rank 1 = wichtigstes) folgen. */
function scoreHierarchy(W, cfg, detail) {
    const ranked = W.filter(e => Number.isFinite(cfg.roles?.[e.role]?.rank));
    if (ranked.length < 2) return { v: null, note: 'fewer than 2 ranked elements' };
    const rho = spearman(ranked.map(e => -cfg.roles[e.role].rank), ranked.map(e => e.w));
    if (rho === null) return { v: null, note: 'ranks or weights constant' };
    const order = [...ranked].sort((a, b) => b.w - a.w).map(e => e.role);
    if (detail) detail.weights = Object.fromEntries(ranked.map(e => [`${e.role}#${e.id}`, rd(e.w, 1)]));
    return { v: (rho + 1) / 2, note: `ρ ${rd(rho, 2)}, by weight: ${order.join(' > ')}` };
}

/**
 * S5 Balance: Gewichtsverteilung links/rechts und oben/unten als gewichteter
 * Schwerpunkt (Momentengleichgewicht um center). Abweichung je Achse relativ
 * zu maxDistance [x, y], elliptisch kombiniert; vertikal toleranter.
 */
function scoreBalance(P, W, sc, detail) {
    const tot = W.reduce((s, e) => s + e.w, 0);
    if (!tot) return { v: null, note: 'no weighted elements' };
    const cx = W.reduce((s, e) => s + e.c[0] * e.w, 0) / tot, cy = W.reduce((s, e) => s + e.c[1] * e.w, 0) / tot;
    const pg = P.page, Wd = pg.right - pg.left, H = pg.bottom - pg.top;
    const tx = pg.left + sc.balance.center[0] * Wd, ty = pg.top + sc.balance.center[1] * H;
    const [mx, my] = sc.balance.maxDistance;
    const d = Math.hypot((cx - tx) / Wd / mx, (cy - ty) / H / my);
    if (detail) detail.centroid = { at: [rd(cx, 1), rd(cy, 1)], target: [rd(tx, 1), rd(ty, 1)] };
    return { v: clamp01(1 - d), note: `centroid ${rd((cx - pg.left) / Wd * 100, 0)} %/${rd((cy - pg.top) / H * 100, 0)} %` };
}

/** Größtes freies Rechteck auf einem Raster (Histogramm-Verfahren). */
function largestFree(free, rows, cols) {
    const hgt = new Array(cols).fill(0);
    let best = null;
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) hgt[c] = free[r * cols + c] ? hgt[c] + 1 : 0;
        const st = [];
        for (let c = 0; c <= cols; c++) {
            const h = c < cols ? hgt[c] : 0;
            let start = c;
            while (st.length && st[st.length - 1].h >= h) {
                const top = st.pop();
                const a = top.h * (c - top.start);
                if (top.h && (!best || a > best.a)) best = { a, r0: r - top.h + 1, r1: r, c0: top.start, c1: c - 1 };
                start = top.start;
            }
            st.push({ h, start });
        }
    }
    return best;
}

/** S6 Weißraum: eingeklemmte Lücken (0 < g < Modul) und ein dominantes leeres Loch im Satzspiegel. */
function scoreWhitespace(P, sc, gaps, blocks, detail) {
    const ws = sc.whitespace;
    const mod = moduleMm(P, ws.module);
    let pinch = 1;
    const pinched = [];
    for (const g of gaps) {
        if (g.gap > 0.05 && g.gap < mod - 0.05) { pinch *= 1 - 0.5 * (mod - g.gap) / mod; pinched.push(rd(g.gap, 1)); }
    }
    const ta = P.typeArea, step = ws.gridMm;
    const cols = Math.max(1, Math.round((ta.right - ta.left) / step)), rows = Math.max(1, Math.round((ta.bottom - ta.top) / step));
    const cw = (ta.right - ta.left) / cols, ch = (ta.bottom - ta.top) / rows;
    const free = new Uint8Array(rows * cols).fill(1);
    const parts = blocks.flatMap(partsOf);
    for (const r of parts) {
        const c0 = Math.max(0, Math.floor((r.left - ta.left) / cw + 1e-6)), c1 = Math.min(cols - 1, Math.ceil((r.right - ta.left) / cw - 1e-6) - 1);
        const r0 = Math.max(0, Math.floor((r.top - ta.top) / ch + 1e-6)), r1 = Math.min(rows - 1, Math.ceil((r.bottom - ta.top) / ch - 1e-6) - 1);
        for (let y = r0; y <= r1; y++) for (let x = c0; x <= c1; x++) free[y * cols + x] = 0;
    }
    const best = largestFree(free, rows, cols);
    const frac = best ? best.a / (rows * cols) : 0;
    const hole = 1 - clamp01((frac - ws.holeMax) / (ws.holeSoft || ws.holeMax));
    if (detail && best) detail.hole = { bounds: [ta.top + best.r0 * ch, ta.left + best.c0 * cw, ta.top + (best.r1 + 1) * ch, ta.left + (best.c1 + 1) * cw].map(v => rd(v, 1)), share: rd(frac, 2) };
    const v = (1 - ws.holeWeight) * pinch + ws.holeWeight * hole;
    return { v, note: `${pinched.length ? `pinched ${pinched.join('/')} mm` : 'no pinched gaps'}, largest hole ${rd(frac * 100, 0)} %` };
}

/** S7 Bildanteil: sichtbare Motivfläche / Satzspiegelfläche; 0 bei zero, linear steigend bis range[0], über range[1] weich fallend. */
function scoreImageShare(P, sc) {
    const imgs = P.images.filter(im => sc.imageShare.roles.includes(im.role));
    if (!imgs.length) return { v: null, note: 'no image' };
    if (imgs.every(im => !(im.motifRects || []).length)) return { v: null, note: 'no motif mask' };
    const share = imgs.reduce((s, im) => s + im.motifArea, 0) / area(P.typeArea);
    const { zero, soft } = sc.imageShare, [lo, hi] = sc.imageShare.range;
    const v = share < lo ? clamp01((share - zero) / (lo - zero)) : share > hi ? clamp01(1 - (share - hi) / soft) : 1;
    return { v, note: `motif ${rd(share * 100, 0)} % of type area` };
}

/** S8 Typografie: Flatter, Trennungen, kurze letzte Zeile, Headline-Balance, Zeichen pro Zeile. */
function scoreTypography(P, sc, cfg) {
    const ty = sc.typography;
    const parts = [], notes = [];
    for (const t of P.texts) {
        if (!t.vis.length) continue;
        const allow = cfg.roles?.[t.role]?.allow || {};
        const paras = [];
        let cur = [];
        t.lines.forEach((l, k) => {
            if (String(l.text ?? '').trim() !== '') cur.push(l);
            if (l.paragraphEnd || k === t.lines.length - 1) { if (cur.length) paras.push(cur); cur = []; }
        });
        if (t.role === 'headline' && t.vis.length > 1) {
            const ws = t.vis.map(l => l.width);
            const ratio = Math.min(...ws) / Math.max(...ws);
            const [lo, hi] = ty.headlineBalance;
            parts.push(clamp01((ratio - lo) / (hi - lo)));
            if (ratio < hi) notes.push(`headline lines ${rd(ratio, 2)}`);
            continue;
        }
        if (!allow.reflow) continue;
        for (const p of paras) {
            if (p.length < 2) continue;
            const last = p[p.length - 1];
            const maxW = Math.max(...p.map(l => l.width));
            const rel = last.width / maxW;
            const single = !/\s/.test(String(last.text).trim());
            const s = rel < ty.shortLastLine ? 0 : single ? 0.5 : 1;
            parts.push(s);
            if (s < 1) notes.push(`short last line ${rd(rel, 2)}${single ? ' (1 word)' : ''}`);
            const body = p.slice(0, -1).map(l => l.width);
            if (body.length >= 2) {
                const rag = std(body) / maxW;
                parts.push(1 - clamp01(rag / ty.ragMax));
                if (rag > ty.ragMax / 2) notes.push(`rag ${rd(rag, 2)}`);
            }
        }
        const nh = t.lines.filter(l => l.hyphenated).length;
        if (t.vis.length > 1) {
            let pen = nh * ty.hyphenPenalty;
            t.lines.forEach((l, k) => { if (l.hyphenated && t.lines[k + 1]?.hyphenated) pen += ty.hyphenPenalty; });
            parts.push(clamp01(1 - pen));
            if (nh) notes.push(`${nh} hyphen(s)`);
        }
        // Zeichen pro Zeile nur bei Umbruch: eine einzelne kurze Zeile („je 1 kg“) ist kein zu schmaler Satz
        if (ty.bodyRoles.includes(t.role) && t.vis.length > 1) {
            const ls = t.vis.slice(0, -1);
            const cpl = mean(ls.map(l => String(l.text).trim().length));
            const [lo, hi] = ty.charsPerLine;
            parts.push(cpl < lo ? clamp01(1 - (lo - cpl) / ty.charsSoft) : cpl > hi ? clamp01(1 - (cpl - hi) / ty.charsSoft) : 1);
            notes.push(`${rd(cpl, 0)} chars/line`);
        }
    }
    if (!parts.length) return { v: null, note: 'no multi-line text' };
    return { v: mean(parts), note: notes.join(', ') };
}

/**
 * S9 Lesefluss: Z-Muster (Zeilen nach Überlappung, dann links→rechts) gegen
 * readingOrder. Paare, die laut readingOrderFlexible tauschen dürfen, zählen nicht.
 */
function scoreReadingFlow(P, sc, cfg, detail) {
    const ro = P.texts.filter(t => t.vis.length && Number.isFinite(cfg.roles?.[t.role]?.readingOrder));
    if (ro.length < 2) return { v: null, note: 'fewer than 2 texts with readingOrder' };
    if (detail) {
        // tatsächliche Lesefolge im Z-Muster
        const z = [...ro].sort((a, b) => (zBefore(a.block, b.block, sc.readingFlow.rowOverlap) ? -1 : 1));
        detail.reading = z.map(t => ({ id: t.id, role: t.role, order: cfg.roles[t.role].readingOrder, at: center(t.block).map(v => rd(v, 2)) }));
    }
    const before = (a, b) => zBefore(a.block, b.block, sc.readingFlow.rowOverlap);
    let pairs = 0, inv = 0;
    const bad = [];
    for (let i = 0; i < ro.length; i++) for (let j = 0; j < ro.length; j++) {
        if (i === j) continue;
        const a = ro[i], b = ro[j];
        if (orderFlexible(cfg.roles, a.role, b.role)) continue;
        if (!(cfg.roles[a.role].readingOrder < cfg.roles[b.role].readingOrder)) continue;
        pairs++;
        if (!before(a, b)) { inv++; bad.push(`${b.role} before ${a.role}`); }
    }
    if (!pairs) return { v: null, note: 'readingOrder not distinct' };
    return { v: 1 - inv / pairs, note: inv ? bad.join(', ') : 'Z order matches' };
}

/** S10 Blickrichtung: Motivrichtung zeigt zum Text-Schwerpunkt (1) oder davon weg (0). */
function scoreGaze(P, sc, detail) {
    const im = mainImage(P);
    if (!im) return { v: null, note: 'no image motif' };
    const d = im.features?.direction;
    if (!d) return { v: null, note: 'no image features' };
    if (d.dir === 'none' || !(d.confidence >= sc.gaze.minConfidence) || typeof d.angle !== 'number') return { v: 0.5, note: `direction ${d.dir} ${d.confidence ?? 0} (low confidence, neutral)` };
    let a = 0, sx = 0, sy = 0;
    for (const t of P.texts) for (const l of t.vis) { const A = area(l.rect), c = center(l.rect); a += A; sx += c[0] * A; sy += c[1] * A; }
    if (!a) return { v: null, note: 'no text' };
    const origin = im.features?.centroid?.page || im.motifCenter;
    const tx = sx / a - origin[0], ty = sy / a - origin[1];
    const len = Math.hypot(tx, ty);
    if (len < 1e-6) return { v: 0.5, note: 'text centroid on motif centroid' };
    const rad = d.angle * Math.PI / 180;
    const cos = (Math.cos(rad) * tx - Math.sin(rad) * ty) / len;
    const k = clamp01(d.confidence / sc.gaze.fullConfidence);
    if (detail) detail.gaze = { from: origin.map(v => rd(v, 2)), angle: d.angle, dir: d.dir, confidence: d.confidence, text: [rd(sx / a, 2), rd(sy / a, 2)], cos: rd(cos, 2) };
    return { v: 0.5 + 0.5 * cos * k, note: `motif looks ${d.dir} (${d.confidence}), cos to text ${rd(cos, 2)}` };
}

/**
 * S11 Randbindung: Elemente hängen an den Satzspiegelrändern, statt zu schweben.
 * sides = Anteil der vier Satzspiegelseiten, an denen ein Element anliegt oder darüber hinausragt
 * (Text: Zeilenboxen, unten die letzte Grundlinie; Bild: sichtbares Motiv bzw. sichtbarer Rahmen; Logo: Tintenbox).
 * hang = je Rolle aus edges.hang (Standard Lead-Rolle): Abstand der obersten Zeilenbox zur Satzspiegeloberkante bzw.,
 * wenn in ihrer Spalte etwas darüber steht, zu dessen Unterkante abzüglich aboveGap; 1 bis tolerance, 0 bei falloff.
 */
function scoreEdges(P, sc, cfg, detail) {
    const E = sc.edges, ta = P.typeArea, tol = E.tolerance;
    const boxes = [];
    for (const t of P.texts) if (t.vis.length) boxes.push({ id: t.id, role: t.role, kind: 'text', b: textBox(t.vis) });
    for (const im of P.images) {
        const b = sc.rules.H13?.roles?.includes(im.role) || !im.frameVisible ? im.motifBox || im.visible : im.visible;
        if (b) boxes.push({ id: im.id, role: im.role, kind: 'image', b });
    }
    if (!boxes.length) return { v: null, note: 'no elements' };
    const touch = {
        top: boxes.find(x => x.b.top <= ta.top + tol), left: boxes.find(x => x.b.left <= ta.left + tol),
        bottom: boxes.find(x => x.b.bottom >= ta.bottom - tol), right: boxes.find(x => x.b.right >= ta.right - tol),
    };
    const sides = Object.values(touch).filter(Boolean).length / 4;
    const roles = E.hang ?? [leadRole(cfg.roles)].filter(Boolean);
    const hang = [];
    const gapMax = moduleMm(P, E.aboveGap);
    for (const x of boxes.filter(x => x.kind === 'text' && roles.includes(x.role))) {
        // nächstes Element darüber in derselben Spalte: dort hängt der Text mit höchstens aboveGap Abstand, sonst am Satzspiegel
        const above = boxes.filter(o => o !== x && o.b.bottom <= x.b.top + 0.5 && Math.min(o.b.right, x.b.right) - Math.max(o.b.left, x.b.left) > 0.5);
        const ref = above.length ? Math.max(...above.map(o => o.b.bottom)) : ta.top;
        const d = Math.max(0, x.b.top - ref - (above.length ? gapMax : 0));
        hang.push({ id: x.id, role: x.role, d: rd(d, 2), s: d <= tol ? 1 : clamp01(1 - (d - tol) / E.falloff), at: rd((x.b.left + x.b.right) / 2, 2), top: rd(x.b.top, 2), from: rd(ref, 2), by: above.length ? above.find(o => o.b.bottom === ref).id : 'typeArea' });
    }
    const hv = hang.length ? mean(hang.map(h => h.s)) : null;
    const v = hv === null ? sides : (1 - E.hangWeight) * sides + E.hangWeight * hv;
    if (detail) detail.edges = { sides: Object.fromEntries(Object.entries(touch).map(([k, x]) => [k, x ? x.id : null])), hang };
    const free = Object.keys(touch).filter(k => !touch[k]);
    return { v, note: `${Object.keys(touch).length - free.length}/4 sides${free.length ? ` (free: ${free.join(', ')})` : ''}${hang.map(h => `, ${h.role} ${h.d} mm ${h.by === 'typeArea' ? 'below top' : 'too far below element'}`).join('')}` };
}

/** Skriptlabel-Schlüssel, unter dem Duplikate (artwork_apply) die id ihres Quell-Objekts tragen. */
export const SOURCE_LABEL = 'artworkSource';

/**
 * Paarung Objekt → Original auf der Quell-Ebene für H4: Quell-Objekt per
 * Skriptlabel (item.src), Objekt selbst auf der Quell-Ebene, gleicher
 * Textinhalt (eindeutig), zuletzt gleiche Rolle (eindeutig, nie 'unknown').
 * @param {Array<{id:number, role:string, src?:number, style?:object, props:{layer:string, kind:string, content?:string}}>} items
 * @param {string} source Name der Quell-Ebene
 * @returns {(item:object) => object|null} Quell-Objekt oder null
 */
export function originalPairing(items, source) {
    const src = items.filter(it => it.props.layer === source && it.props.kind === 'text' && it.style);
    const byId = new Map(src.map(it => [it.id, it]));
    const unique = key => {
        const m = new Map();
        for (const it of src) { const k = key(it); m.set(k, m.has(k) ? null : it); }
        return m;
    };
    const norm = it => String(it.props.content ?? '').replace(/\s+/g, ' ').trim();
    const byContent = unique(norm), byRole = unique(it => it.role);
    return it => byId.get(it.src) || byId.get(it.id) || (norm(it) && byContent.get(norm(it))) || (it.role !== 'unknown' && byRole.get(it.role)) || null;
}

// ------------------------------------------------------------------ Spielraum der harten Regeln (detail)

const rectArr = r => (r ? [r.top, r.left, r.bottom, r.right].map(v => rd(v, 2)) : null);

/** Kürzeste Verbindung zweier Rechtecke als [[xa, ya], [xb, yb]] (bei Überlappung einer Achse deren Mitte). */
function nearestSegment(a, b) {
    const ax = (lo1, hi1, lo2, hi2) => (hi1 <= lo2 ? [hi1, lo2] : hi2 <= lo1 ? [lo1, hi2] : [(Math.max(lo1, lo2) + Math.min(hi1, hi2)) / 2, (Math.max(lo1, lo2) + Math.min(hi1, hi2)) / 2]);
    const [x1, x2] = ax(a.left, a.right, b.left, b.right), [y1, y2] = ax(a.top, a.bottom, b.top, b.bottom);
    return [[rd(x1, 2), rd(y1, 2)], [rd(x2, 2), rd(y2, 2)]];
}

/** Kanten des Satzspiegels, die ein Rechteck näher als lim berührt, als Strecken entlang der Satzspiegelkante. */
function touchedEdges(r, ta, lim) {
    const s = [];
    if (r.top - ta.top <= lim) s.push({ t: 'seg', side: 'top', a: [rd(r.left, 2), rd(ta.top, 2)], b: [rd(r.right, 2), rd(ta.top, 2)], d: rd(r.top - ta.top, 2) });
    if (r.left - ta.left <= lim) s.push({ t: 'seg', side: 'left', a: [rd(ta.left, 2), rd(r.top, 2)], b: [rd(ta.left, 2), rd(r.bottom, 2)], d: rd(r.left - ta.left, 2) });
    if (ta.bottom - r.bottom <= lim) s.push({ t: 'seg', side: 'bottom', a: [rd(r.left, 2), rd(ta.bottom, 2)], b: [rd(r.right, 2), rd(ta.bottom, 2)], d: rd(ta.bottom - r.bottom, 2) });
    if (ta.right - r.right <= lim) s.push({ t: 'seg', side: 'right', a: [rd(ta.right, 2), rd(r.top, 2)], b: [rd(ta.right, 2), rd(r.bottom, 2)], d: rd(ta.right - r.right, 2) });
    return s;
}

const STATE_RANK = { off: -1, na: 0, ok: 1, bind: 2, violated: 3 };
const worst = states => states.reduce((a, b) => (STATE_RANK[b] > STATE_RANK[a] ? b : a), 'na');

/**
 * Spielraum je harter Regel: Messwert gegen Grenzwert und Zustand
 * violated | bind (Grenze erreicht oder näher als scoring.margins, die Regel hat
 * das Layout begrenzt) | ok (mit Reserve) | na (trifft nicht zu) | off (abgeschaltet).
 * items: je Element; geo: Formen in Seiten-mm ({t:'rect', b} | {t:'seg', a, b}), wo die Regel greift.
 */
function ruleMargins(P, scene, sc, violations) {
    const cfg = scene.config || {};
    const R = sc.rules, M = sc.margins, ta = P.typeArea;
    const bad = new Set(violations.map(v => v.rule));
    const main = mainImage(P);
    const out = {};
    const set = (rule, o) => {
        if (R[rule]?.enabled === false) { out[rule] = { state: 'off' }; return; }
        const r = { ...o, state: bad.has(rule) ? 'violated' : o.state };
        for (const k of ['value', 'limit']) if (typeof r[k] === 'number') r[k] = rd(r[k], 2);
        out[rule] = r;
    };
    const texts = P.texts.filter(t => t.vis.length);

    // H1 Übersatz
    set('H1', texts.length || P.texts.length
        ? { state: 'ok', unit: 'chars', value: Math.max(0, ...P.texts.map(t => t.overset || 0)), limit: 0, geo: P.texts.filter(t => t.overset > 0).map(t => ({ t: 'rect', b: t.frame })) }
        : { state: 'na' });

    // H2 Zeilenboxen im Satzspiegel (unten letzte Grundlinie): kleinster Abstand zur Satzspiegelkante, berührte Kanten
    {
        const items = texts.map(t => {
            const u = textBox(t.vis);
            const d = Math.min(u.top - ta.top, u.left - ta.left, ta.bottom - u.bottom, ta.right - u.right);
            return { id: t.id, role: t.role, value: rd(d, 2), edges: touchedEdges(u, ta, M.mm) };
        });
        const geo = items.flatMap(i => i.edges);
        set('H2', items.length ? { state: geo.length ? 'bind' : 'ok', unit: 'mm', value: Math.min(...items.map(i => i.value)), limit: 0, items: items.map(({ edges, ...i }) => ({ ...i, sides: edges.map(e => e.side) })), geo } : { state: 'na' });
    }

    // H3 keepTogether einzeilig
    {
        const kt = texts.filter(t => cfg.roles?.[t.role]?.allow?.keepTogether);
        set('H3', kt.length ? { state: 'ok', unit: 'lines', value: Math.max(...kt.map(t => t.vis.length)), limit: 1, ids: kt.map(t => t.id), geo: kt.map(t => ({ t: 'rect', b: rectArr(t.block) })) } : { state: 'na' });
    }

    // H4 Stiländerung relativ zur Erlaubnis (nur Rollen mit erlaubter Größen-/Zeilenabstandsänderung)
    {
        const items = [];
        for (const t of texts) {
            const o = t.original, allow = cfg.roles?.[t.role]?.allow || {};
            if (!o) continue;
            const ch = {};
            let use = 0;
            let lim = 0;
            for (const [k, f] of [['size', allow.pointSize], ['leading', allow.leading]]) {
                const [lo, hi] = fracRange(f);
                if ((!lo && !hi) || typeof t.style[k] !== 'number' || typeof o[k] !== 'number' || !o[k]) continue;
                if (k === 'leading' && !(lo || hi) && propLeading(t.style, o)) continue;
                const d = t.style[k] / o[k] - 1, f1 = d < 0 ? -lo : hi;
                ch[k] = rd(d * 100, 1);
                use = Math.max(use, f1 > 0 ? Math.abs(d) / f1 : (Math.abs(d) > 1e-6 ? 2 : 0));
                lim = Math.max(lim, hi * 100, -lo * 100);
            }
            if (!Object.keys(ch).length) continue;
            items.push({ id: t.id, role: t.role, change: ch, value: ch.size ?? ch.leading, limit: lim, use: rd(use, 2), state: use >= M.ratio ? 'bind' : 'ok', geo: { t: 'rect', b: rectArr(t.block) } });
        }
        set('H4', items.length ? { state: worst(items.map(i => i.state)), unit: '%', value: items[0].value, limit: items[0].limit, items: items.map(({ geo, ...i }) => i), geo: items.map(i => i.geo) } : { state: 'na' });
    }

    // H5 effektive Auflösung
    {
        const items = P.images.filter(im => Array.isArray(im.effPpi)).map(im => {
            const min = cfg.roles?.[im.role]?.allow?.minPpi ?? cfg.minPpi ?? 200, eff = Math.min(...im.effPpi);
            return { id: im.id, role: im.role, value: Math.round(eff), limit: min, state: eff < min * M.ppi ? 'bind' : 'ok', geo: { t: 'rect', b: rectArr(im.frameRect) } };
        });
        const lead = [...items].sort((a, b) => a.value / a.limit - b.value / b.limit)[0];
        set('H5', items.length ? { state: worst(items.map(i => i.state)), unit: 'ppi', value: lead.value, limit: lead.limit, items: items.map(({ geo, ...i }) => i), geo: items.filter(i => i.state !== 'ok').map(i => i.geo) } : { state: 'na' });
    }

    // H6 sichtbare Bildkanten: im Anschnitt (bleed) oder am Satzspiegel (margin)
    {
        const pg = P.page, m = P.fmt.margins, bb = boundsToRect(P.fmt.imageBleedBox), gap = R.H6.motifGap ?? 1, tol = R.H6.tolerance ?? 0.1;
        const bleed = [pg.top - bb.top, pg.left - bb.left, bb.bottom - pg.bottom, bb.right - pg.right];
        const items = [], geo = [];
        for (const im of P.images) {
            if ((R.H13?.roles ?? ['logo']).includes(im.role)) continue;
            const ib = boundsToRect(im.imageBounds || im.frame), vis = intersectRect(im.frameRect, ib);
            if (!vis) continue;
            const seen = seenEdges(im, vis, pg, gap);
            const d = [vis.top - pg.top, vis.left - pg.left, pg.bottom - vis.bottom, pg.right - vis.right];
            const allow = overhangAllow(vis, sc.imageOverhang);
            const sides = {};
            ['top', 'left', 'bottom', 'right'].forEach((s, k) => {
                if (!seen[s]) return;
                // short = Blitzer (weder Satzspiegel, erlaubter Überstand noch Anschnitt)
                sides[s] = d[k] <= -bleed[k] + tol ? 'bleed' : d[k] < m[k] - allow[k] - tol ? 'short' : d[k] < m[k] - tol ? 'overhang' : d[k] - m[k] <= M.mm ? 'margin' : 'inside';
                if (sides[s] === 'inside') return;
                const cv = intersectRect(vis, bb) || vis;
                const c = { top: [[cv.left, cv.top], [cv.right, cv.top]], left: [[cv.left, cv.top], [cv.left, cv.bottom]], bottom: [[cv.left, cv.bottom], [cv.right, cv.bottom]], right: [[cv.right, cv.top], [cv.right, cv.bottom]] }[s];
                geo.push({ t: 'seg', side: s, kind: sides[s], a: c[0].map(v => rd(v, 2)), b: c[1].map(v => rd(v, 2)) });
            });
            const sv = Object.values(sides);
            if (sv.length) items.push({ id: im.id, role: im.role, sides, state: sv.includes('short') ? 'violated' : sv.some(x => x !== 'inside') ? 'bind' : 'ok' });
        }
        set('H6', items.length ? { state: worst(items.map(i => i.state)), unit: null, items, geo, bleed: rd(Math.min(...bleed), 2) } : { state: 'na' });
    }

    // H7 safeCrop: kleinster Abstand des Bildkerns zur sichtbaren Bildkante, nur wenn das Motiv angeschnitten ist
    {
        const items = [];
        for (const im of P.images) {
            const s0 = im.features?.safeCrop?.min?.page, vis = im.visible;
            if (!s0 || !vis || im.role !== 'image') continue;
            const need = boundsToRect(s0);
            const d = Math.min(need.top - vis.top, need.left - vis.left, vis.bottom - need.bottom, vis.right - need.right);
            const cut = im.motifShare != null && im.motifShare < 0.999;
            items.push({ id: im.id, role: im.role, value: rd(d, 2), cut, state: !cut ? 'na' : d <= M.mm ? 'bind' : 'ok', geo: [{ t: 'rect', b: rectArr(need), kind: 'safeCrop' }, { t: 'rect', b: rectArr(vis), kind: 'visible' }] });
        }
        set('H7', items.length ? { state: worst(items.map(i => i.state)), unit: 'mm', value: Math.min(...items.map(i => i.value)), limit: 0, items: items.map(({ geo, ...i }) => i), geo: items.filter(i => i.state !== 'na').flatMap(i => i.geo) } : { state: 'na' });
    }

    // H8 Zeile ↔ Motiv
    {
        const minGap = R.H8.minGap ?? 0;
        let best = null;
        if (main) for (const t of texts) for (const l of t.vis) for (const r of main.motif) {
            const d = rectDistance(l.rect, r);
            if (!best || d < best.d) best = { d, l, r, t };
        }
        set('H8', best ? { state: best.d - minGap <= M.mm ? 'bind' : 'ok', unit: 'mm', value: best.d, limit: minGap, ids: [best.t.id, main.id], geo: [{ t: 'seg', a: nearestSegment(best.l.rect, best.r)[0], b: nearestSegment(best.l.rect, best.r)[1] }, { t: 'rect', b: rectArr(best.l.rect) }] } : { state: 'na' });
    }

    // H9 Glyphen-Boxen verschiedener Texte
    {
        let best = null;
        for (let i = 0; i < texts.length; i++) for (let j = i + 1; j < texts.length; j++) {
            for (const a of texts[i].vis) for (const b of texts[j].vis) {
                const d = rectDistance(a.glyph, b.glyph);
                if (!best || d < best.d) best = { d, a, b, ids: [texts[i].id, texts[j].id] };
            }
        }
        set('H9', best ? { state: best.d <= M.mm ? 'bind' : 'ok', unit: 'mm', value: best.d, limit: 0, ids: best.ids, geo: [{ t: 'seg', a: nearestSegment(best.a.glyph, best.b.glyph)[0], b: nearestSegment(best.a.glyph, best.b.glyph)[1] }] } : { state: 'na' });
    }

    // H10 Trennungen
    {
        const minF = R.H10.minFragment ?? 3;
        const hy = [];
        for (const t of texts) t.lines.forEach((l, k) => {
            if (!l.hyphenated) return;
            const before = (String(l.text).match(/\p{L}+$/u) || [''])[0].length;
            const after = (String(t.lines[k + 1]?.text ?? '').match(/^\p{L}+/u) || [''])[0].length;
            hy.push({ id: t.id, frag: Math.min(before, after), rect: l.rect });
        });
        set('H10', hy.length ? { state: hy.some(h => h.frag <= minF) ? 'bind' : 'ok', unit: 'chars', value: Math.min(...hy.map(h => h.frag)), limit: minF, count: hy.length, geo: hy.map(h => ({ t: 'rect', b: rectArr(h.rect) })) } : { state: 'na', count: 0 });
    }

    // H11 Headline zuerst
    {
        const lead = leadRole(cfg.roles);
        const L = texts.filter(t => t.role === lead);
        const others = texts.filter(t => t.role !== lead && Number.isFinite(cfg.roles?.[t.role]?.readingOrder));
        set('H11', L.length && others.length ? { state: 'ok', unit: null, ids: L.map(t => t.id), geo: L.map(t => ({ t: 'rect', b: rectArr(t.block) })) } : { state: 'na' });
    }

    // H12 sichtbarer Motivanteil
    {
        const min = cfg.minMotifVisible ?? 0;
        const imgs = P.images.filter(im => im.role === 'image' && im.motifShare != null);
        if (!(min > 0) || !imgs.length) set('H12', { state: 'na' });
        else {
            const im = imgs.sort((a, b) => a.motifShare - b.motifShare)[0];
            const st = im.motifShare >= 0.999 ? 'na' : im.motifShare < min + M.share ? 'bind' : 'ok';
            set('H12', { state: st, unit: '%', value: im.motifShare * 100, limit: min * 100, ids: [im.id], geo: st === 'na' ? [] : [{ t: 'rect', b: rectArr(im.visible), kind: 'visible' }] });
        }
    }

    // H13 Logo: Abstand zum Satzspiegelrand und zum Hauptmotiv
    {
        const { minGap = 1, roles = ['logo'] } = R.H13;
        const items = [], geo = [];
        for (const im of P.images) {
            if (!roles.includes(im.role)) continue;
            const box = im.motifBox || im.visible;
            if (!box) continue;
            const dTa = Math.min(box.top - ta.top, box.left - ta.left, ta.bottom - box.bottom, ta.right - box.right);
            let dM = null, seg = null;
            if (main && main !== im) {
                for (const a of im.motif.length ? im.motif : [box]) for (const b of main.motif) {
                    const d = rectDistance(a, b);
                    if (dM === null || d < dM) { dM = d; seg = nearestSegment(a, b); }
                }
            }
            const edges = touchedEdges(box, ta, M.mm);
            geo.push({ t: 'rect', b: rectArr(box) }, ...edges);
            if (seg && dM - minGap <= M.mm) geo.push({ t: 'seg', a: seg[0], b: seg[1], kind: 'motif' });
            items.push({ id: im.id, role: im.role, typeArea: rd(dTa, 2), motif: dM === null ? null : rd(dM, 2), sides: edges.map(e => e.side), state: edges.length || (dM !== null && dM - minGap <= M.mm) ? 'bind' : 'ok' });
        }
        set('H13', items.length ? { state: worst(items.map(i => i.state)), unit: 'mm', value: Math.min(...items.map(i => Math.min(i.typeArea, i.motif ?? Infinity))), limit: 0, items, geo } : { state: 'na' });
    }

    // H14 Bilder und Logos im Satzspiegel plus erlaubtem Überstand: kleinster Abstand zu dieser Grenze (negativ = ragt hinaus)
    {
        const items = [], geo = [];
        for (const im of P.images) {
            const b = imageBox(im, sc), a = overhangArea(ta, b, sc.imageOverhang);
            const edges = touchedEdges(b, a, M.mm);
            geo.push({ t: 'rect', b: rectArr(b) }, ...edges);
            if (sc.imageOverhang > 0) geo.push({ t: 'rect', b: rectArr(a), kind: 'limit' });
            items.push({ id: im.id, role: im.role, value: rd(Math.min(b.top - a.top, b.left - a.left, a.bottom - b.bottom, a.right - b.right), 2), sides: edges.map(e => e.side) });
        }
        set('H14', items.length ? { state: items.some(i => i.sides.length) ? 'bind' : 'ok', unit: 'mm', value: Math.min(...items.map(i => i.value)), limit: 0, overhang: sc.imageOverhang, items, geo } : { state: 'na' });
    }

    // H15 Logo in einer Satzspiegelecke: Abstand der Tintenbox zu den beiden Kanten der nächsten Ecke
    {
        const { tolerance: tol = 0.1, roles = ['logo'], prefer = [] } = R.H15;
        const items = [], geo = [];
        for (const im of P.images) {
            const box = roles.includes(im.role) ? im.motifBox || im.visible : null;
            if (!box) continue;
            const c = cornerOf(box, ta), pref = !prefer.length || prefer.includes(c.v) || prefer.includes(c.h);
            const x = c.h === 'left' ? ta.left : ta.right, y = c.v === 'top' ? ta.top : ta.bottom;
            geo.push({ t: 'rect', b: rectArr(box) },
                { t: 'seg', side: c.v, a: [rd(box.left, 2), rd(y, 2)], b: [rd(box.right, 2), rd(y, 2)], d: rd(c.dy, 2) },
                { t: 'seg', side: c.h, a: [rd(x, 2), rd(box.top, 2)], b: [rd(x, 2), rd(box.bottom, 2)], d: rd(c.dx, 2) });
            // bestimmend: nicht in der bevorzugten Ecke, die Regel hat die Position erzwungen
            items.push({ id: im.id, role: im.role, corner: [c.v, c.h], value: rd(c.d, 2), preferred: pref, state: c.d > tol ? 'violated' : pref ? 'ok' : 'bind' });
        }
        set('H15', items.length ? { state: worst(items.map(i => i.state)), unit: 'mm', value: Math.max(...items.map(i => i.value)), limit: tol, prefer, items, geo } : { state: 'na' });
    }
    return out;
}

/**
 * Motivzellen zu waagerechten Streifen der Höhe step zusammengefasst (Anzeige):
 * je Streifen die überdeckten x-Intervalle, gleiche Nachbarstreifen verschmolzen.
 * Die Maske liefert sonst bis zu einigen tausend Zellen je Bild.
 */
function coarseMotif(rects, step = 0.5) {
    const u = unionRect(rects);
    if (!u) return [];
    const out = [];
    let prev = null;
    for (let y = u.top; y < u.bottom - 1e-6; y += step) {
        const y1 = Math.min(u.bottom, y + step);
        const iv = rects.filter(r => r.top < y1 && r.bottom > y).map(r => [r.left, r.right]).sort((a, b) => a[0] - b[0]);
        const runs = [];
        for (const [l, r] of iv) {
            const last = runs[runs.length - 1];
            if (last && l <= last[1] + 0.05) last[1] = Math.max(last[1], r); else runs.push([l, r]);
        }
        const key = runs.map(([l, r]) => `${rd(l, 1)}:${rd(r, 1)}`).join('|');
        if (prev && prev.key === key) { prev.rows.forEach(x => { x.bottom = y1; }); continue; }
        prev = { key, rows: runs.map(([l, r]) => ({ top: y, left: l, bottom: y1, right: r })) };
        out.push(...prev.rows);
    }
    return out.map(rectArr);
}

/** Formen der Szene in Seiten-mm für Überlagerungen: Seite, Satzspiegel, Anschnitt, Texte (Glyphen-Boxen), Bilder (Rahmen, sichtbar, Motiv als Streifen, safeCrop). */
function sceneGeometry(P) {
    return {
        page: rectArr(P.page), typeArea: rectArr(P.typeArea), bleedBox: P.fmt.imageBleedBox,
        items: [
            ...P.texts.filter(t => t.vis.length).map(t => ({ id: t.id, role: t.role, kind: 'text', frame: t.frame, block: rectArr(t.block), glyphs: t.vis.map(l => rectArr(l.glyph)) })),
            ...P.images.map(im => ({
                id: im.id, role: im.role, kind: 'image', frame: rectArr(im.frameRect), visible: rectArr(im.visible),
                motifBox: rectArr(im.motifBox), motif: coarseMotif(im.motif), motifShare: im.motifShare == null ? null : rd(im.motifShare, 3),
                safeCrop: im.features?.safeCrop?.min?.page || null, effPpi: Array.isArray(im.effPpi) ? Math.round(Math.min(...im.effPpi)) : null,
            })),
        ],
    };
}

// ------------------------------------------------------------------ Gesamt

/**
 * Nur die harten Regeln H1–H12 (für frühes Verwerfen im Solver).
 * @param {Scene} scene
 * @returns {{valid:boolean, violations:Array<{rule:string, ids:Array, detail:string}>, skipped:Array<{rule:string, ids:Array, reason:string}>}}
 */
export function checkHardRules(scene) {
    const sc = scoringConfig(scene.config || {});
    const { violations, skipped } = checkRules(prepare(scene, sc), scene, sc);
    return { valid: violations.length === 0, violations, skipped };
}

/**
 * Bewertet eine Szene: harte Regeln und gewichteter Score (Σ wᵢ·Sᵢ / Σ wᵢ über
 * alle Kriterien mit Wert). Reine Funktion ohne I/O.
 * @param {Scene} scene
 * @param {{detail?: boolean, skipScoreIfInvalid?: boolean}} [opts] detail: Fluchtlinien, Lücken,
 *   Schwerpunkt, Gewichte, größtes Loch; skipScoreIfInvalid: bei Verstoß kein Score (schneller)
 * @returns {{valid:boolean, violations:Array<{rule:string, ids:Array, detail:string}>, skipped:Array, score:number|null,
 *   breakdown:Object<string,{v:number|null, w:number, note?:string}>, detail?:object}}
 */
export function scoreLayout(scene, { detail = false, skipScoreIfInvalid = false } = {}) {
    const cfg = scene.config || {};
    const sc = scoringConfig(cfg);
    const P = prepare(scene, sc);
    const { violations, skipped } = checkRules(P, scene, sc);
    if (skipScoreIfInvalid && violations.length) return { valid: false, violations, skipped, score: null, breakdown: null };
    const det = detail ? {} : null;
    const blocks = blocksOf(P);
    const gaps = adjacentGaps(blocks);
    const W = weights(P, sc);
    const res = {
        S1: scoreAlignment(P, sc, det),
        S2: scoreSpacing(P, sc, gaps, det),
        S3: scoreGrouping(P, sc, cfg, det),
        S4: scoreHierarchy(W, cfg, det),
        S5: scoreBalance(P, W, sc, det),
        S6: scoreWhitespace(P, sc, gaps, blocks, det),
        S7: scoreImageShare(P, sc),
        S8: scoreTypography(P, sc, cfg),
        S9: scoreReadingFlow(P, sc, cfg, det),
        S10: scoreGaze(P, sc, det),
        S11: scoreEdges(P, sc, cfg, det),
    };
    if (det) {
        det.weightPoints = W.map(e => ({ id: e.id, role: e.role, w: rd(e.w, 1), at: e.c.map(v => rd(v, 2)) }));
        det.margins = ruleMargins(P, scene, sc, violations);
        det.geometry = sceneGeometry(P);
    }
    const breakdown = {};
    let ws = 0, acc = 0;
    for (const k of CRITERIA) {
        const w = sc.weights[k] ?? 0;
        const v = res[k].v === null || res[k].v === undefined ? null : rd(clamp01(res[k].v));
        breakdown[k] = { v, w, ...(res[k].note ? { note: res[k].note } : {}) };
        if (v !== null && w > 0) { ws += w; acc += w * v; }
    }
    const out = { valid: violations.length === 0, violations, skipped, score: ws ? rd(acc / ws) : null, breakdown };
    if (det) out.detail = det;
    return out;
}

/**
 * Bilddaten einer Szene aus Maske (getMotifMask) und Merkmalen (getImageFeatures)
 * für eine Platzierung – rein, ohne I/O; für Solver-Kandidaten mit neuer Bildgeometrie.
 * @param {object|null} mask normierte Maske
 * @param {object|null} feat normierte Merkmale
 * @param {{imageBounds:number[], frameBounds:number[], pageBounds?:number[], flip?:string}} geometry
 * @returns {{motifRects: Array|null, motifFullArea: number|null, features: object|null}}
 */
export function placeImageData(mask, feat, geometry) {
    const placement = placementFromGeometry(geometry);
    const placed = mask ? placeMask(mask, placement) : null;
    return {
        motifRects: placed ? motifRects(placed) : null,
        motifFullArea: placed ? placed.cells.reduce((s, c) => s + area(c.rect), 0) : null,
        features: feat?.motif ? placeFeatures(feat, placement, { maxEdges: 12 }) : null,
    };
}

/**
 * Optisches Gewicht und Schwerpunkt je Element einer Szene (wie S4/S5) – für
 * die Vorauswahl von Logo-Positionen im Solver.
 * @returns {Array<{id, role:string, w:number, c:number[]}>}
 */
export function sceneWeights(scene) {
    const sc = scoringConfig(scene.config || {});
    return weights(prepare(scene, sc), sc);
}

/** Hauptfunktion für den Solver (gleich scoreLayout). */
export const scoreScene = scoreLayout;

/** Hilfsfunktion für Solver/Tests: Rechteck-Array → Motivrechteck. */
export const rect = (t, l, b, r) => ({ top: t, left: l, bottom: b, right: r });
export { rectToArray };
