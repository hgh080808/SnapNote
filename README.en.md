# SnapNote (tentative name) 简记

[**简体中文**](README.md) ｜ **English**

> Turn classroom blackboard photos into editable notes in bulk · Works offline · Windows x64

**SnapNote** is a desktop tool for teachers and students: take photos of blackboard / whiteboard work, import them in bulk, and get automatically recognized, editable notes. With cloud AI enabled, math formulas are converted to KaTeX equations (instead of garbled images), and AI can fill in content blocked by the lectern or cropped at photo edges, then review the transcription error by error. **The pure offline mode does text recognition only (plain-text output, no formula conversion)**. Results export to Markdown / Word / plain-text files; PDF is produced via the print dialog ("Save as PDF", single note only).

**All photos and notes stay on your device** (IndexedDB) — nothing is uploaded to a server. Cloud AI is strictly opt-in.

---

## Use Cases

| Scenario | How it helps |
|---|---|
| **University lectures (core use case)** | For courses full of formula derivations on the board — calculus, linear algebra, probability, physics, analog/digital electronics — snap a few photos after class and import. **LaTeX conversion of formulas relies on cloud AI**: common undergraduate notation (∫ integrals, fractions, matrices, piecewise functions, Greek letters) mostly converts correctly, and analog/digital notation (gain, reactance, transfer functions, Boolean expressions, truth tables, Karnaugh maps) has matching palette templates. Every full-page derivation will still contain some recognition errors — confirm them with the error-review list and fix visually in the formula editor. Circuit diagrams can be redrawn as **editable vector graphics** with the built-in editor; waveforms and existing circuit photos are cropped from the photo and inserted inline. Both travel with Word / PDF exports, and nearby labels are transcribed separately as editable text. |
| **Secondary-school teachers** | Archive each lesson's board work into library folders; at term's end, batch-export Word handouts / revision sheets. A semester of board work becomes ready-made course material. |
| **Exam prep / self-study** | Photograph derivations on library blackboards or formula-heavy courseware screens. AI infers and suggests steps hidden by hands, the lectern, or cropped edges (**guesses may be wrong — confirm item by item**; it does not recover the actual board). |
| **Meeting / training whiteboards** | After a brainstorming or sketching session, photos become full-text-searchable text — no more zooming into images to decipher what was written. |
| **Digitizing handwritten handouts** | Photograph handouts and workbooks. Printed / regular text works fine offline; **the local engine struggles with handwriting — enable cloud AI**. |

**Works best** with neat, clearly organized board writing (exactly what classroom teaching produces). **Quality drops** with heavily scrawled personal notes, vertical or mixed layouts, and poorly lit photos. For maximum accuracy, enable cloud AI recognition in Settings.

> Not yet available: iOS / Android (planned). Current release targets Windows 10/11 x64.

---

## Features

### 🧭 Workbench: a three-step, one-screen workflow
1. **Import photos**: single or bulk import; each import is automatically grouped into a "photo folder" (batch).
2. **Convert to text**: one click on "Start conversion" runs *text recognition → AI gap filling → AI error review* in sequence. Gap-filling and error review each produce a suggestion list; nothing is written into the note until you check and confirm each item.
   - Step 2 also has three parallel buttons: **Re-recognize** (run the cloud model again), **Fill gaps**, and **Review errors** — each can be re-run independently at any time.
   - Automatic refinement can be turned off in Settings.
3. **Export**: choose Markdown / Word / plain text, pick a library folder, and export to a local directory (a `SnapNote Export-YYYYMMDD-HHMM` folder is created automatically). Choosing PDF opens the print dialog — "Save as PDF", single note only.

### 🧮 Visual formula editing (tap to edit)
- Converted formulas are shown fully rendered. Click text to type with the keyboard; **click the small icon at the end of a formula** to open the editor, then click a position in the formula to edit it — no LaTeX knowledge required. Known limitation: **the caret cannot enter the numerator/denominator of an existing fraction**; edit fractions by inserting a new one or switching to source mode.
- A grouped symbol palette: trig / inverse trig / hyperbolic / exponential & logarithmic / limits & extrema, integrals & derivatives, Greek letters, set relations, structural templates (matrices, piecewise), and electronics (analog gain / reactance / transfer functions, digital logic / truth tables / Karnaugh maps), with a clean, uniform key layout.
- Common OCR artifacts (broken `$$` delimiters, cross-line formulas) are fixed automatically; a syntax error highlights the whole row and explains what's wrong — without dumping source code at you.
- Power users can toggle LaTeX source editing with one click.

