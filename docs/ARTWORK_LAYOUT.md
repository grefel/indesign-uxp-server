# Artwork-Layout: Modell, Bildanalyse, Bewertung, Solver

Technische Beschreibung der Layout-Werkzeuge, die für das Projekt `artworker` (Nachbar-Repo) entstanden sind. Projektstand, Entscheidungen und nächste Schritte stehen dort in `HANDOVER.md` und `roadmap.md`. Stand: Commit `71604e9`, PoC.

## Überblick

```
InDesign ──(1 Roundtrip)──▶ Layout-Modell + Text-Messtabellen     get_layout_model / measure_text_table
Bilddatei ──(Node, sharp)──▶ Motivmaske + Bildmerkmale (Cache)    analyze_image_free_space / analyze_image_features
                      Node ▶ Kandidaten erzeugen → harte Regeln → Score → diverse Top N   layoutSolver.js + layoutScore.js
Node ──(1 Roundtrip)──▶ Ebenen anlegen, nachmessen, abgleichen    artwork_apply
InDesign ──(1 Roundtrip)──▶ Ebenen-PNGs → Kontaktbogen (sharp)
```

Die Logik liegt in **reinen Node-Modulen** ohne I/O und ist offline testbar. Die Handler bauen UXP-Code-Strings, führen sie über den `ScriptExecutor` aus und rechnen in Node weiter.

## Module (`src/utils/`)

| Modul | Aufgabe |
|---|---|
| `layoutModel.js` | Projekt-Konfiguration finden, laden, mischen, prüfen (`findConfigFile`, `loadConfig`, `validateConfig`); Rollen-Zuordnung (`matchRole`); Format mit Seitenrändern, Modulen und Bildanschnitt (`buildFormat`); erlaubte Schriftgrade (`planPointSizes`); Polygon-Hilfen; Kompaktierung der Messtabellen |
| `textSnippets.js` | UXP-Snippets zum Lesen von Zeilen per `everyItem()` (`TEXT_HELPERS`) und zum Auflösen von Textrahmen |
| `imageMask.js` | Bild laden (`loadGray`, sharp), Motivmaske im Raster (`buildMask`, Schwelle Weiß, `fillHoles`), Sidecar-Cache `<bild>.freespace.json` (`getMotifMask`), Platzierung in Seiten-mm (`placementFromGeometry`, `placeMask`), Umriss je Zeile (`rowSpans`), freie Rechtecke, Kollision und Abstand (`checkRect`, `rectDistance`), Auflösung (`resolutionInfo`) |
| `imageFeatures.js` | Schwerpunkt, Saliency-Fokus mit Region und safeCrop, Hauptachse (PCA), Standlinie (untere Tangente), Kanten (Sobel + Hough), harte Außenkanten, Blickrichtung; Umrechnung in Seiten-mm (`placeFeatures`); Kurzfassung für das Modell (`featureSummary`) |
| `layoutScore.js` | Bewertung einer **Szene**: harte Regeln (`checkHardRules`) und Score (`scoreScene` = `scoreLayout`); Bilddaten für neue Geometrie (`placeImageData`); Original-Paarung für H4 (`originalPairing`, Skriptlabel `artworkSource`); Defaults `SCORING_DEFAULTS` |
| `layoutSolver.js` | Messplan und Pakete (`planMeasureJobs`, `batchJobs`), Textvarianten, Bild-Setups (`imageSetups`, prüft `minMotifVisible`), Kandidaten je Setup, Vorfilter, Szenenbau (`buildScene`), Bewertung, Merkmals-Distanz (`layoutFeatures`, `layoutDistance`), diverse Auswahl (`selectDiverse`), Polygon-Jobs, Spezifikation zum Anwenden (`toSpec`, `validateSpec`, `compareApplied`); Defaults `SOLVER_DEFAULTS` |

## Tools

