/**
 * Deterministic interactive battlefield terrain feature placer for encounter_generate_map.
 *
 * Selects biome-matched tactical objects (braziers, slick stone, bog mire, steam vents,
 * pillars, bone pits, thorn thickets, etc.) from toolboxStore and places them on open,
 * walkable floor squares away from token spawns so fights immediately have tactical leverage.
 *
 * Pure module: no MCP or transport imports.
 */

import { normalizeTokenSize, tokenOccupiedSpan } from "./map/geometry.js"
import { getMapCell, type MapGrid } from "./map/mapGenerator.js"
import type { GridPosition, MapObject, MapObjectKind, MapTheme, RoomRect } from "./map/types.js"
import { loadToolboxDefaults, readLocalToolboxFile, type TerrainFeatureSpec } from "./toolboxStore.js"

const VALID_OBJECT_KINDS = new Set<MapObjectKind>([
  "wall",
  "door",
  "pillar",
  "difficult_terrain",
  "water",
  "fire",
  "trap",
  "prop",
  "marker",
])

function isTerrainFeatureSpec(item: unknown): item is TerrainFeatureSpec {
  if (!item || typeof item !== "object") return false
  const f = item as Record<string, unknown>
  return (
    typeof f.label === "string" &&
    f.label.trim().length > 0 &&
    typeof f.kind === "string" &&
    VALID_OBJECT_KINDS.has(f.kind as MapObjectKind) &&
    typeof f.widthCells === "number" &&
    Number.isInteger(f.widthCells) &&
    f.widthCells >= 1 &&
    f.widthCells <= 10 &&
    typeof f.heightCells === "number" &&
    Number.isInteger(f.heightCells) &&
    f.heightCells >= 1 &&
    f.heightCells <= 10 &&
    typeof f.effect === "string" &&
    f.effect.trim().length > 0
  )
}

export interface OccupiedFootprint extends GridPosition {
  sizeCategory?: string
}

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

function featuresForTheme(theme: MapTheme, dataRoot?: string): TerrainFeatureSpec[] {
  const local = readLocalToolboxFile<Record<string, unknown>>("terrain-features.json", dataRoot)
  const localTheme = local?.[theme]
  if (Array.isArray(localTheme)) {
    const valid = localTheme.filter(isTerrainFeatureSpec)
    if (valid.length > 0) return valid
  }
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
  if (w < 1 || h < 1 || x < 1 || y < 1 || x + w > grid.w - 1 || y + h > grid.h - 1) return false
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
 * keeping clear of occupied token footprints (including Large/Huge/Gargantuan spans)
 * and spacing features apart cleanly.
 */
export function seedBattlefieldFeatures(
  grid: MapGrid,
  rooms: RoomRect[],
  theme: MapTheme,
  count: number,
  seed: string,
  occupiedPositions: OccupiedFootprint[] = [],
  dataRoot?: string,
): { objects: MapObject[]; features: PlacedTerrainFeature[] } {
  if (!Number.isFinite(count) || count <= 0) return { objects: [], features: [] }
  const targetCount = Math.max(0, Math.min(6, Math.round(count)))
  if (targetCount === 0) return { objects: [], features: [] }

  const rng = mulberry32(hashSeed(`${seed}:terrain:${theme}`))
  const pool = [...featuresForTheme(theme, dataRoot)]
  const objects: MapObject[] = []
  const features: PlacedTerrainFeature[] = []

  // Keep a 1-cell halo around every cell of each placed combatant's footprint so hazards never drop on a spawn.
  const blocked = new Set<string>()
  for (const pos of occupiedPositions) {
    const span = tokenOccupiedSpan(normalizeTokenSize(pos.sizeCategory))
    for (let dy = -1; dy <= span; dy++) {
      for (let dx = -1; dx <= span; dx++) {
        blocked.add(`${pos.x + dx},${pos.y + dy}`)
      }
    }
  }

  // Prefer interior room cells when rooms exist, otherwise all open walkable cells (deduped).
  const candidateCells: GridPosition[] = []
  const seenCandidates = new Set<string>()
  const addCandidate = (x: number, y: number) => {
    const key = `${x},${y}`
    if (seenCandidates.has(key) || blocked.has(key) || getMapCell(grid, x, y) !== 1) return
    seenCandidates.add(key)
    candidateCells.push({ x, y })
  }
  if (rooms.length > 0) {
    for (const r of rooms) {
      for (let y = r.y; y < r.y + r.h; y++) {
        for (let x = r.x; x < r.x + r.w; x++) addCandidate(x, y)
      }
    }
  }
  if (candidateCells.length < 8) {
    for (let y = 1; y < grid.h - 1; y++) {
      for (let x = 1; x < grid.w - 1; x++) addCandidate(x, y)
    }
  }
  if (candidateCells.length === 0 || pool.length === 0) return { objects: [], features: [] }

  while (objects.length < targetCount && pool.length > 0) {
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

    const id = `feat_${objects.length + 1}`
    const color = typeof spec.color === "string" && spec.color.trim() ? spec.color.trim() : undefined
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
      ...(color ? { color } : {}),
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
