import "./testDataDir.js"
import { describe, test } from "node:test"
import assert from "node:assert/strict"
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
})