| Tool | Zweck | Roundtrips |
|---|---|---|
| `get_layout_model({ pageIndex, layer?, configPath? })` | Format, aufgelöste Konfiguration (mit Quelle), Rollen/Rang/Lesereihenfolge/erlaubte Änderungen, Items mit Form, Stil und Schrift-Metriken, Bild-Basisdaten (+ gecachte Bildmerkmale) | 1 |
| `measure_text_table({ itemId, widths, pointSizes?, hyphenation? })` | Breiten × Schriftgrade × Trennvarianten; Spalten `[w, pt, hyph, lines, top, h, fb, lb, maxW, lastRel, hyphens, dashStarts, rag, overset]`; max. 240 Kombinationen | 1 |
| `measure_text_in_shapes({ itemId, shapes, pointSize?, hyphenation? })` | Text in Polygone laufen lassen (temporäres Duplikat, `entirePath`); max. 40 Umrisse | 1 |
| `analyze_image_free_space({ itemId, grid, whiteThreshold, occupiedRatio, fillHoles, useCache })` | Maske, Motiv-BBox, sichtbarer Anteil, Umriss je Zeile, 3 größte freie Rechtecke, max. Skalierung bei 200 dpi | 1 |
| `analyze_image_features({ itemId, whiteThreshold, axisTolerance, maxEdges, useCache })` | Fokus, safeCrop, Hauptachse, Standlinie, Kanten, Außenkanten, Blickrichtung | 1 |
| `check_motif_collision({ imageItemId, itemIds?, rects?, minGap })` | Textzeilen bzw. Rechtecke gegen das Motiv | 1 |
| `score_layout({ layers, pageIndex, configPath?, detail })` | Ebenen einlesen und bewerten (valid, Score, S1–S11, Verstöße); mit `detail` zusätzlich `margins` (je harte Regel Zustand violated/bind/ok/na/off, Messwert, Grenze, Formen) und `geometry` (Seite, Satzspiegel, Glyphen-Boxen, Motiv-Streifen, safeCrop) für Überlagerungen, Schwellen in `scoring.margins` | 1 |
| `artwork_solve({ pageIndex, sourceLayer?, count, apply, preview, layerPrefix, previewDir, previewDpi, returnCandidates, configPath, seed, dumpPath })` | kompletter Lauf | 7 |
| `artwork_apply({ candidates, layerNames, configPath? })` | Kandidaten anwenden, nachmessen, Abweichungen melden | 1 |
| `duplicate_items_to_layer`, `export_layer_preview` | Ebenen-Hilfen | 1 |

Kandidaten-Format (serialisierbar): `texts: [{ id, role, frame, shape?, pointSize, leading, leadingAuto, hyphenation, noBreak?, predicted: { lines, firstBaseline, lastBaseline } }]`, `images: [{ id, frame, imageBounds, effPpi, widthMm, motifVisible }]`, dazu `topology`, `score`, `breakdown`, `params`.

## Szene (Eingabe der Bewertung)

```
{ format, config,
  elements: [{ id, role, frame:[t,l,b,r], overset?, align?,
               lines:[{ top, bottom, baseline, x, width, text, hyphenated?, paragraphEnd? }],
               style:{ size, leading, font?, fontStyle?, color?, ink?, accent?, capHeight?, ascGlyph?, descGlyph? },
               original? }],
  images:   [{ id, role?, frame, imageBounds, effPpi?, motifRects?, motifFullArea?, features?, ink?, frameVisible? }] }
→ { valid, violations:[…], skipped:[…], score, breakdown:{ S1..S11:{ v, w, note } }, detail? }
```

Alle Längen in mm, Seitenkoordinaten, Rechtecke `[top, left, bottom, right]`. Eine Bewertung dauert etwa 0,4 ms.

## Regeln und Kriterien

