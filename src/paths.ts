import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"

/**
 * Root of all runtime state (characters, campaigns, the active encounter). Defaults to the repo's
 * gitignored data/ folder; DND_MCP_DATA_DIR moves it (a packaged install, or a throwaway folder for
 * smoke tests that must not touch a real campaign).
 */
export const dataDir =
  process.env.DND_MCP_DATA_DIR?.trim() || path.join(path.dirname(fileURLToPath(import.meta.url)), "../data")

/** Converts a campaign or character name into the workspace kebab-case slug ("The Fen's Bargain" -> "the-fens-bargain"). */
export function toKebabSlug(name: string): string {
  return name
    .trim()
    .replace(/['’]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

/**
 * Directory containing per-campaign asset folders (`<campaign-slug>/portraits/` and `/maps/`).
 * Follows symlinks / Windows junctions on `dataDir` (e.g. `dnd-mcp/data` -> `C:\dnd\save-data`)
 * so `<real-parent>/campaigns` is found instead of a missing lexical sibling.
 */
export function campaignsAssetsRoot(): string {
  const override = process.env.DND_MCP_CAMPAIGNS_DIR?.trim()
  if (override) return override
  const lexical = path.resolve(dataDir, "../campaigns")
  try {
    const real = path.resolve(fs.realpathSync(dataDir), "../campaigns")
    if (real !== lexical && (fs.existsSync(real) || !fs.existsSync(lexical))) {
      return real
    }
  } catch {
    // dataDir doesn't exist yet; fall back to lexical sibling
  }
  return lexical
}

/**
 * Optional workspace folder holding starter `v1/` portraits for Ready-to-Play roster blueprints
 * (`<workspace>/roster/portraits/<character-kebab-slug>/v1/`).
 */
export function rosterPortraitsRoot(): string {
  const override = process.env.DND_MCP_ROSTER_PORTRAITS_DIR?.trim()
  if (override) return override
  return path.resolve(campaignsAssetsRoot(), "../roster/portraits")
}
