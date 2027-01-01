# Sandbox upgrade: changes, tests, limitations

## What changed (one commit each)

| Commit | Change |
|---|---|
| c735770 | Interchange placement is planned on a copy, validated, then applied in one undo step. If it fails, the network is unchanged. Roads in the footprint block placement, and Shift+click replaces them. Ports fit curved motorways, elevation follows the road, and crossings at a different height are never joined. |
| c270400 | Curved roads leave and enter dead ends along the existing road's tangent, with no kink. |
| cc43834 | Bottom dock with categories (Select 1, Roads 2, Interchanges 3, Demolish 4, Zoning 5, Transit 6, Capture 7, Traffic 8, Terrain 9) and a strip of sub-options per tool. View options moved into a popover. Tool settings are remembered in localStorage (`viaform.ui`). |
| 4e98254 | Cursor readout while building: length, bearing, grade, height, cost, snap target. It's coloured for ok, snapped, advisory or invalid. Warnings go in a compact panel you can expand. |
| 8a29ba8 | Eased zoom centred on the cursor, a Zoom speed setting, a *Go to…* menu for each town, and Home for the whole region. |
| b33628c | Upgrade brush (Roads → Upgrade, or U): click or drag to give roads the selected type and lanes in place, in one undo step. |
| 5440cfb | Bridge piers (columns in the exploded view, E), plus +N m / −N m height tags on bridges and tunnels at close zoom. |
| d284da1 | The readout shows its state with a full coloured border. |
| b2bd740 | **Fix:** Reverse direction used to swap the ends and the lanes together, so traffic didn't change. It now swaps the lanes. Two-way roads with uneven lanes get *Swap sides*. |
| 52ead23 | *Split carriageways* (inspector) turns a two-way road into two one-way carriageways 14 m apart that flare back together at each end. |
| bb1052a | Road tool: after placing the curve's control point, drag the white dot to reshape the curve before the final click. |
| ec2e8d1 | Terrain tool (9): raise, lower and flatten brush. `[` and `]` change the radius. Water follows the new heights. Edits are saved and replayed on load, in both the client and the sim worker. |
| 60bef27 | The road preview checks advisories against the existing roads around it, such as low clearance or an at-grade crossing with Join off. Before, it only checked the new piece on its own. |
| 08fe63b | Buildings vary by zone: houses, terraces and courtyard blocks; shopfronts; ribbed sheds and tanks; towers with rooftop plant; parks. Forest cells get trees. Roof detail and trees appear only at close zoom. |
| 259019d | **Fix:** undo refunded an edit at the 50% demolition rate, and redo charged it again. Undo now refunds exactly what the edit cost, and redo charges that amount again. |
| 9ea32d1 | **Fix:** Shift+replace with an interchange stranded every road it cut. Each cut two-way road is now joined to the nearest open arm, so it becomes a gateway. |
| b45aaa6 | **Fix:** snapping to a highway could put the interchange's main road *across* the highway. That depended on where you had last snapped. The main road now runs along the highway unless you turn it. |

These already existed and were kept: draw order by level, dashed tunnels, layer isolation and ghosting (View), the exploded view, the segment inspector, the lane-connection editor, the 3D mode, chunked road caching and viewport culling.

## Test results

- `npx vitest run`: 48 passed. New tests cover:
  - atomic placement, and refusal leaving the network unchanged;
  - replace only on request, and reconnecting a replaced road;
  - smooth splices and elevated motorways;
  - no joins across heights;
  - every preset in open land;
  - smooth dead-end continuation;
  - `upgradeSeg`, `reverseSeg` (traffic flow really changes) and `splitCarriageways` (reachable both ways);
  - terrain raise, lower and flatten.
- `npx tsc --noEmit`: clean at every commit.
- Browser, localhost dev build. Organic region, seed 727148:
  - Readout, warnings, dock, traffic inspector, Go to town, the Upgrade brush, splitting carriageways, dragging control points and the terrain brush all work.
  - A terrain crater survived save and reload.
  - A bridge at 14 m and a tunnel at −10 m rendered with piers, tags and dashes.
  - Frame time with the whole region in view: 16.7 ms median, 17.9 ms p95 (780 segments).
- Eight-town motorway ring. Zen mode, same seed, everything built with the real tools:
  - **Ring:** a 21-click chain with the road tool: 3+3 motorway, 18.7 km, closed with no loose ends. It crosses the inter-town roads at 46 junctions; Join crossings was on. Galby, the central town, reaches the ring over its existing arterials.
  - **Harhaven diamond:**
    - A plain click was refused with "16 roads in the way", and the network was byte-identical afterwards.
    - Shift+click built it. Every motorway↔arterial direction pair near it is reachable.
    - Undo and redo matched the network JSON exactly.
  - **Norley diamond (after the fixes):** built along the ring. The cut collector was rejoined at the west arm, no new dead ends appeared, and all 220 directed motorway edges are mutually reachable.
  - **Traffic:** at fastest speed, about 20% of vehicles were on the ring. Vehicles were seen on the ramps of both interchanges. After 45 sim-minutes: 471 trips arrived, 2 gave up, no bottlenecks, 1.3 ms per tick.
  - **Undo/redo:** undoing and redoing the Norley diamond with traffic running restored the exact network, and the sim kept running.
  - **Money:** in the Organic region, building, undoing and redoing a $12.07M motorway charged, refunded and recharged exactly $12.07M.
  - **Save and reload:** after reloading, all 939 segments were back.
  - **One gap:** the Harhaven diamond was placed before the replace fix. It had stranded a second pass of the ring, giving 2 motorway dead ends. The Harhaven grid hid this in the reachability check. I closed it with a 185 m link using the road tool. The readout showed "joins junction".

## Known limitations

- Terrain edits can't be undone. The 3D view doesn't pick them up, and rivers aren't re-derived.
- Split carriageways rebuilds the curve from end tangents, so tight curves come out approximate.
- Only the control point of the curve being drawn can be dragged. There's no multi-point spline tool, and the smooth-shape preview can't be dragged.
- Advisories check grade and curvature within a segment, not the angle between two segments. A sharp kink at a junction isn't flagged.
- The link from a replaced road to an open arm is straight, and a one-way road that was cut is still left stranded (with a warning). If there's no open arm within 1.6× the radius, the road stays cut.
- The interchange plan re-runs on every pointer move. It hasn't been profiled on very dense networks.
- The ring was drawn through four town centres: the clicks snapped to their central junctions. That's what the tool does, but it isn't good motorway design.
- Vite hot reloads reset the running game, so save before editing code.