**Gestaltung** (`design`, so auch im Regelspiegel oben): die Einstellungen für Anwender, übersetzt von `applyDesign` (layoutModel.js) in die Fachschlüssel; nur gesetzte Schlüssel wirken und gehen diesen vor.

| Schlüssel | Werte | wirkt auf |
|---|---|---|
| `imageCutout` | true / false | `imageCutout` (Bilder freistellen) |
| `imageShare` | small / medium / large | S7-Zielbereich (`scoring.imageShare.range`) und S7-Gewicht; „large“ wiegt S7 viermal so stark wie „medium“, denn die erreichbare Bildgröße begrenzen Textplatz und Auflösung, nicht das Ziel |
| `imageEdge` | typeArea / overhang / bleed | H14, `scoring.imageOverhang` (typeArea: 0), `solver.bleed` |
| `motifCut` | true / false | `allowMotifCut` |
| `logo` | top / corner / free | H15 mit `prefer` ['top'] bzw. [], free: H15 aus |
| `priceSize` | −1 … 1 | `roles.price.allow.pointSize` (je bis 30 %, 0 = fest) |
| `goals` | `order`, `space`, `proximity`, `balance` je 0–1 | Gewichte: Ordnung S1 + ½ S11, Luft S2 + S6, Nähe S3, Gleichgewicht S5 + ½ S10; fest S8, S4 und S9 aus |

Die Prüfgruppen der harten Regeln für die Anzeige stehen in `RULE_GROUPS` (layoutScore.js): Satzspiegel & Bildkante (H2, H6, H14), Nichts überlappt (H8, H9), Text sauber (H1, H3, H10, H11), Bild & Vorlage (H4, H5, H7, H12), Logo (H13, H15). Wählbar sind davon nur H14, H15 und die Strenge von H7 (über `design`); die übrigen hält der Solver per Konstruktion ein, sie zählen beim Bewerten von Hand-Layouts.

**Harte Regeln** (einzeln abschaltbar unter `scoring.rules`): H1 Übersatz · H2 Text im Satzspiegel (Zeilenbox, unten zählt die letzte Grundlinie, Unterlängen dürfen in den Rand) · H3 Preis einzeilig · H4 nur erlaubte Stiländerungen gegenüber dem Original · H5 ≥ minPpi · H6 Blitzer, nur an sichtbaren Bildkanten · H7 safeCrop sichtbar; mit `allowMotifCut: false` zusätzlich die ganze Motivfläche (≥ 99 %, ein Motiv, das nur die Bildkante berührt, gilt nicht als angeschnitten) · H8 Text ↔ Motiv · H9 Textüberlappung (Glyphen-Boxen) · H10 Strich am Zeilenanfang, kurze Trennung · H11 Lead-Rolle (Headline) zuerst · H12 sichtbarer Motivanteil ≥ `minMotifVisible` · H13 Logo unbeschnitten, im Satzspiegel, Abstand ≥ `minGap` zum Hauptmotiv (Text ↔ Logo prüft H8). · H14 alles im Satzspiegel: sichtbarer Bildbereich jedes Bildes und Logos, kein Anschnitt (Standard aus; eingeschaltet erzeugt der Solver keine Anschnitt-Varianten). · H15 Logo mit der Tintenbox in einer Satzspiegelecke; der Solver probiert nur die vier Ecken und nimmt die Seiten aus `prefer` (Standard `['top']`), sobald dort eine gültige Position frei ist.

**Bildüberstand** `scoring.imageOverhang` (0–0,25, Standard 0,05) steuert, wie weit Bilder über die Satzspiegellinien ragen, als Anteil ihrer sichtbaren Breite bzw. Höhe. Der Solver setzt jedes Bild, das an einer Satzspiegellinie liegt (Seiten ohne Anschnitt), genau um diesen Anteil darüber hinaus; 0 = bündig. In der Bewertung ist der Wert die Grenze für H14, H6 wertet eine sichtbare Kante in diesem Streifen nicht als Blitzer, und S1 zählt die Linie Satzspiegel + Überstand für Bildkanten als Ausrichtungslinie.