### 🔌 Circuit diagram editor
- "＋ Draw circuit" on each page opens the editor: 19 component types (resistor / capacitor / inductor / switch / diode / LED / transistor / op amp / power / ground / logic gates) placed on a canvas, wires drawn by dragging from a pin dot, with reference/value editing, rotation, undo and redo.
- The diagram is **drawn by code from netlist data**, not by AI — clean lines, sharp at any zoom, and changing a parameter redraws the whole thing. The saved diagram appears inline in the note; click ✎ to edit it again.
- Diagrams export to Markdown / Word / PDF as vector SVG and are never sent to the AI refinement models.

### 📈 Function graphs
- "＋ Function graph" on each page opens the editor: type an expression like `sin(x)`, `x^2` or `1/x` and the plot is drawn live; up to 5 curves can be overlaid for comparison.
- Expressions are evaluated by a built-in parser (not `new Function`): `+ - * / ^`, parentheses, `sin/cos/tan/asin/acos/atan`, `sqrt/ln/log/exp/abs/sign`, constants `pi/e`, and more. Invalid expressions are highlighted and must be fixed before saving.
- Adjustable x/y ranges, grid toggle, per-curve color and visibility. Asymptotes (e.g. `tan`) and out-of-domain segments (e.g. negative `sqrt(x)`) are split rather than connected, so no false lines appear.
- The plot is generated as vector SVG from data — sharp at any zoom, exported with Markdown / Word / PDF. Click ✎ to return and redraw by editing the expression.

### 🖼 Photo figures (waveforms / existing circuit photos)
- Regions classified as `figure` are cropped from the photo and inserted inline; "＋ Insert image" on each page also adds a file.
- These are **crops of the original photo**, not editable graphics. Use the circuit editor above for diagrams you want to change.

### 🗂 Library
- Organize past notes into **folders**: create / rename / move; double-click a card to jump straight back into editing.
- Keyword search and multi-select **save to disk** (batch export in the chosen format; PDF cannot be batch-exported).

### 🔍 Recognition engines
- **Local offline engine (default)**: PP-OCRv4/v5 (PaddleOCR) with Tesseract.js fallback, automatic warm-up on launch and a live status indicator. **Text recognition only, plain-text output** — no formula conversion; suitable for text-dominant board work and handouts.
- **Cloud AI (optional — the source of formula capability)**: Zhipu `glm-4.6v-flash` converts formulas to LaTeX and performs gap filling and error review. It is a lightweight vision model: common undergraduate math notation works well, but **dense, complex derivations will contain recognition errors** — that's why every round presents results as a suggestion list you confirm item by item. Without an API key the entry points are hidden — photos are never uploaded silently.

### 🎨 Extras
- Collapsible sidebar (icon-only when collapsed; Ctrl+B toggles, Ctrl+1/2/3 switch pages).
- Batches are fully isolated: starting a new round never carries over the previous round's artifacts.
- All data stored locally, with a "wipe all data" entry in Settings.

---

## Download

Grab the latest `SnapNote-Windows-x64-*.zip` from the [Releases](https://github.com/hgh080808/SnapNote/releases) page (currently v1.2), extract, and run `简记 SnapNote.exe` (portable, no installer; Windows 10/11 x64). Local builds are in `dist/`. See the [Changelog](CHANGELOG.md) for what changed in each version.

> An Android version is planned but not yet released.

## Quick Start

1. Open the app → Workbench → import board photos in step 1.
2. Click "Start conversion" and wait for recognition + AI refinement; confirm the gap-fill / error-review suggestions round by round.
3. In step 3, choose a format and a library folder, then export. The note is also saved to the Library automatically.

To enable cloud AI and automatic refinement: Settings → Cloud AI card → enter your Zhipu API Key and check "Enable cloud AI recognition" and "Auto gap-fill & error review after conversion".

## Development

```bash
npm install          # install dependencies (Electron 28, tesseract.js)
npm start            # launch with electron .
```

- Main process: `electron-main.js`; renderer: `index.html + app.js + styles.css`.
- The offline OCR engine and fonts live in `vendor/` (KaTeX, PP-OCR runtime) — fully offline after cloning.
- `sw.js` is the PWA Service Worker cache; under Electron the app loads via a custom `app://` protocol.

## Project Structure

```
snapnote-app/
├── electron-main.js   # Electron main process (window, save dialog, export directory)
├── electron-preload.js
├── index.html / styles.css
├── app.js             # All renderer logic: workbench, formula editor, library, AI suggestions
├── cloud-ocr.js       # Cloud recognition / gap filling / review (Zhipu glm-4.6v-flash)
├── ppocr.js           # Local PP-OCR engine integration
├── layout.js          # Desktop layout
├── sw.js              # Service Worker cache
└── vendor/            # KaTeX, PP-OCR runtime & models (offline-ready)
```

## Privacy

- Photos, notes, and library data are stored exclusively in local IndexedDB; deleted items cannot be recovered.
- Photos are sent to the Zhipu API only after you explicitly configure a key and enable the corresponding feature.

## License

[MIT](LICENSE)
