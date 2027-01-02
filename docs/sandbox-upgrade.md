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

# Playability and interaction pass

## What changed

- **Layout:** the HUD is one grid: tool options on the left, inspector and stats on the right, and a dock at the bottom (warnings, hint, option strip, toolbar). Panels scroll instead of overlapping. At 900 px or less there is one side column, and the top bar drops the save name.
- **Toolbar:** SVG icons with shortcuts 1–9, and a clear pressed state. Road types show as cross-section cards drawn to scale; interchange presets show as plan diagrams with white port rings. Tool options open with a large live cross-section or interchange diagram.
- **Camera:** on open, the whole region is framed between the top bar and the dock, with no blank gutters and no clipped towns. The 2D and 3D backgrounds match.
- **Selection:** Shift+click adds roads; Shift+drag on empty ground box-selects the roads whose centreline is inside the box. The multi-inspector can rebuild them all at the current type and lanes, reverse uneven ones, or demolish them.
- **Keys:** Esc (or right-click) backs out step by step: the draft, then the selection, then the tool, then Select. PgUp/PgDn step the road height (tunnel, ground, bridge, deck 2, deck 3).
- **Interchange:** no ghost at the map origin before the pointer reaches the map, and clicking from the toolbar can't build there.
- **Bus routes:** the draft follows the roads buses will take, and legs with no path show red. The readout gives stop count, km by road, and "Enter to create". Creating a route shows a toast. Committed routes stay at least 3 px wide at any zoom.
- **Zoning:** zoned but empty lots draw as hollow squares; built lots are solid.
- **Stats:** town populations use the same units as the region (they add up to the regional total). Road flow reads "veh/h · % of capacity · km/h of limit", and the chart is titled "Speed vs limit".
- Stale warnings are cleared on undo, on redo and on the next select click.

## Playtests (Chrome, Sandbox 727148, 1920×941)

1. **Curved motorway:**
   - Drew a 3-click curve from Harhaven towards Penbrook, then extended it from its open end: 11 segments, one chain, 2 open ends.
   - Shift+clicked 3 segments and used "Rebuild as Motorway · 8 lanes": 3/3 became 4/4 with the same segment ids. Both end junctions stayed degree 2 with lanes in and out.
   - Undo brought back 3/3 and redo brought back 4/4.
2. **Multilevel interchange:**
   - Placed a Stack on the curved motorway. The chord fit puts both main ports on the curve. Shift+click replaced the 4 pieces in the way.
   - Result: 34 segments on 5 heights (0–22 m), and no lane node without both an in and an out edge. The advisory "10 movements would not connect" is correct, because the cross arms were still open.
   - Connected a new road to the north port: degree-2 joint, lanes connected.
   - Undid all of it: 791 segments and all 11 replaced motorway pieces back. Redo: 823.
3. **Zoning:** painted 29 residential cells with a drag; empty and built lots are distinct.
4. **Bus route:** Penbrook → Galby → Belhurst. The draft ran along the roads (5.0 km), Enter created Route 1 (toast, inspector, 3 stops), and its road path has 24 edges.
5. **Live traffic:**
   - At top speed: 785 vehicles. A collector read "765 veh/h · 70% of capacity · 39 of 80 km/h".
   - The regional population (55,812) equals the sum of the towns.