**Ausschnitt der Vorlage:** Der sichtbare Teil des Bildes in der Vorlage (Rahmen ∩ Bild auf der Quell-Ebene) ist die Obergrenze: Der Solver zeigt nie mehr davon. Mit Freistellung werden Maske und Merkmale (Motiv, Fokus, Standlinie) auf diesen Ausschnitt beschnitten, in `artwork_solve` wie in `score_layout`; ohne Freistellung ist der Ausschnitt das Rechteck. Den Ausschnitt bestimmt also der Anwender in der Vorlage.

**Schriftgrad-Spielraum** `roles.<rolle>.allow.pointSize`: Anteil (0,15 = ±15 %) oder Bereich `[min, max]`, z. B. `[0, 0.3]` = nur größer bis +30 %, `[-0.3, 0]` = nur kleiner. Gilt auch für den Preis (keepTogether): Der Solver misst ihn dann in bis zu drei Größen und probiert jede an allen Preis-Ankern; H4 prüft den Bereich.

**Bild links/rechts:** Neben den festen Bildzonen (`solver.splits`, Anteil der Satzspiegelbreite) erzeugt der Solver eine Zone, die so breit ist wie das größte Bild bei `minPpi` und Satzspiegelhöhe; die Textspalte bekommt den Rest (z. B. Buchcover mit wenigen Pixeln). Das Bild steht in seiner Spalte auch oben, der Preis-Anker `underImage` setzt den Preis darunter, bündig mit der Außenkante des Bildes; das Logo erreicht die freie Ecke unter dem Bild über H15.

**Logos** (Rollen aus `solver.logo.roles`): Der Solver bewertet zuerst ohne Logo und setzt es danach in die besten Kandidaten (`refine` gesamt, `perTopology` je Topologie). Mit H15 (Standard) nur in den vier Satzspiegelecken, sonst liegen die Positionen auf Gestaltungslinien – senkrecht Satzspiegel-, Textspalten- und Motivkanten, waagerecht Satzspiegel, Versalhöhe und letzte Grundlinie der Texte, Motivkanten, Standlinie –, in Originalgröße (nur mit `roles.logo.allow.scale: true` in den Skalierungen `scales` bis `minPpi`), mit Abstand `gap` zu Text und Motiv. Je Kandidat werden bis zu `maxPlacements` Positionen (vorsortiert nach Balance, reihum je Position) voll bewertet; die beste gültige bleibt. Kandidaten ohne Platz entfallen schon vor der Bewertung. Beim Anwenden kommt das Logo nach vorn (`zOrder: 'front'`), das Hauptbild nach hinten.

**Score** (Gewichte 0–1 unter `scoring.weights`, 0 schaltet ein Kriterium ab; Standard S1 1, S10 0,25, S4 und S9 0, übrige 0,5; mit `design.goals` aus den Zielen): S1 Ausrichtung (bündige Kanten je Element und Achse auf gemeinsamen Linien, Ruhe über Zahl der Fluchtlinien, Abzug für Beinahe-Treffer, Bonus für Wunsch-Ausrichtungen) · S2 Abstands-Rhythmus (Modul) · S3 Gruppierung · S4 Hierarchie (Rangkorrelation optisches Gewicht ↔ Rang) · S5 Balance (Ellipse um die Seitenmitte) · S6 Weißraum (eingeklemmte Lücken, größtes Loch) · S7 Bildanteil (gleitend ab 5 %) · S8 Typografie (Zeichen pro Zeile nur bei mehrzeiligem Text) · S9 Lesefluss (Z-Muster, `readingOrderFlexible`) · S10 Blickrichtung · S11 Randbindung (Anteil der vier Satzspiegelseiten, an denen ein Element anliegt oder hinausragt; Lead-Rolle hängt oben am Satzspiegel bzw. mit höchstens `aboveGap` unter dem Element darüber in ihrer Spalte, Abfall über `falloff` mm; `scoring.edges`). Fehlen Daten, ist ein Kriterium `null` und fällt aus der Gewichtssumme.

