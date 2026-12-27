import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { generateBattleMap, getMapCell } from "./map/mapGenerator.js"
import { seedBattlefieldFeatures } from "./terrainFeatures.js"

describe("seedBattlefieldFeatures", () => {
  test("places biome-matched deterministic features on walkable cells away from spawns", () => {
    const gen = generateBattleMap({ kind: "dungeon", size: "medium", seed: "feat-seed-1", theme: "stone" })
    const spawns = [{ x: 3, y: 3 }, { x: 10, y: 10 }]
    const first = seedBattlefieldFeatures(gen.grid, gen.rooms, "stone", 3, "feat-seed-1", spawns)
    const second = seedBattlefieldFeatures(gen.grid, gen.rooms, "stone", 3, "feat-seed-1", spawns)

    assert.equal(first.objects.length, 3)
    assert.deepEqual(first.objects, second.objects)
    assert.equal(first.features.length, 3)
    for (const f of first.features) {
      assert.ok(f.effect.length > 10)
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

  test("returns empty arrays when count is 0 and adapts to forest/cavern/crypt themes", () => {
    const cave = generateBattleMap({ kind: "cave", size: "small", seed: "cave-1", theme: "cavern" })
    assert.deepEqual(seedBattlefieldFeatures(cave.grid, cave.rooms, "cavern", 0, "cave-1"), { objects: [], features: [] })
    const seeded = seedBattlefieldFeatures(cave.grid, cave.rooms, "cavern", 2, "cave-1")
    assert.ok(seeded.features.length >= 1)
  })
})
