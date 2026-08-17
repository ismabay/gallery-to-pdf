# Gallery-to PDF — Eagle Plugin

Exports selected images or the currently open Eagle folder as a Grid /
Justified / Waterfall contact sheet, page by page, to PDF, JPG, or PNG.

## What's new in this version

- **Custom page size** — a third "Custom" option next to Letter/A4, with
  Width/Height (mm) fields and quick-fill buttons for common ratios
  (4:3, 3:2, 16:9, 1:1).
- **Export destination:** by default, the result is **added directly into
  Eagle as new item(s) in whatever folder is currently open**
  (`eagle.item.addFromPath`), no file dialog needed. Check **"Save outside
  Eagle"** on the export screen to instead pick a folder on disk (old
  behavior — never overwrites a previous export, adds `(1)`, `(2)`, etc.).
  If no Eagle folder is currently active, it automatically falls back to
  the disk-save dialog.

## Also included from earlier fixes

- Manifest uses Eagle's real schema (`main` is `{url, width, height}`).
- Eagle API calls wait for the `plugin-create` event.
- "Entire folder" uses the folder currently open/selected in Eagle
  (not a dropdown of every folder), with an **Include subfolders** option.
- Layout and Crop are icon pickers.
- PDF/AI/EPS/PSD/TIFF/video and other non-browser-renderable files use
  Eagle's generated thumbnail instead of the original; if no thumbnail
  exists, the item is dropped — no empty gap in the layout.
- Preview always shows the whole page, scaled to fit — never cropped or
  scrolled.

## Install

1. Eagle → Plugins → Developer Options → **New Plugin** (let Eagle generate
   its own `id` — never edit it by hand). The id baked into this package's
   manifest.json is `663e79b8-0a73-446f-ac91-4024c60d8b9a`.
2. Copy `index.html`, `js/`, `lib/`, `logo.png`, `manifest.json` into that
   plugin's folder.
3. Quit Eagle fully (**Cmd+Q**), reopen, run the plugin.

## Eagle API note

These calls live only inside `getSelectedImages()`, `getCurrentFolderImages()`,
`getActiveFolder()`, `pickOutputFolder()`, and `exportIntoEagle()` in
`js/main.js`:

- `eagle.item.getSelected()`
- `eagle.item.get({ folders: [...] })`
- `eagle.item.addFromPath(path, { name, folders })`
- `eagle.folder.getSelected()`
- `eagle.folder.getAll()` (only when "Include subfolders" is checked)
- `eagle.dialog.showOpenDialog({ properties: ['openDirectory'] })`

If your Eagle version names any of these differently, that's the only place
to change. Layout math and canvas rendering don't touch Eagle at all.

## File structure

```
manifest.json
index.html          (CSS included, single-file UI)
js/main.js
lib/jspdf.umd.min.js   (vendored, works offline)
logo.png
```

## Settings

- **Source:** Selected images / Entire folder (+ Include subfolders)
- **Page:** Letter, A4, or Custom (mm, with 4:3 / 3:2 / 16:9 / 1:1 presets),
  portrait/landscape
- **Grid:** 1–10 columns, 1–10 rows (page capacity in Grid; used as a
  target column count in Justified/Waterfall)
- **Layout:** Grid / Justified / Waterfall (icon picker)
- **Crop:** Fill / Fit — Grid only (icon picker)
- **Spacing:** 0–20 mm
- **Image captions:** on/off, filename on one line
- **Destination:** Eagle's active folder by default, or "Save outside
  Eagle" for a disk folder

Export DPI 200 (`EXPORT_DPI` in `js/main.js`), preview DPI 90
(`PREVIEW_DPI`) — both are constants, adjustable.