## Konfiguration (`artwork.config.json`)

Suche: Parameter `configPath` → Ordner des Dokuments und Elternordner → Env `ARTWORK_CONFIG` → eingebaute Defaults. Schlüssel: `design` (s. Gestaltung), `imageBleed`, `minPpi`, `edgeTolerance`, `allowMotifCut`, `imageCutout`, `minMotifVisible`, `spacing`, `sourceLayers.exclude`, `hyphenation`, `roles` (Rang, `readingOrder`, `readingOrderFlexible`, `allow`), `match` (geordnete Erkennungsregeln), `scoring` (Regeln, Gewichte, Parameter je Kriterium), `solver` (überschreibt `SOLVER_DEFAULTS`, z. B. `diversity`). Kommentare stehen in `$…`-Schlüsseln.

**Bilder freistellen** (`imageCutout`, Standard `true`): Mit `false` entfallen Motivmaske und Merkmalsanalyse für Bilder (nicht für Logos). Das Bild gilt als Rechteck seines sichtbaren Ausschnitts im Layout (Cover, Fotos mit Hintergrund): Der Solver skaliert und verschiebt diesen Ausschnitt als Ganzes, der Rahmen zeigt nie mehr vom Bild, Overlay-Varianten (Text auf dem Bild) entfallen, und die Bewertung behandelt die Rahmenkanten als sichtbar (H6, S1).

## Bridge, Plugin und Dialog-Schutz

- `ScriptExecutor.executeViaUXP` kapselt jeden Aufruf mit `wrapWithDialogGuard`: `userInteractionLevel = NEVER_INTERACT`, Rückstellung im `finally`. Bei `ECONNRESET` wird einmal neu verbunden.
- Das Plugin (`plugin/index.js`, Version 1.1.0) unterdrückt Dialoge zusätzlich und verwirft Aufträge, deren Frist abgelaufen ist.
- Die Bridge (`bridge/server.js`) meldet einen Timeout als vermutlich offenen Dialog, merkt sich die Blockade und prüft vor weiteren Aufrufen 3 s lang; `/status` zeigt `busy`, `blocked`, `plugin`, mit `?probe=1` zusätzlich `responsive`.
- Nach Änderungen an Bridge oder Plugin: Bridge neu starten bzw. Plugin im UXP Developer Tool neu laden. Nach Änderungen an `src/`: MCP-Server neu verbinden.

## Tests

`node tests/<datei>.js` – alle offline:

| Test | Inhalt |
|---|---|
| `test-layout-model.js` | Konfiguration, Rollen, Tabellen, Polygone |
| `test-image-mask.js` | Maske, Platzierung, Kollision (löscht den Sidecar-Cache des Testbilds) |
| `test-image-features.js` | synthetische Bilder und Testbild aus `artworker` |
| `test-layout-score.js` | jede Regel H1–H15, jedes Kriterium S1–S11 |
| `test-layout-solver.js` | Generator, Anker, Logo-Platzierung, Auswahl, Vielfalt (deterministisch per `seed`) |

Die übrigen Tests in `tests/` laufen live gegen das aktive Dokument und verändern es.

## Grenzen

- Bildanalyse setzt Freisteller auf Weiß voraus. Bei randvollen Fotos gilt das ganze Bild als Motiv, Standlinie und Außenkanten sind bedeutungslos.
- Gedrehte Bilder und Textrahmen werden nur gewarnt bzw. abgelehnt.
- Messung kostet etwa 50 ms pro Probe; höchstens 60 Proben pro Skript (`solver.measure.maxProbesPerScript`), sonst drohen Bridge-Timeouts und InDesign-Hänger.
