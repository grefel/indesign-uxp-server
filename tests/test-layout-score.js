#!/usr/bin/env node
/**
 * Tests für src/utils/layoutScore.js (ohne InDesign, synthetische Szenen).
 *   node tests/test-layout-score.js
 */
import assert from 'assert/strict';
import { loadConfig, buildFormat, deepMerge, validateConfig } from '../src/utils/layoutModel.js';
import {
    scoreLayout, scoreScene, checkHardRules, scoringConfig, colorInk, spearman, parseAnchor, placeImageData, rect, PT_MM, originalPairing, goalScores, RULE_GROUPS,
} from '../src/utils/layoutScore.js';

let failed = 0;
function test(name, fn) {
    try { fn(); console.log(`ok   ${name}`); }
    catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 3).join('\n     ')}`); }
}

const CONFIG = loadConfig({ env: {} }).config;
// Seite 75 × 60 mm, Ränder 5 mm → Satzspiegel [5, 5, 55, 70], Modul gap 2,5 mm
const FORMAT = buildFormat({ index: 0, name: '1', bounds: [0, 0, 60, 75], margins: [5, 5, 5, 5], cols: 1, gutter: 4, docBleed: [0, 0, 0, 0], facing: false, side: 'RIGHT_HAND' }, CONFIG);

const STYLES = {
    headline: { size: 12, leading: 14.4, font: 'Noto Sans', fontStyle: 'Bold', color: 'Black', ink: 1, accent: 0 },
    description: { size: 8, leading: 9.6, font: 'Noto Sans', fontStyle: 'Regular', color: 'Black', ink: 1, accent: 0 },
    price: { size: 24, leading: 28.8, font: 'Noto Sans', fontStyle: 'Bold', color: 'Red', ink: 0.82, accent: 0.85 },
};

/** Textelement: Zeilen untereinander ab Oberkante top, Breiten in mm (Text = n Wörter je Zeile). */
function text(id, role, x, top, widths, { size = STYLES[role].size, texts = null, style = {}, original = undefined, overset = 0, hyphen = [] } = {}) {
    const A = 0.3775 * size, D = 0.1033 * size, L = size * 1.2 * PT_MM;
    let bl = top + A;
    const lines = widths.map((w, i) => {
        const t = texts?.[i] ?? 'Wort '.repeat(Math.max(1, Math.round(w / 7))).trim();
        const l = { top: bl - A, bottom: bl + D, baseline: bl, x, width: w, text: t, hyphenated: hyphen.includes(i), paragraphEnd: i === widths.length - 1 };
        bl += L;
        return l;
    });
    const st = { ...STYLES[role], size, leading: size * 1.2, ...style };
    return {
        id, role, frame: [top, x, lines[lines.length - 1].bottom, x + Math.max(...widths)], overset, lines, style: st,
        original: original === undefined ? { ...STYLES[role] } : original,
    };
}

/** Bild mit rechteckigem Motiv (in Zellen zerlegt) und optionalen Merkmalen. */
function image(id, frame, motif, { imageBounds = frame, effPpi = [300, 300], features = null, ink = 0.6, fullArea = false } = {}) {
    const [t, l, b, r] = motif;
    const cells = [];
    for (let y = t; y < b - 1e-9; y += 2) for (let x = l; x < r - 1e-9; x += 2) cells.push(rect(y, x, Math.min(b, y + 2), Math.min(r, x + 2)));
    return { id, role: 'image', frame, imageBounds, effPpi, motifRects: cells, features, ink, ...(fullArea ? { motifFullArea: (b - t) * (r - l) } : {}) };
}

function features(motif, { dir = 'none', conf = 0, angle = 0, ground = null, safe = null } = {}) {
    const [t, l, b, r] = motif;
    return {
        centroid: { page: [(l + r) / 2, (t + b) / 2] },
        safeCrop: { min: { page: safe || [t + 2, l + 2, b - 2, r - 2] } },
        extremes: { left: { x: l, hard: true }, right: { x: r, hard: true }, top: { y: t, hard: false }, bottom: { y: b, hard: true } },
        edges: [],
        groundLine: ground === null ? null : { angle: 0, yLeft: ground, yRight: ground, x: [l, r], quality: 0.5 },
        direction: { dir, confidence: conf, angle },
    };
}

/** Gültiger Grundaufbau: Headline oben voll breit, Bild links, Beschreibung + Preis rechts. */
function baseScene(over = {}) {
    const motif = [17, 6, 50, 38];
    return {
        format: FORMAT,
        config: over.config || CONFIG,
        elements: over.elements || [
            text(1, 'headline', 5, 5, [60, 40]),
            text(2, 'description', 42, 17, [28, 27, 28, 20]),
            text(3, 'price', 42, 41.5, [26]),
        ],
        images: over.images || [image(10, [12, -3, 55, 40], motif, { features: features(motif) })],
    };
}

const rules = r => r.violations.map(v => v.rule);
const S = (scene, k) => scoreLayout(scene).breakdown[k].v;

// ------------------------------------------------------------------ Grundlagen

test('Grundaufbau ist gültig, alle Kriterien liefern Werte, Score = gewichtetes Mittel', () => {
    const r = scoreLayout(baseScene());
    assert.equal(r.valid, true, JSON.stringify(r.violations));
    const sc = scoringConfig(CONFIG);
    let ws = 0, acc = 0;
    for (const [k, b] of Object.entries(r.breakdown)) {
        if (b.v === null) continue;
        assert.ok(b.v >= 0 && b.v <= 1, `${k} in 0..1`);
        ws += sc.weights[k]; acc += sc.weights[k] * b.v;
    }
    assert.ok(Math.abs(r.score - acc / ws) < 0.002);
    assert.equal(scoreScene, scoreLayout);
});

test('checkHardRules und skipScoreIfInvalid', () => {
    const bad = baseScene({ elements: [text(1, 'headline', 5, 5, [60], { overset: 3 })] });
    assert.deepEqual(rules(checkHardRules(bad)), ['H1']);
    const r = scoreLayout(bad, { skipScoreIfInvalid: true });
    assert.equal(r.valid, false);
    assert.equal(r.score, null);
});

test('colorInk: Schwarz, Weiß, Rot, Tonwert', () => {
    assert.equal(colorInk({ space: 'CMYK', values: [0, 0, 0, 100] }).ink, 1);
    assert.equal(colorInk({ space: 'RGB', values: [255, 255, 255] }).ink, 0);
    const red = colorInk({ space: 'CMYK', values: [15, 100, 100, 0] });
    assert.ok(red.ink > 0.7 && red.accent > 0.8);
    assert.ok(Math.abs(colorInk({ space: 'CMYK', values: [0, 0, 0, 100], tint: 50 }).ink - 0.5) < 0.01);
    assert.deepEqual(colorInk(null), { ink: 1, accent: 0 });
});

test('spearman und parseAnchor', () => {
    assert.equal(spearman([1, 2, 3], [10, 20, 30]), 1);
    assert.equal(spearman([1, 2, 3], [30, 20, 10]), -1);
    assert.equal(spearman([1, 1, 1], [1, 2, 3]), null);
    assert.deepEqual(parseAnchor('price.lastBaseline'), { role: 'price', prop: 'lastBaseline', axis: 'y' });
    assert.equal(parseAnchor('image.motifLeft').axis, 'x');
    assert.equal(parseAnchor('foo'), null);
});

test('scoringConfig: Mischen, Regeln per true/false, Prüfung', () => {
    const cfg = deepMerge(CONFIG, { scoring: { weights: { S1: 0.8 }, rules: { H8: false, H2: { tolerance: 1 } } } });
    const sc = scoringConfig(cfg);
    assert.equal(sc.weights.S1, 0.8);
    assert.equal(sc.weights.S2, 0.5);
    assert.equal(sc.rules.H8.enabled, false);
    assert.equal(sc.rules.H2.tolerance, 1);
    assert.equal(sc.rules.H2.enabled, true);
    assert.throws(() => scoringConfig({ scoring: { weights: { S12: 1 } } }), /unknown criterion/);
    assert.throws(() => scoringConfig({ scoring: { weights: { S1: 2 } } }), /between 0 and 1/);
    const zero = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`S${i + 1}`, 0]));
    assert.throws(() => scoringConfig({ scoring: { weights: zero } }), /at least one/);
    assert.throws(() => scoringConfig({ scoring: { alignment: { wishes: [{ a: 'price.lastBaseline', b: 'image.motifLeft' }] } } }), /mix x and y/);
});

// ------------------------------------------------------------------ Harte Regeln

test('H1 Übersatz', () => {
    const s = baseScene();
    s.elements[1].overset = 5;
    assert.ok(rules(scoreLayout(s)).includes('H1'));
});

test('H2 Zeilenbox (inkl. Oberlänge) außerhalb des Satzspiegels', () => {
    const s = baseScene();
    s.elements[0] = text(1, 'headline', 5, 4, [60, 40]); // Oberlänge 1 mm im Rand
    assert.deepEqual(rules(scoreLayout(s)), ['H2']);
    s.elements[0] = text(1, 'headline', 4.9, 5, [60]);
    assert.ok(rules(scoreLayout(s)).includes('H2'));
});

test('H2 unten zählt die Grundlinie: Unterlänge im Rand gültig, Grundlinie darunter nicht', () => {
    // Preis 24 pt: Grundlinie = top + 9,06 mm, Unterlänge 2,48 mm
    const at = base => { const s = baseScene(); s.elements[2] = text(3, 'price', 42, base - 0.3775 * 24, [26]); return scoreLayout(s, { detail: true }); };
    const onEdge = at(55);
    assert.ok(!rules(onEdge).includes('H2'), JSON.stringify(onEdge.violations));
    assert.equal(onEdge.detail.margins.H2.state, 'bind');
    assert.equal(onEdge.detail.margins.H2.value, 0);
    assert.deepEqual(rules(at(55.5)), ['H2']);
});

test('H3 Preis einzeilig', () => {
    const s = baseScene();
    s.elements[2] = text(3, 'price', 42, 36, [20, 10]);
    assert.ok(rules(scoreLayout(s)).includes('H3'));
});

test('H4 Stiländerungen: Headline ±15 %, andere unverändert, Schrift/Farbe fix', () => {
    const s = baseScene();
    s.elements[0] = text(1, 'headline', 5, 5, [60], { size: 13.5 }); // +12,5 %
    assert.equal(scoreLayout(s).valid, true, JSON.stringify(scoreLayout(s).violations));
    s.elements[0] = text(1, 'headline', 5, 5, [60], { size: 14 }); // +16,7 %
    assert.ok(rules(scoreLayout(s)).includes('H4'));
    const d = baseScene();
    d.elements[1] = text(2, 'description', 42, 17, [28, 27, 28, 20], { size: 8.5 });
    assert.ok(rules(scoreLayout(d)).includes('H4'));
    const f = baseScene();
    f.elements[1] = text(2, 'description', 42, 17, [28, 27, 28, 20], { style: { fontStyle: 'Italic' } });
    assert.match(scoreLayout(f).violations[0].detail, /fontStyle changed/);
    const n = baseScene();
    n.elements[1].original = null;
    assert.ok(scoreLayout(n).skipped.some(x => x.rule === 'H4'));
});

test('H4 Preisgröße als Bereich [0, 0.3]: nur größer, Zeilenabstand darf proportional mitwachsen', () => {
    const cfg = deepMerge(CONFIG, { roles: { price: { allow: { pointSize: [0, 0.3] } } } });
    const ref = STYLES.price.size, L0 = STYLES.price.leading ?? ref * 1.2;
    const at = (size, leading) => { const s = baseScene({ config: cfg }); s.elements[2] = text(3, 'price', 42, 41.5, [26], { size, style: { leading } }); s.elements[2].original = { ...STYLES.price, leading: L0 }; return rules(scoreLayout(s)); };
    assert.ok(!at(ref * 1.25, L0 * 1.25).includes('H4'), 'größer mit proportionalem Zeilenabstand');
    assert.ok(at(ref * 1.4, L0 * 1.4).includes('H4'), 'über +30 %');
    assert.ok(at(ref * 0.9, L0 * 0.9).includes('H4'), 'kleiner nicht erlaubt');
    assert.ok(at(ref, L0 * 1.2).includes('H4'), 'nur Zeilenabstand geändert');
});

test('H4: Original über Quell-Objekt, nicht über Rolle (unknown nie per Rolle)', () => {
    const it = (id, layer, size, content, extra = {}) => ({ id, role: 'unknown', style: { size }, props: { layer, kind: 'text', content }, ...extra });
    const items = [
        it(1, 'Ebene 1', 13, 'Teaser Text'), it(2, 'Ebene 1', 9.5, 'Infobox Text'),
        it(11, 'L1', 13, 'Teaser Text', { src: 1 }), it(12, 'L1', 9.5, 'Infobox Text', { src: 2 }),
        it(21, 'L2', 9.5, 'Infobox Text'), it(22, 'L2', 13, 'anders'),
    ];
    const pair = originalPairing(items, 'Ebene 1');
    assert.equal(pair(items[2]).id, 1);
    assert.equal(pair(items[3]).id, 2);
    assert.equal(pair(items[4]).id, 2); // gleicher Inhalt
    assert.equal(pair(items[5]), null); // unknown ohne Label/Inhalt: keine Paarung nach Rolle
    // zwei unknown-Texte verschiedener Größe, je unverändert: kein H4
    const cfg = deepMerge(CONFIG, { roles: { unknown: { rank: 9, readingOrder: null, allow: {} } } });
    const s = baseScene({ config: cfg, images: [] });
    s.elements = [
        { ...text(11, 'headline', 5, 5, [40]), role: 'unknown', style: { ...STYLES.headline, size: 13 }, original: { ...STYLES.headline, size: pair(items[2]).style.size } },
        { ...text(12, 'description', 5, 20, [40]), role: 'unknown', style: { ...STYLES.description, size: 9.5 }, original: { ...STYLES.description, size: pair(items[3]).style.size } },
    ];
    assert.ok(!rules(scoreLayout(s)).includes('H4'), JSON.stringify(scoreLayout(s).violations));
    // nach Rolle gepaart (beide mit 13 pt) wäre das ein Verstoß
    s.elements[1].original = { ...STYLES.description, size: 13 };
    assert.ok(rules(scoreLayout(s)).includes('H4'));
    // Rolle als Fallback, wenn eindeutig und nicht unknown
    const named = [{ ...items[0], role: 'headline' }, { ...items[2], role: 'headline', src: undefined, props: { ...items[2].props, content: 'neu' } }];
    assert.equal(originalPairing(named, 'Ebene 1')(named[1]).id, 1);
});

test('H5 effektive Auflösung', () => {
    const s = baseScene();
    s.images[0].effPpi = [180, 180];
    assert.deepEqual(rules(scoreLayout(s)), ['H5']);
});

test('H6 Bildkante: Rand oder Anschnitt, nichts dazwischen – nur sichtbare Kanten', () => {
    // Motiv links angeschnitten (reicht über den Rahmen hinaus), safeCrop weit innen
    const cutM = [17, -5, 50, 38];
    const mk = (frame, motif = cutM, extra = {}) => baseScene({ images: [{ ...image(10, frame, motif, { features: features(motif, { safe: [20, 10, 45, 30] }) }), ...extra }] });
    assert.equal(scoreLayout(mk([12, -3, 55, 40])).valid, true); // links randabfallend bis Anschnitt
    assert.equal(scoreLayout(mk([12, 5, 55, 40])).valid, true); // links am Satzspiegel
    assert.deepEqual(rules(scoreLayout(mk([12, 2, 55, 40]))), ['H6']); // Blitzer mit angeschnittenem Motiv
    assert.deepEqual(rules(scoreLayout(mk([12, -1, 55, 40]))), ['H6']); // Motiv an der Seitenkante, Rahmen nicht bis Anschnitt
    assert.deepEqual(rules(scoreLayout(mk([12, -3, 58, 40], [17, -5, 60, 38]))), ['H6']); // unten angeschnitten, 2 mm vor der Seitenkante
    // Freisteller auf Weiß: Rahmenkante im Randbereich ist unsichtbar
    const free = [17, 6, 50, 38];
    assert.equal(scoreLayout(mk([12, 2, 55, 40], free)).valid, true);
    assert.equal(scoreLayout(mk([12, -3, 58, 40], free)).valid, true);
    // Motiv knapp (0,5 mm) vor der Rahmenkante zählt als sichtbar
    assert.deepEqual(rules(scoreLayout(mk([12, 2, 55, 40], [17, 2.5, 50, 38]))), ['H6']);
    // Rahmen sichtbar (Bild mit Hintergrund) oder ohne Maske: jede Kante zählt
    assert.deepEqual(rules(scoreLayout(mk([12, 2, 55, 40], free, { frameVisible: true }))), ['H6']);
    const noMask = mk([12, 2, 55, 40], free);
    noMask.images[0].motifRects = null;
    assert.ok(rules(scoreLayout(noMask)).includes('H6'));
    // Bild kleiner als Rahmen: die sichtbare Bildkante zählt
    const s = mk([12, -3, 55, 40]);
    s.images[0].imageBounds = [12, 1, 55, 40];
    assert.ok(rules(scoreLayout(s)).includes('H6'));
});

test('H7 safeCrop sichtbar', () => {
    const motif = [17, 6, 50, 38];
    const s = baseScene({ images: [image(10, [12, -3, 55, 40], motif, { features: features(motif, { safe: [20, 10, 45, 42] }) })] });
    assert.ok(rules(scoreLayout(s)).includes('H7'));
    const n = baseScene();
    n.images[0].features = null;
    assert.ok(scoreLayout(n).skipped.some(x => x.rule === 'H7'));
});

test('H8 Mindestabstand Text ↔ Motiv, abschaltbar', () => {
    const s = baseScene();
    s.elements[1] = text(2, 'description', 38.5, 17, [28, 27, 28, 20]); // 0,5 mm neben dem Motiv (rechts 38)
    assert.deepEqual(rules(scoreLayout(s)), ['H8']);
    s.config = deepMerge(CONFIG, { scoring: { rules: { H8: false } } });
    assert.equal(scoreLayout(s).valid, true, JSON.stringify(scoreLayout(s).violations));
    const n = baseScene();
    n.images[0].motifRects = null;
    assert.ok(scoreLayout(n).skipped.some(x => x.rule === 'H8'));
});

test('H9 Textblöcke überlappen nicht (Glyphen-Boxen statt Zeilenboxen)', () => {
    const s = baseScene();
    s.elements[2] = text(3, 'price', 42, 25, [26]);
    assert.ok(rules(scoreLayout(s)).includes('H9'));
    // Preis 24 pt 1 mm unter der letzten Beschreibungszeile: Zeilenboxen überlappen, Glyphen nicht
    const near = (lastText, gap = 1) => {
        const n = baseScene();
        n.elements[1] = text(2, 'description', 42, 17, [28, 27, 28, 20], { texts: ['Wort Wort Wort', 'Wort Wort Wort', 'Wort Wort Wort', lastText] });
        const bl = n.elements[1].lines.at(-1).baseline;
        const p = text(3, 'price', 42, 0, [26], { texts: ['67,99 €'] });
        const dy = bl + gap + 24 * PT_MM * 0.7 - p.lines[0].baseline;
        for (const l of p.lines) { l.top += dy; l.bottom += dy; l.baseline += dy; }
        n.elements[2] = p;
        assert.ok(p.lines[0].top < n.elements[1].lines.at(-1).bottom - 1, 'Zeilenboxen überlappen');
        return rules(scoreLayout(n));
    };
    assert.ok(!near('Wort Wort').includes('H9'));
    // Unterlängen (g, Komma) der letzten Zeile reichen in die Versalhöhe des Preises
    assert.ok(near('gelb, grau', 0.4).includes('H9'));
});

test('H10 Strich am Zeilenanfang und kurze Trennfragmente', () => {
    const s = baseScene();
    s.elements[0] = text(1, 'headline', 5, 5, [60, 40], { texts: ['Manualhi Pltfrm J Shoe Bkw', '- Schwarz/Weiss'] });
    assert.deepEqual(rules(scoreLayout(s)), ['H10']);
    const h = baseScene();
    h.elements[1] = text(2, 'description', 42, 17, [28, 27, 28, 20], { texts: ['Coole Boots mit Plateau', 'sohle aus Gummi und', 'Stoff, Farbe schwarz', 'und weiß'], hyphen: [0] });
    assert.equal(scoreLayout(h).valid, true, JSON.stringify(scoreLayout(h).violations));
    h.elements[1] = text(2, 'description', 42, 17, [28, 27, 28, 20], { texts: ['Coole Boots von DC. Die Soh', 'le ist eine Plateau', 'sohle aus Gummi', 'weiß'], hyphen: [0] });
    assert.ok(rules(scoreLayout(h)).includes('H10'));
});

// ------------------------------------------------------------------ Kriterien

test('S1 Ausrichtung: gemeinsame Kanten besser als verstreute; Wunsch-Ausrichtung', () => {
    const aligned = baseScene();
    const scattered = baseScene({
        elements: [
            text(1, 'headline', 6.2, 5.5, [58, 39]),
            text(2, 'description', 43.3, 18.2, [26, 25, 26, 19]),
            text(3, 'price', 41.1, 41.5, [26]),
        ],
    });
    assert.ok(S(aligned, 'S1') > S(scattered, 'S1') + 0.1, `${S(aligned, 'S1')} vs ${S(scattered, 'S1')}`);
    // Preis-Grundlinie auf Standlinie
    const motif = [17, 6, 50, 38];
    const withGround = (dy) => {
        const s = baseScene({ images: [image(10, [12, -3, 55, 40], motif, { features: features(motif, { ground: 50 }) })] });
        const p = text(3, 'price', 42, 0, [26]);
        const shift = 50 + dy - p.lines[0].baseline;
        for (const l of p.lines) { l.top += shift; l.bottom += shift; l.baseline += shift; }
        s.elements[2] = p;
        return scoreLayout(s, { detail: true });
    };
    const on = withGround(0), off = withGround(1);
    assert.ok(on.breakdown.S1.v > off.breakdown.S1.v, `${on.breakdown.S1.v} vs ${off.breakdown.S1.v}`);
    assert.ok(on.detail.alignment.wishes.some(([w, d]) => /price.lastBaseline/.test(w) && d === 0));
});

test('S1: ruhige, ausgerichtete Szene deutlich besser als verstreute', () => {
    // Headline, Beschreibung, Preis linksbündig im Stapel am Satzspiegel; Bild rechts, Motiv-Oberkante = Versalhöhe der Beschreibung
    const cap = size => size * PT_MM * 0.7;
    const motifAt = top => [top, 44, 50, 70];
    const desc = text(2, 'description', 5, 17, [34, 33, 34, 25], { texts: ['Wort Wort Wort Wort', 'Wort Wort Wort Wort', 'Wort Wort Wort Wort', 'Wort Wort Wort'] });
    const dCap = desc.lines[0].baseline - cap(8);
    const calm = baseScene({
        elements: [text(1, 'headline', 5, 5, [60, 40]), desc, text(3, 'price', 5, 41, [26])],
        images: [image(10, [dCap, 44, 55, 78], motifAt(dCap), { features: features(motifAt(dCap)) })],
    });
    const scattered = baseScene({
        elements: [text(1, 'headline', 7.3, 6.4, [56, 38]), text(2, 'description', 11.8, 19.2, [28, 27, 28, 20]), text(3, 'price', 6.1, 42.6, [26])],
        images: [image(10, [21, 43, 53, 66], [22, 44.5, 50, 64.2], { features: features([22, 44.5, 50, 64.2]) })],
    });
    const a = S(calm, 'S1'), b = S(scattered, 'S1');
    assert.ok(a > 0.75, `ruhig ${a}`);
    assert.ok(a > b + 0.35, `${a} vs ${b}`);
    console.log(`     S1 ruhig ${a}, verstreut ${b}`);
});

test('S1: Beinahe-Treffer schlechter als Treffer; Flattersatz-Rechtskante zählt nicht', () => {
    const at = x => { const s = baseScene(); s.elements[2] = text(3, 'price', x, 41.5, [26]); return s; };
    const hit = S(at(42), 'S1'), near = S(at(42.8), 'S1');
    assert.ok(hit > near + 0.05, `${hit} vs ${near}`);
    assert.match(JSON.stringify(scoreLayout(at(42.8), { detail: true }).detail.alignment.unanchored), /3\.left@42\.8~/);
    // linksbündige Beschreibung: rechte Flatterkante ist keine Linie, ihre Lage ändert S1 nicht
    const rag = widths => { const s = baseScene(); s.elements[1] = text(2, 'description', 42, 17, widths, { style: {} }); s.elements[1].align = 'LEFT_ALIGN'; return s; };
    const r1 = scoreLayout(rag([28, 27, 28, 20]), { detail: true }), r2 = scoreLayout(rag([25.5, 21, 27.2, 19]), { detail: true });
    assert.equal(r1.breakdown.S1.v, r2.breakdown.S1.v);
    assert.ok(!JSON.stringify(r1.detail.alignment).includes('2.right'));
    // rechtsbündig: rechte Kante zählt, linke nicht
    const right = rag([28, 27, 28, 20]);
    right.elements[1].lines.forEach(l => { l.x = 70 - l.width; });
    right.elements[1].align = 'RIGHT_ALIGN';
    const rr = scoreLayout(right, { detail: true }).detail.alignment;
    assert.ok(JSON.stringify(rr.lines.x).includes('2.right'), JSON.stringify(rr));
    assert.ok(!JSON.stringify(rr).includes('2.left'));
});

test('S1: Texte im Stapel brauchen keine waagerechte Linie', () => {
    const s = baseScene({ images: [], elements: [text(1, 'headline', 5, 5, [60, 40]), text(2, 'description', 5, 20, [60, 55, 58]), text(3, 'price', 5, 41, [26])] });
    const d = scoreLayout(s, { detail: true });
    assert.ok(!d.detail.alignment.unanchored.some(x => /^2\./.test(x)), JSON.stringify(d.detail.alignment));
    assert.match(d.breakdown.S1.note, /x 100 %/);
});

test('S1: unsichtbare Rahmenkanten (weißer Hintergrund) zählen nicht, angeschnittenes Motiv schon', () => {
    const motif = [17, 6, 50, 38];
    const s = baseScene({ images: [image(10, [12, -3, 45, 40], motif, { features: features(motif) })] });
    const d = scoreLayout(s, { detail: true }).detail.alignment;
    assert.ok(!d.unanchored.some(x => /frame\.right/.test(x)));
    // Motiv unten angeschnitten → Rahmenunterkante ist eine sichtbare Linie
    const cut = baseScene({ images: [image(10, [12, -3, 45, 40], [17, 6, 50, 38], { features: null })] });
    const all = JSON.stringify(scoreLayout(cut, { detail: true }).detail.alignment);
    assert.match(all, /10\.frame\.bottom/);
});

test('S2 Rhythmus: Lücken als Modul-Vielfache besser als krumme', () => {
    const mk = (g1, g2) => baseScene({
        elements: [
            text(1, 'headline', 42, 5, [28]),
            text(2, 'description', 42, 0, [28, 27]),
            text(3, 'price', 42, 0, [26]),
        ],
    });
    // Lücke zwischen Glyphen: Text 'Wort …' ohne Unter-/Oberlängen, also Grundlinie bis Versalhöhe
    const cap = e => e.style.size * PT_MM * 0.7;
    const stack = (g1, g2) => {
        const s = mk();
        const [h, d, p] = s.elements;
        const move = (e, bl) => { const dy = bl - e.lines[0].baseline; for (const l of e.lines) { l.top += dy; l.bottom += dy; l.baseline += dy; } };
        move(d, h.lines.at(-1).baseline + g1 + cap(d));
        move(p, d.lines.at(-1).baseline + g2 + cap(p));
        return s;
    };
    const good = S(stack(2.5, 2.5), 'S2'), bad = S(stack(1.3, 3.8), 'S2');
    assert.ok(good > bad + 0.2, `${good} vs ${bad}`);
});

test('S3 Gruppierung: Text nah am Motiv schlechter als Textgruppe mit Abstand', () => {
    const near = baseScene();
    near.elements = near.elements.map(e => text(e.id, e.role, 39.2, e.lines[0].top, e.lines.map(l => l.width)));
    near.elements[0] = text(1, 'headline', 39.2, 5, [30]);
    const far = baseScene();
    far.elements[0] = text(1, 'headline', 46, 5, [24]);
    far.elements[1] = text(2, 'description', 46, 12, [24, 23, 24, 18]);
    far.elements[2] = text(3, 'price', 46, 28, [24]);
    assert.ok(S(far, 'S3') > S(near, 'S3'), `${S(far, 'S3')} vs ${S(near, 'S3')}`);
});

test('S4 Hierarchie: Gewicht passend zum Rang besser als umgekehrt', () => {
    const cfg = deepMerge(CONFIG, { roles: { image: { rank: 9 } } });
    const good = baseScene({ config: cfg });
    const bad = baseScene({ config: cfg });
    bad.elements[0] = text(1, 'headline', 5, 5, [12], { style: { fontStyle: 'Regular', ink: 0.3 } });
    assert.ok(S(good, 'S4') > S(bad, 'S4'), `${S(good, 'S4')} vs ${S(bad, 'S4')}`);
});

test('S5 Balance: Schwerpunkt mittig besser als in der Ecke; horizontal strenger als vertikal', () => {
    const corner = baseScene({
        elements: [text(1, 'headline', 5, 5, [20]), text(2, 'description', 5, 12, [20, 20]), text(3, 'price', 5, 20, [20])],
        images: [image(10, [5, 30, 20, 45], [6, 31, 19, 44], { features: features([6, 31, 19, 44]) })],
    });
    assert.ok(S(baseScene(), 'S5') > S(corner, 'S5'));
    // ein Textblock, Schwerpunkt um 10 % der Seite verschoben (Seite 75 × 60 mm)
    const h = 12 * 0.3775 + 12 * 0.1033;
    const one = (cx, cy) => baseScene({ elements: [text(1, 'headline', cx - 10, cy - h / 2, [20])], images: [] });
    const centered = S(one(37.5, 30), 'S5'), right = S(one(45, 30), 'S5'), down = S(one(37.5, 36), 'S5');
    assert.ok(centered > 0.98, `${centered}`);
    assert.ok(down > right + 0.1, `${down} vs ${right}`);
    // maxDistance als Zahl gilt für beide Achsen
    assert.deepEqual(scoringConfig({ scoring: { balance: { maxDistance: 0.25 } } }).balance.maxDistance, [0.25, 0.25]);
});

test('S6 Weißraum: eingeklemmte Lücke und großes Loch kosten', () => {
    const s = baseScene();
    const pinched = baseScene();
    pinched.elements[2] = text(3, 'price', 42, s.elements[1].lines.at(-1).bottom + 0.6, [26]);
    assert.ok(S(s, 'S6') > S(pinched, 'S6'));
    assert.match(scoreLayout(pinched).breakdown.S6.note, /pinched/);
    const hole = baseScene({
        elements: [text(1, 'headline', 5, 5, [30]), text(2, 'description', 5, 12, [30, 28]), text(3, 'price', 5, 20, [26])],
        images: [image(10, [5, 40, 20, 55], [6, 41, 19, 54], { features: features([6, 41, 19, 54]) })],
    });
    assert.ok(S(hole, 'S6') < S(s, 'S6'));
    // Loch über holeMax + holeSoft (Default 12 % + 12 %) zählt voll, größere Schwelle mildert
    const r = scoreLayout(hole, { detail: true });
    assert.ok(r.detail.hole.share > 0.24, `${r.detail.hole.share}`);
    assert.ok(r.breakdown.S6.v <= 0.5 + 1e-9, `${r.breakdown.S6.v}`);
    const lax = deepMerge(CONFIG, { scoring: { whitespace: { holeMax: 0.5 } } });
    assert.ok(S({ ...hole, config: lax }, 'S6') > S(hole, 'S6'));
});

test('S7 Bildanteil gleitend (0 bei 5 %, 1 ab 35 %); ohne Bild null und nicht gewichtet', () => {
    const big = baseScene(); // Motiv 33 × 32 mm ≈ 32 % des Satzspiegels
    const small = baseScene({ images: [image(10, [12, -3, 55, 40], [30, 20, 40, 30], { features: features([30, 20, 40, 30]) })] });
    assert.ok(S(big, 'S7') > S(small, 'S7'));
    // Satzspiegel 50 × 65 mm = 3250 mm²; Motiv 40 mm hoch, Breite für den Zielanteil
    const share = f => {
        const w = 3250 * f / 40;
        return S(baseScene({ images: [image(10, [10, -3, 55, 75], [12, 0, 52, w], { features: features([12, 0, 52, w]) })] }), 'S7');
    };
    const vals = [0.04, 0.05, 0.1, 0.2, 0.3, 0.35, 0.5].map(share);
    assert.equal(vals[0], 0);
    assert.ok(vals[1] < 0.02, `${vals[1]}`);
    for (let i = 1; i < vals.length; i++) assert.ok(vals[i] >= vals[i - 1], `monoton ${vals}`);
    assert.ok(Math.abs(vals[3] - 0.5) < 0.03, `20 % → ${vals[3]}`);
    assert.ok(vals[5] > 0.98 && vals[6] === 1, `${vals}`);
    assert.throws(() => scoringConfig({ scoring: { imageShare: { zero: 0.4 } } }), /imageShare.zero/);
    const none = baseScene({ images: [] });
    const r = scoreLayout(none);
    assert.equal(r.breakdown.S7.v, null);
    assert.equal(r.breakdown.S10.v, null);
    assert.ok(r.score !== null);
});

test('S8 Typografie: kurze letzte Zeile und Trennungen kosten', () => {
    const good = baseScene();
    const bad = baseScene();
    bad.elements[1] = text(2, 'description', 42, 17, [28, 27, 28, 4], { texts: ['Coole Boots von DC. Die So', 'hle ist eine Plateau', 'sohle aus Gummi und Stoff', 'weiß'], hyphen: [0, 1] });
    assert.ok(S(good, 'S8') > S(bad, 'S8'), `${S(good, 'S8')} vs ${S(bad, 'S8')}`);
});

test('S8 Typografie: einzeilige kurze Beschreibung kostet nichts (Zeichen pro Zeile nur bei Umbruch)', () => {
    const one = baseScene();
    one.elements[1] = text(2, 'description', 42, 17, [12], { texts: ['je 1 kg'] });
    assert.ok(!/chars\/line/.test(scoreLayout(one).breakdown.S8.note || ''), scoreLayout(one).breakdown.S8.note);
});

test('Gestaltungsziele und Prüfgruppen', () => {
    const g = goalScores({ S1: { v: 1 }, S11: { v: 0.4 }, S2: { v: 0.5 }, S6: { v: null }, S5: { v: 0.6 }, S10: { v: 0 } });
    assert.deepEqual(g, { order: 0.8, space: 0.5, proximity: null, balance: 0.4 });
    const all = RULE_GROUPS.flatMap(x => x.rules).sort();
    assert.equal(all.length, 15);
    assert.equal(new Set(all).size, 15);
});

test('S9 Lesefluss: Preis vor Beschreibung ist eine Inversion', () => {
    const inv = baseScene();
    inv.elements[1] = text(2, 'description', 42, 30, [28, 27, 28]);
    inv.elements[2] = text(3, 'price', 42, 17, [26]);
    assert.equal(S(baseScene(), 'S9'), 1);
    assert.ok(S(inv, 'S9') < 1);
    // Preis in der Lesefolge flexibel: keine Inversion
    inv.config = deepMerge(CONFIG, { roles: { price: { readingOrderFlexible: true } } });
    assert.equal(S(inv, 'S9'), 1);
});

test('H11: Preis über der Headline ist ungültig, abschaltbar', () => {
    const s = baseScene({ images: [] });
    s.elements = [text(1, 'headline', 5, 20, [60, 40]), text(2, 'description', 5, 35, [60, 55]), text(3, 'price', 5, 5, [26])];
    const r = scoreLayout(s);
    assert.deepEqual(rules(r), ['H11']);
    assert.match(r.violations[0].detail, /price before headline/);
    // auch mit readingOrderFlexible: true bleibt die Headline zuerst
    s.config = deepMerge(CONFIG, { roles: { price: { readingOrderFlexible: true } } });
    assert.deepEqual(rules(scoreLayout(s)), ['H11']);
    s.config = deepMerge(CONFIG, { scoring: { rules: { H11: false } } });
    assert.equal(scoreLayout(s).valid, true);
});

test('readingOrderFlexible als Rollenliste: Preis zwischen Headline und Beschreibung gültig ohne S9-Abzug', () => {
    const s = baseScene({ images: [] });
    s.elements = [text(1, 'headline', 5, 5, [60, 40]), text(3, 'price', 5, 17, [26]), text(2, 'description', 5, 30, [60, 55])];
    assert.equal(scoreLayout(s).valid, true, JSON.stringify(scoreLayout(s).violations));
    assert.ok(S(s, 'S9') < 1);
    s.config = deepMerge(CONFIG, { roles: { price: { readingOrderFlexible: ['description'] } } });
    const r = scoreLayout(s);
    assert.equal(r.valid, true);
    assert.equal(r.breakdown.S9.v, 1);
    // gegenüber der Headline gilt die Lesefolge weiter
    const s2 = { ...s, elements: [text(3, 'price', 5, 5, [26]), text(1, 'headline', 5, 17, [60, 40]), text(2, 'description', 5, 33, [60, 55])] };
    const r2 = scoreLayout(s2);
    assert.ok(rules(r2).includes('H11'));
    assert.ok(scoreLayout(s2, {}).breakdown.S9.v < 1);
    assert.throws(() => validateConfig(deepMerge(CONFIG, { roles: { price: { readingOrderFlexible: ['nix'] } } })), /unknown role 'nix'/);
});

test('H12: sichtbarer Motivanteil 60 % ungültig, 80 % gültig', () => {
    const mk = motif => baseScene({ images: [image(10, [12, -3, 55, 40], motif, { features: features(motif, { safe: [20, 10, 45, 25] }), fullArea: true })] });
    const r60 = scoreLayout(mk([17, -20, 50, 30]));
    assert.deepEqual(rules(r60), ['H12']);
    assert.match(r60.violations[0].detail, /60 % of motif visible < 75 %/);
    assert.equal(scoreLayout(mk([17, -7.5, 50, 30])).valid, true, JSON.stringify(scoreLayout(mk([17, -7.5, 50, 30])).violations));
    const low = mk([17, -20, 50, 30]);
    low.config = deepMerge(CONFIG, { minMotifVisible: 0.5 });
    assert.equal(scoreLayout(low).valid, true);
    // ohne Gesamtfläche keine Prüfung
    const no = baseScene();
    assert.ok(scoreLayout(no).skipped.some(x => x.rule === 'H12'));
});

test('H13 Logo: unbeschnitten, im Satzspiegel, Abstand zum Motiv; abschaltbar', () => {
    const motif = [17, 6, 50, 38];
    const main = image(10, [12, -3, 55, 40], motif, { features: features(motif) });
    const logo = (frame, mot, o = {}) => ({ ...image(20, frame, mot, { fullArea: true, ...o }), role: 'logo' });
    // H15 (Ecke) hier aus, eigener Test unten
    const cfg = deepMerge(CONFIG, { scoring: { rules: { H15: false } } });
    const mk = lg => baseScene({ config: cfg, elements: [text(1, 'headline', 5, 5, [60, 40])], images: [main, lg] });
    const ok = scoreLayout(mk(logo([40, 50, 50, 60], [40, 50, 50, 60])));
    assert.ok(!rules(ok).includes('H13'), JSON.stringify(ok.violations));
    const out = scoreLayout(mk(logo([40, 62, 50, 72], [40, 62, 50, 72])));
    // nur H13: H6 (Blitzer) prüft Logos nicht
    assert.deepEqual(rules(out), ['H13']);
    assert.match(out.violations.find(v => v.rule === 'H13').detail, /outside type area.*2/);
    // Rahmen schneidet die rechte Hälfte des Logos ab
    const cut = scoreLayout(mk(logo([40, 50, 50, 55], [40, 50, 50, 60], { imageBounds: [40, 50, 50, 60] })));
    assert.ok(cut.violations.some(v => v.rule === 'H13' && /cut \(50 % visible\)/.test(v.detail)), JSON.stringify(cut.violations));
    const near = scoreLayout(mk(logo([40, 38.5, 50, 48.5], [40, 38.5, 50, 48.5])));
    assert.ok(near.violations.some(v => v.rule === 'H13' && /closer than 1 mm to motif/.test(v.detail)), JSON.stringify(near.violations));
    assert.deepEqual(rules(near), ['H13']);
    const off = mk(logo([40, 38.5, 50, 48.5], [40, 38.5, 50, 48.5]));
    off.config = deepMerge(cfg, { scoring: { rules: { H13: false } } });
    assert.equal(scoreLayout(off).valid, true);
});

test('H14 alles im Satzspiegel: Standard aus, eingeschaltet kein Anschnitt; Spielraum', () => {
    // Grundaufbau: Bild läuft links 3 mm in den Anschnitt
    const base = baseScene();
    const r0 = scoreLayout(base, { detail: true });
    assert.equal(r0.valid, true);
    assert.equal(r0.detail.margins.H14.state, 'off');
    // ohne Überstand: Bild 43 × 43 mm ragt 8 mm über den linken Satzspiegelrand
    const on = baseScene({ config: deepMerge(CONFIG, { scoring: { rules: { H14: true }, imageOverhang: 0 } }) });
    const r1 = scoreLayout(on, { detail: true });
    assert.deepEqual(rules(r1), ['H14']);
    assert.match(r1.violations[0].detail, /image outside type area \(\+0 % overhang\), beyond \[t,l,b,r\] 0, 8, 0, 0 mm/);
    assert.equal(r1.detail.margins.H14.state, 'violated');
    assert.equal(r1.detail.margins.H14.value, -8);
    // Standard 5 % Überstand: 8 − 0,05 × 43 = 5,85 mm zu viel
    const on5 = baseScene({ config: deepMerge(CONFIG, { scoring: { rules: { H14: true } } }) });
    const r5 = scoreLayout(on5, { detail: true });
    assert.match(r5.violations[0].detail, /\(\+5 % overhang\), beyond \[t,l,b,r\] 0, 5.85, 0, 0 mm/);
    assert.equal(r5.detail.margins.H14.value, -5.85);
    // Bild bündig am linken Satzspiegelrand: gültig, Regel bestimmend
    const motif = [17, 6, 50, 38];
    const inside = baseScene({ config: on.config, images: [image(10, [12, 5, 55, 40], motif, { features: features(motif) })] });
    const r2 = scoreLayout(inside, { detail: true });
    assert.ok(!rules(r2).includes('H14'), JSON.stringify(r2.violations));
    assert.equal(r2.detail.margins.H14.state, 'bind');
    assert.deepEqual(r2.detail.margins.H14.items[0].sides.sort(), ['bottom', 'left']);
    // 1,5 mm über den Rand bei 35 mm Breite: 5 % erlauben 1,75 mm, ohne Überstand ungültig; H6 zählt den Überstand nicht als Blitzer
    const m2 = [17, 4, 50, 38];
    const over = cfg => baseScene({ config: cfg, images: [image(10, [12, 3.5, 55, 38.5], m2, { features: features(m2) })] });
    const r3 = scoreLayout(over(on5.config), { detail: true });
    assert.equal(r3.valid, true, JSON.stringify(r3.violations));
    assert.equal(r3.detail.margins.H6.items[0].sides.left, 'overhang');
    assert.deepEqual(rules(scoreLayout(over(on.config))).sort(), ['H14', 'H6']);
});

test('S1: Bildkante auf Satzspiegel + Überstand zählt als Linie', () => {
    // 35 mm breit, ragt 1,75 mm = 5 % links über den Satzspiegel; Motiv an der Kante, Kante also sichtbar
    const m = [17, 3.25, 50, 37];
    const sc5 = baseScene({ images: [image(10, [12, 3.25, 55, 38.25], m, { features: features(m) })] });
    const sc0 = { ...sc5, config: deepMerge(CONFIG, { scoring: { imageOverhang: 0 } }) };
    const r5 = scoreLayout(sc5, { detail: true }), r0 = scoreLayout(sc0, { detail: true });
    assert.equal(r5.valid, true, JSON.stringify(r5.violations));
    assert.ok(r5.breakdown.S1.v > r0.breakdown.S1.v, `${r5.breakdown.S1.v} > ${r0.breakdown.S1.v}`);
    assert.ok(r5.detail.alignment.lines.x.some(([v, n]) => Math.abs(v - 3.25) < 0.01 && /typeArea/.test(n)), JSON.stringify(r5.detail.alignment.lines.x));
});

test('S11 Randbindung: Seiten belegt, Headline hängt oben', () => {
    const r = scoreLayout(baseScene(), { detail: true });
    // Grundaufbau: Headline oben, Motiv links im Anschnitt, Beschreibung bis rechts; unten endet das Motiv bei 50 mm (Freisteller)
    assert.deepEqual(r.detail.edges.hang.map(h => h.d), [0]);
    assert.equal(r.detail.edges.sides.bottom, null);
    assert.equal(r.breakdown.S11.v, 0.875);
    // Headline 8 mm tiefer, über ihr nichts: hang 1 − 7,5/10
    const low = baseScene({ elements: [text(1, 'headline', 5, 13, [60, 40]), text(2, 'description', 42, 25, [28, 27, 28]), text(3, 'price', 42, 41.5, [26])] });
    const r2 = scoreLayout(low, { detail: true });
    assert.equal(r2.detail.edges.hang[0].d, 8);
    // oben jetzt auch frei (Motiv beginnt bei 17 mm): Seiten 2/4, hang 0,25
    assert.equal(r2.detail.edges.sides.top, null);
    assert.equal(r2.breakdown.S11.v, 0.375);
    // über der Headline steht ein Motiv in ihrer Spalte: dort hängt sie mit höchstens 5 mm (margin) Abstand
    const m = [5, 10, 20, 30];
    const below = top => baseScene({ images: [image(10, [5, 10, 20, 30], m, { features: features(m) })], elements: [text(1, 'headline', 5, top, [60]), text(3, 'price', 42, 41.5, [26])] });
    const h1 = scoreLayout(below(24), { detail: true }).detail.edges.hang[0];
    assert.equal(h1.by, 10);
    assert.equal(h1.d, 0);
    assert.equal(scoreLayout(below(33), { detail: true }).detail.edges.hang[0].d, 8);
});

test('H15 Logo in einer Satzspiegelecke; bevorzugt oben', () => {
    const motif = [30, 6, 50, 30];
    const main = image(10, [28, 5, 52, 32], motif, { features: features(motif) });
    const logo = f => ({ ...image(20, f, f, { fullArea: true }), role: 'logo' });
    const mk = f => baseScene({ elements: [text(1, 'headline', 5, 5, [20, 40])], images: [main, logo(f)] });
    const tr = scoreLayout(mk([5, 60, 15, 70]), { detail: true });
    assert.ok(!rules(tr).includes('H15'), JSON.stringify(tr.violations));
    assert.equal(tr.detail.margins.H15.state, 'ok');
    assert.deepEqual(tr.detail.margins.H15.items[0].corner, ['top', 'right']);
    // unten rechts: gültig, aber nicht bevorzugt → bestimmend
    const br = scoreLayout(mk([45, 60, 55, 70]), { detail: true });
    assert.ok(!rules(br).includes('H15'), JSON.stringify(br.violations));
    assert.equal(br.detail.margins.H15.state, 'bind');
    // 3 mm vom rechten Rand: keine Ecke
    const mid = scoreLayout(mk([5, 57, 15, 67]), { detail: true });
    assert.match(mid.violations.find(v => v.rule === 'H15').detail, /not in a type area corner \(3 mm horizontally, 0 mm vertically off\)/);
    const off = mk([5, 57, 15, 67]);
    off.config = deepMerge(CONFIG, { scoring: { rules: { H15: false } } });
    assert.ok(!rules(scoreLayout(off)).includes('H15'));
});

test('allowMotifCut: false meldet angeschnittenes Motiv als H7, true nicht', () => {
    const motif = [17, -5, 50, 38];
    const s = baseScene({ images: [image(10, [12, -3, 55, 40], motif, { features: features(motif, { safe: [20, 10, 45, 30] }), fullArea: true })] });
    assert.equal(scoreLayout(s).valid, true, JSON.stringify(scoreLayout(s).violations));
    s.config = deepMerge(CONFIG, { allowMotifCut: false });
    const r = scoreLayout(s);
    assert.deepEqual(rules(r), ['H7']);
    assert.match(r.violations[0].detail, /motif cut, 88\.4 % visible/);
    // Motiv berührt nur die Rahmenkante (knapp beschnittenes Foto): nicht angeschnitten
    const edge = [17, 0, 50, 38];
    assert.ok(!rules(scoreLayout({ ...baseScene({ images: [image(10, [12, 0, 55, 40], edge, { features: features(edge, { safe: [20, 10, 45, 30] }), fullArea: true })] }), config: s.config })).includes('H7'));
    // Freisteller ohne Anschnitt bleibt gültig
    assert.equal(scoreLayout({ ...baseScene(), config: s.config }).valid, true);
});

test('S10 Blickrichtung: zum Text 1, weg 0, unsicher neutral', () => {
    const motif = [17, 6, 50, 38];
    const mk = (dir, angle, conf) => baseScene({ images: [image(10, [12, -3, 55, 40], motif, { features: features(motif, { dir, angle, conf }) })] });
    assert.ok(S(mk('right', 0, 0.8), 'S10') > 0.8);
    assert.ok(S(mk('left', 180, 0.8), 'S10') < 0.2);
    assert.equal(S(mk('left', 180, 0.1), 'S10'), 0.5);
});

test('placeImageData: Maske und Merkmale in Seiten-mm', () => {
    const mask = { cols: 2, rows: 2, cells: [[0, 0, 0, 0, 0.5, 0.5], [1, 1, 0.5, 0.5, 1, 1]] };
    const d = placeImageData(mask, null, { imageBounds: [10, 10, 30, 30], frameBounds: [10, 10, 25, 30], pageBounds: [0, 0, 60, 75] });
    assert.equal(d.features, null);
    assert.equal(d.motifRects.length, 2);
    assert.deepEqual(d.motifRects[1], { top: 20, left: 20, bottom: 25, right: 30 });
});

test('Geschwindigkeit: 1000 Bewertungen', () => {
    const s = baseScene();
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) scoreLayout(s);
    const ms = performance.now() - t0;
    console.log(`     ${(ms / 1000).toFixed(2)} ms je Szene`);
    assert.ok(ms < 20000);
});

console.log(failed ? `\n${failed} test(s) failed` : '\nall tests passed');
process.exit(failed ? 1 : 0);
