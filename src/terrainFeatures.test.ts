import "./testDataDir.js"
import { describe, test } from "node:test"
import assert from "node:assert/strict"
import fs from "fs"
import os from "os"
import path from "path"
import { generateBattleMap, getMapCell, type MapGrid } from "./map/mapGenerator.js"
import { seedBattlefieldFeatures } from "./terrainFeatures.js"
import { loadToolboxDefaults } from "./toolboxStore.js"

describe("seedBattlefieldFeatures", () => {
  test("places biome-matched deterministic features on walkable cells away from spawns", () => {
    const gen = generateBattleMap({ kind: "dungeon", size: "medium", seed: "feat-seed-1", theme: "stone" })
    const spawns = [{ x: 3, y: 3 }, { x: 10, y: 10 }]
    const first = seedBattlefieldFeatures(gen.grid, gen.rooms, "stone", 3, "feat-seed-1", spawns)
    const second = seedBattlefieldFeatures(gen.grid, gen.rooms, "stone", 3, "feat-seed-1", spawns)

    assert.equal(first.objects.length, 3)
    assert.deepEqual(first.objects, second.objects)
    assert.equal(first.features.length, 3)
    for (let i = 0; i < first.features.length; i++) {
      const f = first.features[i]
      assert.ok(f.effect.length > 10)
      assert.equal(first.objects[i].effect, f.effect)
      for (let dy = 0; dy < f.heightCells; dy++) {
        for (let dx = 0; dx < f.widthCells; dx++) {
          assert.equal(getMapCell(gen.grid, f.x + dx, f.y + dy), 1)
        }
      }
      for (const s of spawns) {
        const overlapsHalo =
          s.x >= f.x - 1 && s.x <= f.x + f.widthCells &&
          s.y >= f.y - 1 && s.y <= f.y + f.heightCells
        assert.equal(overlapsHalo, false)
      }
    }
  })

  test("falling back to 1x1 on tight maps never mutates cached toolbox defaults", () => {
    const before = loadToolboxDefaults().terrainFeatures.cavern.map(f => ({ label: f.label, w: f.widthCells, h: f.heightCells }))
    // Tiny 5x5 grid with only 1x1 isolated open pockets so any 2x2 / 3x1 feature must shrink to 1x1
    const tightGrid: MapGrid = {
      w: 5,
      h: 5,
      cells: new Uint8Array([
        0, 0, 0, 0, 0,
        0, 1, 0, 1, 0,
        0, 0, 0, 0, 0,
        0, 1, 0, 1, 0,
        0, 0, 0, 0, 0,
      ]),
    }
    const seeded = seedBattlefieldFeatures(tightGrid, [], "cavern", 4, "tight-1")
    assert.ok(seeded.objects.length >= 1)
    assert.ok(seeded.objects.every(o => o.widthCells === 1 && o.heightCells === 1))
    const after = loadToolboxDefaults().terrainFeatures.cavern.map(f => ({ label: f.label, w: f.widthCells, h: f.heightCells }))
    assert.deepEqual(after, before)
  })

  test("returns empty arrays when count is 0 and adapts to forest/cavern/crypt themes", () => {
    const cave = generateBattleMap({ kind: "cave", size: "small", seed: "cave-1", theme: "cavern" })
    assert.deepEqual(seedBattlefieldFeatures(cave.grid, cave.rooms, "cavern", 0, "cave-1"), { objects: [], features: [] })
    const seeded = seedBattlefieldFeatures(cave.grid, cave.rooms, "cavern", 2, "cave-1")
    assert.ok(seeded.features.length >= 1)
  })

  test("protects full multi-cell Huge/Gargantuan footprints and ignores malformed local terrain-features.json entries", () => {
    const openGrid: MapGrid = { w: 12, h: 12, cells: new Uint8Array(144).fill(1) }
    for (let x = 0; x < 12; x++) {
      openGrid.cells[x] = 0
      openGrid.cells[11 * 12 + x] = 0
      openGrid.cells[x * 12] = 0
      openGrid.cells[x * 12 + 11] = 0
    }
    const hugePos = { x: 4, y: 4, sizeCategory: "Huge" } // occupies (4..6, 4..6), halo (3..7, 3..7)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dnd-terrain-bad-"))
    try {
      fs.mkdirSync(path.join(tmp, "toolbox"), { recursive: true })
      fs.writeFileSync(
        path.join(tmp, "toolbox", "stone-bad.json"),
        "{}",
      )
      fs.writeFileSync(
        path.join(tmp, "toolbox", "terrain-features.json"),
        JSON.stringify({
          stone: [
            { label: "Broken Zero", kind: "fire", widthCells: 0, heightCells: 1, effect: "bad" },
            { label: "Invalid Kind", kind: "bogus", widthCells: 1, heightCells: 1, effect: "bad" },
          ],
        }),
      )
      // All local entries invalid -> cleanly falls back to defaults and respects Huge 3x3 halo
      const seeded = seedBattlefieldFeatures(openGrid, [], "stone", 3, "huge-1", [hugePos], tmp)
      assert.ok(seeded.objects.length >= 1)
      for (const f of seeded.features) {
        assert.ok(f.widthCells >= 1 && f.heightCells >= 1)
        const overlapsHalo =
          f.x <= hugePos.x + 3 && f.x + f.widthCells - 1 >= hugePos.x - 1 &&
          f.y <= hugePos.y + 3 && f.y + f.heightCells - 1 >= hugePos.y - 1
        assert.equal(overlapsHalo, false, `feature ${f.label} overlapped Huge spawn halo`)
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("handles NaN/negative counts cleanly and assigns sequential feat_N ids without gaps", () => {
    const cave = generateBattleMap({ kind: "cave", size: "small", seed: "seq-ids", theme: "cavern" })
    assert.deepEqual(seedBattlefieldFeatures(cave.grid, cave.rooms, "cavern", Number.NaN, "seq-ids"), { objects: [], features: [] })
    assert.deepEqual(seedBattlefieldFeatures(cave.grid, cave.rooms, "cavern", -2, "seq-ids"), { objects: [], features: [] })
    const seeded = seedBattlefieldFeatures(cave.grid, cave.rooms, "cavern", 3, "seq-ids")
    assert.deepEqual(seeded.objects.map(o => o.id), seeded.objects.map((_, i) => `feat_${i + 1}`))
  })
})
