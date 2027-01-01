# Sandbox upgrade: changes, tests, limitations

## What changed (one commit each)

| Commit | Change |
|---|---|
| c735770 | Interchange placement is planned on a copy, validated, then applied in one undo step. If it fails, the network is unchanged. Roads in the footprint block placement, and Shift+click replaces them. Ports fit curved motorways, elevation follows the road, and crossings at a different height are never joined. |
| c270400 | Curved roads leave and enter dead ends along the existing road's tangent, with no kink. |
| cc43834 | Bottom dock with categories (Select 1, Roads 2, Interchanges 3, Demolish 4, Zoning 5, Transit 6, Capture 7, Traffic 8) and a strip of sub-options per tool. View options moved into a popover. Tool settings are remembered in localStorage (`viaform.ui`). |
| 4e98254 | Cursor readout while building: length, bearing, grade, height, cost, snap target. It's coloured for ok, snapped, advisory or invalid. Warnings go in a compact panel you can expand. |
| 8a29ba8 | Eased zoom centred on the cursor, a Zoom speed setting, a *Go to…* menu for each town, and Home for the whole region. |
| b33628c | Upgrade brush (Roads → Upgrade, or U): click or drag to give roads the selected type and lanes in place, in one undo step. |
| 5440cfb | Bridge piers (columns in the exploded view, E), plus +N m / −N m height tags on bridges and tunnels at close zoom. |

These already existed and were kept: draw order by level, dashed tunnels, layer isolation and ghosting (View), the exploded view, the segment inspector (type, lanes, reverse, speed, median, toll, lane use), the lane-connection editor, the 3D mode, chunked road caching and viewport culling.

## Test results

- `npx vitest run`: 44 passed. New tests cover atomic placement, preserving a nearby collector, refusal leaving the network unchanged, replace only on request, smooth splices, elevated motorways, no joins across heights, every preset in open land, smooth dead-end continuation and `upgradeSeg`.
- `npx tsc --noEmit`: clean at every commit.
- Browser (localhost dev build, region with eight towns):
  - Diamond and trumpet on a curved motorway: an overlap was refused with the network unchanged. Shift+click built it, undo restored the exact network JSON, and redo rebuilt it.
  - Readout, warnings, dock, traffic inspector and Go to town all work.
  - Upgrade brush with the U shortcut works.
  - A bridge at 14 m and a tunnel at −10 m rendered with piers, tags and dashes.
  - Undo and redo of a scripted edit matched the network exactly. Saving, reloading the page and loading the save kept the edit.
  - Frame time with the whole region in view: 16.7 ms median, 17.9 ms p95 (780 segments).

## Known limitations

- There is no terrain tool, so the Terrain category was left out of the dock.
- There is no parallel-carriageway tool. To get a divided road, draw two one-way roads.
- Reverse only applies to one-way roads.
- The road tool's advisories are computed on a temporary network, so they miss crossings with existing roads.
- The interchange plan re-runs on every pointer move. It hasn't been profiled on very dense networks.
- Control-point handles exist only in the Select tool. There's no multi-point spline tool.
- The browser playtest used the generated eight-town region and its existing highways. A full hand-built motorway ring around all eight towns was not drawn.
- Vite hot reloads reset the running game, so save before editing code.