6. **Save and reload:** reopening from the menu restored all 823 segments, including the widened motorway, the stack and the route.
7. **Viewports:**
   - 1920×941, 1280×720 and 900×640 (the last two in same-origin iframes, because the window couldn't be resized).
   - No panel overlaps and nothing off screen at any size.
   - At 900 px the top bar used to overflow and Stats scrolled sideways; both are fixed.

## Performance (same session, 785 vehicles, top sim speed)

| | median | p95 | max |
|---|---|---|---|
| Frame interval, Select tool | 16.7 ms | 16.9 ms | 17.2 ms |
| Frame interval, drafting a road | | 16.9 ms | |
| Pointer move, Select tool | 0.10 ms | | 2.5 ms |
| Pointer move, road draft preview | 1.1 ms | 4.0 ms | 7.7 ms |
| Sim step (in the worker) | 2.4 ms | | |

The sim runs in its own worker, so it never holds up the camera.

## Follow-up: the items left open

- **Open road ends:** the road tool draws a ring on every dead-end road end in view, so you can see where a road can be continued.
- **Upgrade preview:**
  - In the Upgrade tool, hovering a road shows what it would become and the cost (for example "Local 1/1 → Motorway 4/4 · $720k"). A road that is already that type and lane count gets a thin outline and "already this type and lanes".
  - The multi-road inspector shows how many of the selected roads Rebuild would change, and the total cost, before you press it.
- **Bus route undo:** creating, editing and deleting stops and routes are now undo steps, in the same history as road edits. Typing a name counts as one step. Undoing a demolition also brings back the bus stops it removed.
- **Framing with panels open:** Home and Go-to fit the view into the space the open side panels leave. At 900 px the region used to be 310 px behind the right column after Home; now none of it is.
- **Plan tab (optional):**
  - Lists the slowest junctions; click one to go there.
  - **Track** records the worst delay and flow within 150 m of that junction. "Before → now" then shows the live values beside the recorded ones, green when the delay has gone down.
  - It goes by location, not road id, so it keeps working after you rebuild the roads there.
  - Playtest: tracked arterial road 9 at 9 s and 101 veh/h; the same row later read 6 → 3 s.
- **Ramp editing (playtest):**
  - In the Select tool, picked a one-way stack ramp between the 8 m and 15 m decks and dragged its curve handle 50 m.
  - The curve changed, the deck heights stayed the same, and no lane node was left without an entry or an exit.
  - Undo and redo both restored the handle exactly.
- **Older saves:** an Organic save and an Interchange Lab save from the day before loaded without errors. In the Organic save the town populations add up to the regional total, and transit undo works there.
- **Tests:** `src/test/client.test.ts` covers three things:
  - Bus legs follow roads, and a leg with no road between its stops comes back empty.
  - Transit and road undo happen in the right order.
  - Typing a name is one undo step.

  51/51 tests pass.

## Second follow-up

- **Plan tab averages:**
  - A tracked junction takes a reading every time the sim sends traffic stats (every 1.5 s), filed by hour of the day.
  - Readings go into "before" until the first edit to the roads within 150 m of the junction. Edits elsewhere don't count. After that they go into "after", which starts again at each later edit near the junction.
  - For half a game hour after an edit, readings are skipped while traffic reroutes and the smoothed stats catch up. Readings with no traffic flowing are skipped too: right after a load the stats are all zero.
  - Before and after are compared only over hours of the day that both have readings, each hour counted once, so rush hour is compared with rush hour.
  - The row reads "before … · change the roads here to compare", then "traffic settling after your edit…", then for example "delay 3 → 0 s · 103 → 103 veh/h · same 1 h of the day" (browser playtest, a 1 m node nudge that was then undone).
  - Also checked in the browser: an edit that changed nothing, and its undo, left the junction's "before" running.
- **Full-day playtest (Plan tab):**
  - Tracked the arterial junction from 3 a.m. It recorded "before" for 7–10 a.m., then I nudged a node at the junction 1 m.
  - After half a game hour of settling, "after" filled 11 a.m. through 7 a.m. the next day. The row compared only 7 a.m., the one hour both sides had: "delay 4 → 25 s · 32 → 118 veh/h · same 1 h of the day".
  - The nudge was then put back by hand (node 496 restored exactly, no change in money).
- **What the playtest turned up, and the fixes:**
  - **Nearby roads were found by 200 m grid cells**, so "within 150 m" reached about 350 m: the nudged node was 230 m away. Now `Network.segsWithin` measures the distance to each road's centreline.
  - **Saves hold no vehicles.** After a load the roads start empty: 10 vehicles, against 392 at the same hour the next day. Readings now start two game hours after a load. Live check: 0 readings 376 s after the load, 13 once it had passed 480 s.
  - **Traffic stats can arrive before the first clock update**, which started that warm-up at time 0 and so skipped it. Readings now wait for the clock.
  - **Traffic volume can still differ between the compared hours** (here 32 vs 118 veh/h, from the busy evening's backlog the next morning). When it differs by more than half again, the row adds "traffic volume changed a lot, so not like for like".
  - The region's evening congestion (about 1,230 vehicles, draining slowly overnight) began before the nudge, and its bottlenecks are 345–575 m from it.
- **Tracked junctions are saved** with the game, as an optional `tracked` field in the save. Older saves have none. Entries that aren't in the expected shape are dropped on load.
  - Playtest: tracked a junction, saved, reloaded, and the row came back with the same readings.
- **Overlapping decks:**
  - The first click selects the road drawn on top: of the roads under the pointer, the highest deck.
  - Clicking the selected road again selects the next road under the pointer. The hint says how many roads overlap there.
  - Playtest: where three roads cross near the stack, three clicks gave 1339 (20.5 m), then 1344 (14.3 m), then 1322.
- **Tests:** three new tests, 54/54 pass.
  - Box-select: the rule is now `segsInBox` in `edit.ts`. The test checks a road inside the box, the apex of a curve, and a box inside a curve's bounds that its centreline misses.
  - Tracking: covers these cases.
    - Stats that arrive before the clock, and readings during the warm-up after a load, are ignored.
    - An edit far away doesn't restart the comparison; one at the junction does.
    - Readings while traffic settles are ignored, and only shared hours are compared.
    - A save with a bad entry loads without it.
  - `segsWithin`: a road in the same grid cell but 180 m away isn't within 150 m.

- **Hot reload (dev only):** a Vite hot reload now reopens the game's latest save, not the one the session started from. Playtest: saved at sim time 6439.75, and after the reload the game resumed at 6442, not 6343.5. Changes since the last save are still lost in a hot reload.

## Known limitations of this pass

None open. The items listed here before have been done (see the two follow-up sections).
