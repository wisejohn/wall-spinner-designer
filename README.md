# Wall Spinner Designer

An interactive playground for designing counter-rotating kinetic wall spinners. Two identical discs are mounted on one axle, with the back disc flipped. You draw one arm, and the app repeats it around the hub, animates both discs, and exports cut files.

The app is plain HTML, CSS and JavaScript. It has no build step and no dependencies.

## Run it

Serve the `designer/` folder with any static web serverr:

```powershell
python -m http.server 5173 --directory designer
```

Then open http://localhost:5173. Or use the live version at https://wisejohn.github.io/wall-spinner-designer/. Opening `designer/index.html` directly from disk also works.

## What it does

- **Arm editor**: you draw the master arm at 12 o'clock and the other arms follow live.
  - **Pen** (`P`): click to place corners, or drag to place curve points. Click the first point to close the shape into a filled outline. Press Enter or double-click to finish an open stroke.
  - **Brush** (`B`): drag to draw freehand. The result is a variable-width stroke with editable nodes. Pen pressure is used if your device has it.
  - **Outline** (`L`): drag to draw a freehand closed shape.
  - **Select** (`V`): drag nodes, Bézier handles and width diamonds. Double-click a curve to add a node. Double-click a node to cycle it through smooth, corner and sharp.
  - **Mirror** (`M`): makes a part symmetric about the arm's axis.
  - **Paint mode** (`R`): edit the arm as pixels when curves are awkward. The arm's shapes become a bitmap you can paint (`B`) and erase (`E`) on any arm, with brush size (`[` `]`), an optional mirror (`M`) and its own undo. The painting shows live on every arm and in the preview. **Done** (`Enter`) traces it back into outline shapes, with a **Smoothing** setting and a red outline preview showing the curves it will make. Holes are kept. **Cancel** (`Esc`) restores the arm. Hub cutouts are not affected.
  - **Presets**: hooked blade, swirl, two-segment arm, tapered spoke, petal loop, sweep blade and mirrored leaf.
- **Trace image**: load, drop or paste an image (such as a photo of a spinner you like) to show under or over the arms while you draw. Line it up with three clicks: **Centre** (click the hub), **Outer edge** (click an arm tip so it scales to the disc diameter) and **Arm to 12** (rotates the image so an arm points up). You can also set opacity, width, rotation and offset by hand. The image is remembered in the browser and can be saved inside the design file.
- **Hub cutouts**: tick **Cutout** on any shape (or **Draw cutouts** before drawing) to subtract it from the disc instead of adding it. Cutouts repeat around the centre on their own count (**Cutout repeats** in the Disc card), independent of the arm count. A few cutout presets are in the Presets card. They show in the preview and in every export.
- **Radial colour**: in the preview and editor, each disc can fade from an inner colour to an outer colour, with an adjustable change point and blend.
- **Disc settings**: number of arms, diameter, hub, axle hole, optional outer rim, trim to diameter, material thickness and a mounting bolt circle.
- **Dual-disc view**: shows the flipped back disc behind the front one at any offset angle. It can appear in the editor, in the side preview, or in a large preview (`Tab`).
- **Animation** (`Space` to play or pause):
  - Constant counter-rotation.
  - **Yo-yo**: ramps up, holds at speed, ramps down, pauses, then reverses.
  - Pendulum (sine).

  A speed-profile graph shows where you are in the cycle.

- **Connectivity check**: the status bar warns when arms don't connect to the hub, because those pieces would fall out when cut.
- **Design library** (`Ctrl+Shift+L`): keeps named designs in the browser with thumbnails. Save, overwrite, rename, duplicate and delete them, open one into the editor or the cut planner, and export or import the whole library (or single entries) as JSON. The trace image is only stored when **Save in file** is ticked, because images are large.
- **Save and open**: saves designs as `.spinner.json` files. Open them again, or drag one onto the window. The app also autosaves in the browser and has undo and redo.

## Export

| Format      | Use                                                                                                                                                                          |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SVG         | Laser cutting. One merged hairline cut path in mm, with an option for 2 copies side by side. A filled variant is available for vinyl or CNC preview.                         |
| DXF (R12)   | Laser cutting or CAD. Closed polylines on a `CUT` layer, in mm.                                                                                                              |
| STL         | 3D printing. A watertight solid extruded to the material thickness.                                                                                                          |
| OpenSCAD    | Editable 3D source (`linear_extrude` of the outline).                                                                                                                        |
| Print / PDF | A paper cutting template at true scale. Large discs are tiled across Letter, Legal, Tabloid, A4 or A3 pages, with overlap bands, registration marks and a 50 mm scale check. |
| PNG         | Image of the preview.                                                                                                                                                        |

