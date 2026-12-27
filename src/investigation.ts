/**
 * Investigation Clue Points & Story Points Economy.
 *
 * Rewards thorough investigation (searching rooms, questioning witnesses, passing lore checks)
 * with trackable Clues and Clue Points that prevent aimless wandering and turn gathered evidence
 * into concrete tabletop leverage (Inspiration, confirmed Story Point lead, or BBEG weakness tell).
 *
 * Pure module: no MCP or transport imports.
 */

export interface DiscoveredClue {
  id: string
  text: string
  quest?: string
  addedAt: string
}

export const CLUE_SPEND_OPTIONS = ["inspiration", "story_point", "bbeg_tell", "custom"] as const
export type ClueSpendKind = (typeof CLUE_SPEND_OPTIONS)[number]

export const CLUE_SPEND_COSTS: Record<Exclude<ClueSpendKind, "custom">, { cost: number; label: string; guidance: string }> = {
  inspiration: {
    cost: 1,
    label: "Investigative Breakthrough (Heroic Inspiration)",
    guidance: "Grant Heroic Inspiration (character_inspiration) to one party member acting on this deduction.",
  },
  story_point: {
    cost: 2,
    label: "Confirmed Story Point / Direct Lead",
    guidance: "The gathered clues converge: the next exploration beat leads directly to a key contact, entrance, or quest objective instead of stalling.",
  },
  bbeg_tell: {
    cost: 3,
    label: "Deduce Villain / Enemy Tell",
    guidance: "Reveal an exploitable villain flaw, lair hazard, or counter-ambush edge (or negate ambush / grant advantage on initiative in the upcoming climax).",
  },
}

/** Cleans saved clues on campaign load. */
export function normalizeDiscoveredClues(raw: unknown): DiscoveredClue[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const usedIds = new Set<string>()
  let maxNum = 0
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const e = item as Record<string, unknown>
    if (typeof e.id === "string" && e.id.trim()) {
      const id = e.id.trim()
      usedIds.add(id)
      const m = /^clue_(\d+)$/.exec(id)
      if (m) maxNum = Math.max(maxNum, Number(m[1]))
    }
  }
  const assignedIds = new Set<string>()
  const nextId = () => {
    let candidate: string
    do {
      candidate = `clue_${++maxNum}`
    } while (usedIds.has(candidate) || assignedIds.has(candidate))
    return candidate
  }
  const out: DiscoveredClue[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const e = item as Record<string, unknown>
    if (typeof e.text !== "string" || !e.text.trim()) continue
    const explicitId = typeof e.id === "string" && e.id.trim() ? e.id.trim() : undefined
    const id = explicitId && !assignedIds.has(explicitId) ? explicitId : nextId()
    assignedIds.add(id)
    const addedAt = typeof e.addedAt === "string" && e.addedAt.trim() ? e.addedAt.trim() : new Date().toISOString()
    out.push({
      id,
      text: e.text.trim(),
      ...(typeof e.quest === "string" && e.quest.trim() ? { quest: e.quest.trim() } : {}),
      addedAt,
    })
  }
  return out.length ? out : undefined
}
