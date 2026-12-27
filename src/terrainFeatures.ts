/**
 * Deterministic interactive battlefield terrain feature placer for encounter_generate_map.
 *
 * Selects biome-matched tactical objects (braziers, slick stone, bog mire, steam vents,
 * pillars, bone pits, thorn thickets, etc.) from toolboxStore and places them on open,
 * walkable floor squares away from token spawns so fights immediately have tactical leverage.
 *
 * Pure module: no MCP or transport imports.
 */

import { getMapCell, type MapGrid } from "./map/mapGenerator.js"
import type { GridPosition, MapObject, MapObjectKind, MapTheme, RoomRect } from "./map/types.js"
import { loadToolboxDefaults, readLocalToolboxFile, type TerrainFeatureSpec } from "./toolboxStore.js"

export interface PlacedTerrainFeature {
  id: string
  label: string
  kind: MapObjectKind
  x: number
  y: number
  widthCells: number
  heightCells: number
  effect: string
}

function hashSeed(seed: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

function mulberry32(seedNum: number): () => number {
  let a = seedNum >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function featuresForTheme(theme: MapTheme): TerrainFeatureSpec[] {
  const local = readLocalToolboxFile<Record<string, TerrainFeatureSpec[]>>("terrain-features.json")
  const localTheme = local?.[theme]
  if (Array.isArray(localTheme) && localTheme.length > 0) return localTheme
  const defaults = loadToolboxDefaults().terrainFeatures
  return defaults[theme] ?? defaults.stone
}

function footprintFits(
  grid: MapGrid,
  x: number,
  y: number,
  w: number,
  h: number,
  blocked: Set<string>,
): boolean {
  if (x < 1 || y < 1 || x + w > grid.w - 1 || y + h > grid.h - 1) return false
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      if (getMapCell(grid, x + dx, y + dy) !== 1) return false
      if (blocked.has(`${x + dx},${y + dy}`)) return false
    }
  }
  return true
}

/**
 * Places up to `count` biome-matched interactive MapObjects on walkable floor cells,
 * keeping clear of occupied token footprints and spacing features apart cleanly.
 */
export function seedBattlefieldFeatures(
  grid: MapGrid,
  rooms: RoomRect[],
  theme: MapTheme,
  count: number,
  seed: string,
  occupiedPositions: GridPosition[] = [],
): { objects: MapObject[]; features: PlacedTerrainFeature[] } {
  const targetCount = Math.max(0, Math.min(6, Math.round(count)))
  if (targetCount === 0) return { objects: [], features: [] }

  const rng = mulberry32(hashSeed(`${seed}:terrain:${theme}`))
  const pool = [...featuresForTheme(theme)]
  const objects: MapObject[] = []
  const features: PlacedTerrainFeature[] = []

  // Keep a 1-cell halo around placed combatants so hazards never drop right on top of a spawn.
  const blocked = new Set<string>()
  for (const pos of occupiedPositions) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        blocked.add(`${pos.x + dx},${pos.y + dy}`)
      }
    }
  }

  // Prefer interior room cells when rooms exist, otherwise all open walkable cells.
  const candidateCells: GridPosition[] = []
  if (rooms.length > 0) {
    for (const r of rooms) {
      for (let y = r.y; y < r.y + r.h; y++) {
        for (let x = r.x; x < r.x + r.w; x++) {
          if (getMapCell(grid, x, y) === 1 && !blocked.has(`${x},${y}`)) {
            candidateCells.push({ x, y })
          }
        }
      }
    }
  }
  if (candidateCells.length < 8) {
    for (let y = 1; y < grid.h - 1; y++) {
      for (let x = 1; x < grid.w - 1; x++) {
        if (getMapCell(grid, x, y) === 1 && !blocked.has(`${x},${y}`)) {
          candidateCells.push({ x, y })
        }
      }
    }
  }
  if (candidateCells.length === 0 || pool.length === 0) return { objects: [], features: [] }

  for (let i = 0; i < targetCount && pool.length > 0; i++) {
    const specIdx = Math.floor(rng() * pool.length)
    const spec = pool.splice(specIdx, 1)[0]
    let widthCells = spec.widthCells
    let heightCells = spec.heightCells
    let placedPos: GridPosition | null = null

    for (let attempt = 0; attempt < 40; attempt++) {
      const cell = candidateCells[Math.floor(rng() * candidateCells.length)]
      if (footprintFits(grid, cell.x, cell.y, widthCells, heightCells, blocked)) {
        placedPos = cell
        break
      }
    }
    if (!placedPos && (widthCells > 1 || heightCells > 1)) {
      for (let attempt = 0; attempt < 25; attempt++) {
        const cell = candidateCells[Math.floor(rng() * candidateCells.length)]
        if (footprintFits(grid, cell.x, cell.y, 1, 1, blocked)) {
          placedPos = cell
          widthCells = 1
          heightCells = 1
          break
        }
      }
    }
    if (!placedPos) continue

    const id = `feat_${i + 1}`
    const obj: MapObject = {
      id,
      kind: spec.kind,
      label: spec.label,
      effect: spec.effect,
      ...(spec.kind === "trap" ? { hidden: true } : {}),
      x: placedPos.x,
      y: placedPos.y,
      widthCells,
      heightCells,
      ...(spec.color ? { color: spec.color } : {}),
    }
    objects.push(obj)
    features.push({
      id,
      label: spec.label,
      kind: spec.kind,
      x: placedPos.x,
      y: placedPos.y,
      widthCells,
      heightCells,
      effect: spec.effect,
    })

    // Reserve feature footprint plus a 1-cell margin so features spread across the map.
    for (let dy = -1; dy <= heightCells; dy++) {
      for (let dx = -1; dx <= widthCells; dx++) {
        blocked.add(`${placedPos.x + dx},${placedPos.y + dy}`)
      }
    }
  }

  return { objects, features }
}