### Cut planner (large spinners)

**Cut planner** in the top bar opens `cutplan.html` with the current design (it can also open a `.spinner.json` file or a library entry). It splits each disc into pieces that fit a small laser bed (default 600 × 500 mm of a 2 ft panel), for building spinners up to about 4 ft from two laminated 3 mm layers:

- **Ring seams per layer**, staggered between the face and back layers so the overlap forms a glued lap joint. Pieces that are rotated copies of each other are detected, so every arm piece is identical.
- **Decorative dovetail joints** on the face layer's seam: one tab per arm crossing, aimed along the arm and sized from its width, with a socket at the chosen clearance and rounded corners so it seats. A **test coupon** (four clearances plus a pin-hole gauge) checks the fit and kerf before the real cut.
- **Nesting** one layer at a time onto as few panels as possible, keeping the grain true (pieces only turn 180°, or within an optional grain tolerance). An option keeps each disc on its own panels; **maximum packing** mixes face and back pieces on the same panels instead (both layers must be the same stock).
- **Engraved labels**: the piece ID and an arrow to the disc centre, as single-stroke lines on the glue face only (the face layer is cut flipped if you label it).
- **Sheet report**: panels, average use, cut and engrave length and an estimated laser time. **Download all** saves one ZIP with every sheet as SVG and DXF, a CSV report, the test coupon and the plan.
- **Inset pad joints** (optional): the arm piece carries a flat-bottomed pad sunk into the core, so the joint line is a straight chord inside the core with the tab hooking up into the pad. Tabs can be dovetails or round knobs.
- **Drawn cut lines**: draw a cut across one arm on the split view (click points, double-click to finish) and it's copied to every arm, with an optional tab pointing away from the centre and a pin either side. Leave a layer's ring seams empty to split it with drawn cuts alone.
- **Sector seams** for rims and other bands with pieces too big for the bed: the fewest sectors that fit, at the angles that cut the least material, with the back layer offset by half a sector.
- **Stiffness warning** when the arms reach far past the core for their width, and an **exploded 3D view** of every piece.
- **Alignment pin holes** through both layers, in the lap band and just past the outer seam. Rim sectors get pins either side of each seam.
- **Kerf compensation**, a fit check against the bed, weight estimates, and **nesting** onto as few panels as possible (pieces keep their grain direction and can turn 180°).
- **SVG / DXF per sheet** (red = cut, blue = engraved labels on the back layer). The back disc can be cut mirrored.

Plans save as `.cutplan.json`. The full plan is in [docs/large-spinner-plan.md](docs/large-spinner-plan.md).

### How the cut outline is made

The app merges the hub, every arm, the rim, and the holes into one outline. To do this, it paints the disc at about 0.08 mm per pixel. It then traces the edge with sub-pixel marching squares and simplifies the result to within about 0.03 mm.

So the exported file always matches what you see on screen, with no polygon-boolean library. Kerf compensation isn't applied yet, so set that in your laser software.

## Layout

```
designer/                 the app (this folder is what GitHub Pages serves)
  index.html              designer page
  cutplan.html            cut planner page
  css/app.css             designer styles
  css/library.css         library dialog
  css/cutplan.css         cut planner styles
  js/geometry.js          vectors, Béziers, stroke→outline, simplification
  js/units.js             inch readouts beside the millimetres (shared with the planner)
  js/earcut.js            polygon triangulation for STL
  js/state.js             design model, presets, undo/redo, autosave
  js/render.js            disc painting + cut-outline tracing (shared with the planner)
  js/reference.js         trace image: load, align, draw
  js/editor.js            editor canvas and drawing tools
  js/paint.js             paint mode: bitmap brush/eraser, traced back to shapes
  js/preview.js           counter-rotation animation
  js/export.js            SVG / DXF / STL / SCAD / PNG / print template
  js/ui.js                panels, shortcuts, boot
  js/library.js           design library dialog
  js/cutplan-engine.js    planner: split, joints, kerf, nesting, labels, SVG/DXF/ZIP
  js/cutplan-app.js       planner page UI
docs/large-spinner-plan.md  design notes and phase history for the cut planner
testapps/                 earlier experiments, not used by the app
untitled-spinner.*, tranquil.*  sample exports
documents/, inspiration/  personal files and reference images (git-ignored)
```

## Deploying

Pushing to `main` with changes under `designer/` runs `.github/workflows/pages.yml`, which publishes the `designer/` folder to GitHub Pages.

## Browser storage

Everything stays in the browser's `localStorage` under keys starting `wall-spinner-designer:` (`autosave`, `library`, `library-current`, `reference`, `collapsed-cards`, `cutplan-design`, `cutplan-settings`). Clear them to reset the app.
