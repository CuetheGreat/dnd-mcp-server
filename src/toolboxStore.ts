/**
 * Runtime loader for optional solo-RPG toolbox table packs.
 *
 * Mirrors src/srd.ts's overridesDir pattern:
 * - Clean, MIT-licensed default tables live in lore/toolbox-defaults.json inside the repo.
 * - Optional personal JSON packs placed in `<dataDir>/toolbox/` (gitignored from dnd-mcp)
 *   extend or replace individual tables at runtime without ever entering the open-source repo.
 *
 * Pure filesystem helpers; no MCP or transport imports.
 */

import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"
import { readJson } from "./atomicWrite.js"
import { dataDir } from "./paths.js"
import type { MapObjectKind, MapTheme } from "./map/types.js"

export interface CampDisturbanceEntry {
  category: "omen_or_weather" | "camp_mishap" | "tracks_or_scout" | "visitor_or_npc" | "hostile_approach"
  text: string
}

export interface TerrainFeatureSpec {
  label: string
  kind: MapObjectKind
  widthCells: number
  heightCells: number
  effect: string
  color?: string
}

export interface ToolboxDefaults {
  verbs: string[]
  keywords: string[]
  whatNoticed: string[]
  campDisturbances: CampDisturbanceEntry[]
  terrainFeatures: Record<MapTheme, TerrainFeatureSpec[]>
  [key: string]: unknown
}

let cachedDefaults: ToolboxDefaults | undefined

/** Built-in SRD/MIT default tables shipped with dnd-mcp. */
export function loadToolboxDefaults(): ToolboxDefaults {
  if (!cachedDefaults) {
    cachedDefaults = readJson<ToolboxDefaults>(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "../lore/toolbox-defaults.json"),
    )
  }
  return cachedDefaults
}

/** Directory for optional personal local toolbox packs (`<dataDir>/toolbox`). */
export function toolboxDir(root = dataDir): string {
  return path.join(root, "toolbox")
}

/** Safely reads an optional local JSON file under `<dataDir>/toolbox/`; returns undefined if absent or invalid. */
export function readLocalToolboxFile<T = unknown>(filename: string, root = dataDir): T | undefined {
  const safeName = path.basename(filename)
  const filePath = path.join(toolboxDir(root), safeName)
  if (!fs.existsSync(filePath)) return undefined
  try {
    return readJson<T>(filePath)
  } catch {
    return undefined
  }
}

/**
 * Loads a string or object list from an optional local pack (`<dataDir>/toolbox/<localFilename>`),
 * falling back to (or merging with) the built-in default array in `lore/toolbox-defaults.json`.
 */
export function getToolboxList<T>(
  defaultKey: string,
  localFilename: string,
  options: { mode?: "replace" | "merge"; root?: string; validate?: (item: unknown) => item is T } = {},
): T[] {
  const defaults = loadToolboxDefaults()
  const rawDefault = defaults[defaultKey]
  const baseList: T[] = Array.isArray(rawDefault) ? (rawDefault as T[]) : []
  const localRaw = readLocalToolboxFile<unknown>(localFilename, options.root)
  const localArray = Array.isArray(localRaw)
    ? localRaw
    : localRaw && typeof localRaw === "object" && Array.isArray((localRaw as { entries?: unknown }).entries)
      ? (localRaw as { entries: unknown[] }).entries
      : null

  if (!localArray || localArray.length === 0) return baseList

  const validLocal = options.validate ? localArray.filter(options.validate) : (localArray as T[])
  if (validLocal.length === 0) return baseList

  if (options.mode === "merge") {
    return [...baseList, ...validLocal]
  }
  return validLocal
}

/** Lists installed local toolbox pack filenames (for diagnostics/status). */
export function listInstalledToolboxPacks(root = dataDir): string[] {
  const dir = toolboxDir(root)
  if (!fs.existsSync(dir)) return []
  try {
    return fs
      .readdirSync(dir)
      .filter(f => f.toLowerCase().endsWith(".json"))
      .sort()
  } catch {
    return []
  }
}
