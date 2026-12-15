# Notes for AI assistants

Start here, then read `README.md` (features and file layout) and, for cut planner work, `docs/large-spinner-plan.md` (design decisions and phase history).

## What this is

A static web app for designing counter-rotating kinetic wall spinners (`designer/index.html`) and splitting large ones into laser-bed-sized pieces (`designer/cutplan.html`). Plain HTML, CSS and JavaScript: no build step, no npm, no tests, no dependencies. `designer/` is deployed as-is to GitHub Pages on push to `main`.

## Running it

`.claude/launch.json` has a `designer` config (python `http.server` on port 5173, serving `designer/`). Use it with `preview_start`. If you add a temporary config for a different port, revert `.claude/launch.json` afterwards.

Check syntax after editing JS with `node --check designer/js/<file>.js`. There's nothing else to run.

## Code structure

- Each `js/*.js` file is an IIFE that hangs its API on a global: `G` (geometry.js), `Units` (units.js), `WS` (state.js: `WS.S` is the live state, plus `presets`, `defaultDesign`, `normalizeDesign`), `R` (render.js), `CutPlan` (cutplan-engine.js). Script order in the HTML matters; see the `<script>` tags at the bottom of each page.
- Coordinates are millimetres, origin at the disc centre, **+y points down**. The master arm is drawn pointing up (-y, 12 o'clock) and repeated `disc.spokes` times. Shapes with `cut: true` are cutouts, repeated `disc.cutouts` times instead.
- Millimetres are the only stored and typed unit; inches are display only. Put `data-mm` on a new mm number box to give it an inch note, and use `Units.mm()` / `Units.size()` in text.
- Boolean geometry is **raster-based on purpose**: discs are painted to a canvas (`R.paintDisc`) and traced with marching squares (`R.marchLoops`, `R.classifyLoops`). Don't add a polygon-clipping library; extend the paint/mask step instead.
- Designs are `.spinner.json` (`format: "wall-spinner-design"`); old files go through `WS.normalizeDesign`, so add defaults there when adding a design field.
- Colours on a design are cosmetic only; the cut planner ignores them.

## Cut planner specifics

- `CutPlan.split(design, plan)` does the heavy work (several seconds on big designs) and returns `{classes, pins, warnings, sym, arms, ...}`. `CutPlan.nest` places instances on sheets; `sheetSVG` / `sheetDXF` / `zip` export.
- Pieces are grouped into **classes** of rotated copies; one representative per class is traced at 0.08 mm and rotated for the rest. Symmetry `sym` = gcd(arms, cutout repeats); outside the cutouts' reach (`CutPlan.cutoutReach`) features repeat per arm (`arms`) instead.
- Joints are mask operations applied in `paintBand` (`joints.ops`, `seams`, `wedge`, `cuts`), not post-processing on outlines.
- Plan settings: defaults come from `CutPlan.defaults()` in the engine; `mergePlan` in `cutplan-app.js` fills them into saved settings and `.cutplan.json` files. A new nested object needs its own `Object.assign` line there, and a new per-layer field needs a fallback in the `layers.forEach`, or older saved plans will crash the page.
- The app runs `compute` through rAF with a setTimeout fallback, because rAF doesn't fire while the tab is hidden.

## Testing in the browser

- Load a test design by writing JSON to `localStorage['wall-spinner-designer:cutplan-design']` and opening `/cutplan.html`. `WS.defaultDesign()` scaled up (e.g. to 900–1220 mm) is a good base.
- You can call `CutPlan.split(...)` directly from `javascript_tool`, but long runs can time out the tool: run split and nest in separate calls.
- Clear `wall-spinner-designer:cutplan-settings` after testing so the user's planner opens on defaults.

## Conventions

- Keep files small-ish and in the existing style: 2-space indent, single quotes, LF line endings (git warns about CRLF on Windows; that's expected).
- User-facing text is plain and short; docs use British spelling for "colour" to match the UI.
- `documents/`, `inspiration/` and `currentRealWorldWallSpinner.jpg` are the owner's personal files and are git-ignored; don't commit them.
