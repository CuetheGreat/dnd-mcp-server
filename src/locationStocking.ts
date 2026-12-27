/**
 * Single-call 6d12 Location Stocking Engine (Dungeon Rooms, Passages, Caverns, Castles,
 * Wilderness Hexes & Urban Streets) plus 4-roll tier-scaled procedural trap generation.
 *
 * Designed for AI DMs: one fast tool call rolls six parallel d12 channels (Architecture/Feature,
 * Inhabitants/Monsters, Clue, Trap/Hazard, Treasure/Dressing, Wildcard Event) so newly entered
 * rooms, tunnels, castles, or wilderness areas always carry surprise and concrete detail.
 *
 * Pure module: no MCP or transport imports.
 */

import { pickDistinct, rollDie, uniformPick, type Rng } from "./dice.js"
import { getToolboxList } from "./toolboxStore.js"

export const STOCK_CONTEXTS = [
  "dungeon_room",
  "dungeon_special_room",
  "dungeon_passage",
  "cavern",
  "castle",
  "wilderness",
  "wilderness_special",
  "urban_street",
] as const

export type StockContext = (typeof STOCK_CONTEXTS)[number]

export const WILDERNESS_BIOMES = [
  "forest",
  "swamp",
  "hills",
  "mountains",
  "plains",
  "desert",
  "coast",
  "arctic",
] as const

export type WildernessBiome = (typeof WILDERNESS_BIOMES)[number]

export type PartyTier = 1 | 2 | 3 | 4

/** Standard D&D 5e tier of play (1-4 -> 1, 5-10 -> 2, 11-16 -> 3, 17-20 -> 4). */
export function partyTierForLevel(level: number): PartyTier {
  if (!Number.isFinite(level)) return 1
  const lv = Math.max(1, Math.min(20, Math.round(level)))
  if (lv <= 4) return 1
  if (lv <= 10) return 2
  if (lv <= 16) return 3
  return 4
}

/**
 * Resolves embedded tier scaling formulas in toolbox prose (e.g. "DC 12 + tier", "DC 13 Wisdom + tier",
 * "(tier x 2) d8", "(tier x d4)", "(tier) d6", "tier x 10", "1d6 damage per tier", "5 gp x tier",
 * "(tier) hd") into concrete numbers for the given party tier.
 */
export function resolveTierFormulas(text: string, tier: PartyTier): string {
  return text
    .replace(/\bDC\s*(\d+)\s*\+\s*tier\b/gi, (_, base) => `DC ${Number(base) + tier}`)
    .replace(
      /\bDC\s*(\d+)\s+(Strength|Dexterity|Constitution|Intelligence|Wisdom|Charisma)\s*\+\s*tier\b/gi,
      (_, base, ability) => `DC ${Number(base) + tier} ${ability}`,
    )
    .replace(/\(\s*tier\s*[x×*]\s*(\d+)\s*\)\s*d(\d+)\b/gi, (_, mult, sides) => `${tier * Number(mult)}d${sides}`)
    .replace(/\(\s*tier\s*[x×*]\s*d(\d+)\s*\)/gi, (_, sides) => `${tier}d${sides}`)
    .replace(/\(\s*tier\s*\)\s*d(\d+)\b/gi, (_, sides) => `${tier}d${sides}`)
    .replace(/\b(\d+)d(\d+)(\s+[a-z]+\s+damage|\s+damage)?\s+per\s+tier\b/gi, (_, count, sides, mid) => `${Number(count) * tier}d${sides}${mid ?? ""}`)
    .replace(/\b(\d+)d(\d+)\s*[x×*]\s*tier\b/gi, (_, count, sides) => `${Number(count) * tier}d${sides}`)
    .replace(/\(\s*tier\s*[x×*]\s*(\d+)\s*\)/gi, (_, mult) => String(tier * Number(mult)))
    .replace(/\btier\s*[x×*]\s*(\d+)\b/gi, (_, mult) => String(tier * Number(mult)))
    .replace(/\b(\d+)\s*(gp|sp|cp|pp)\s*(?:[x×*]\s*tier|per\s+tier)\b/gi, (_, amt, unit) => `${Number(amt) * tier} ${unit}`)
    .replace(/([+-])(\d+)\s+per\s+tier\b/gi, (_, sign, amt) => `${sign}${Number(amt) * tier}`)
    .replace(/\b(\d+)\s*[x×*]\s*tier\b/gi, (_, amt) => String(Number(amt) * tier))
    .replace(/\(tier\)\s*(hd|hit\s+dice|rounds?|minutes?|hours?|days?|gp|sp|cp|pp|ft|feet)\b/gi, (_, unit) => `${tier} ${unit}`)
    .replace(/\bper\s+tier\b/gi, `(tier ${tier})`)
}

export interface ProceduralTrap {
  trigger: string
  mechanism: string
  severity: "setback" | "dangerous" | "deadly"
  detectionDc: number
  disarmDc: number
  saveAbility: "DEX" | "CON" | "WIS" | "STR"
  saveDc: number
  damageDice: string
  damageType: string
}

const TRAP_TRIGGERS = [
  "Recessed pressure flagstone",
  "Hair-thin tripwire near ankle height",
  "Door handle / lock tumbler pin",
  "Counterweighted pedestal or chest lid",
  "Arcane floor glyph hidden in dust",
  "False stair tread or loose rung",
  "Snare loop concealed beneath rubble or leaves",
  "Light-beam or sound-sensitive carved niche",
]

const TRAP_MECHANISMS: { mechanism: string; saveAbility: ProceduralTrap["saveAbility"]; damageType: string }[] = [
  { mechanism: "Spring-loaded wall darts", saveAbility: "DEX", damageType: "piercing" },
  { mechanism: "Concealed spiked pit drop", saveAbility: "DEX", damageType: "piercing" },
  { mechanism: "Swinging scythe or weighted beam", saveAbility: "DEX", damageType: "slashing" },
  { mechanism: "Pressurized poison needle or gas jet", saveAbility: "CON", damageType: "poison" },
  { mechanism: "Collapsing ceiling rubble", saveAbility: "DEX", damageType: "bludgeoning" },
  { mechanism: "Alchemical oil flash-burner", saveAbility: "DEX", damageType: "fire" },
  { mechanism: "Arcane shock sigil", saveAbility: "DEX", damageType: "lightning" },
  { mechanism: "Necrotic warding chime", saveAbility: "CON", damageType: "necrotic" },
]

const TIER_DAMAGE: Record<PartyTier, Record<ProceduralTrap["severity"], string>> = {
  1: { setback: "1d10", dangerous: "2d10", deadly: "4d10" },
  2: { setback: "2d10", dangerous: "4d10", deadly: "10d10" },
  3: { setback: "4d10", dangerous: "10d10", deadly: "18d10" },
  4: { setback: "10d10", dangerous: "18d10", deadly: "24d10" },
}

/** 4-roll tier-scaled procedural trap generator complementing DMG traps. */
export function rollProceduralTrap(tier: PartyTier, rng: Rng = Math.random): ProceduralTrap {
  const trigger = uniformPick(TRAP_TRIGGERS, rng)
  const mech = uniformPick(TRAP_MECHANISMS, rng)
  const sevRoll = rollDie(10, rng)
  const severity: ProceduralTrap["severity"] = sevRoll <= 5 ? "setback" : sevRoll <= 8 ? "dangerous" : "deadly"
  const baseMod = severity === "setback" ? 0 : severity === "dangerous" ? 2 : 4
  const detectionDc = 10 + tier + baseMod + (rollDie(3, rng) - 1)
  const disarmDc = 10 + tier + baseMod + (rollDie(3, rng) - 1)
  const saveDc = 11 + tier + baseMod
  return {
    trigger,
    mechanism: mech.mechanism,
    severity,
    detectionDc,
    disarmDc,
    saveAbility: mech.saveAbility,
    saveDc,
    damageDice: TIER_DAMAGE[tier][severity],
    damageType: mech.damageType,
  }
}

const DUNGEON_SHAPES = [
  "Square chamber (20 x 20 ft)",
  "Rectangular hall (30 x 20 ft)",
  "Long gallery (40 x 15 ft)",
  "Octagonal vault (25 ft across)",
  "L-shaped guardroom",
  "Circular domed chamber (30 ft diameter)",
  "Split-level room with a 5 ft stone dais",
  "Cramped storeroom (15 x 15 ft)",
]

const DUNGEON_PURPOSES = [
  "Guard post or watchroom",
  "Storage cellar or pantry",
  "Barracks or bunks",
  "Shrine or small chapel",
  "Workshop or smithy",
  "Cistern or drainage room",
  "Archive, scriptorium, or study",
  "Crypt or ossuary alcove",
  "Dining hall or mess",
  "Ritual or summoning chamber",
]

const DOOR_STATES = [
  "Unlocked wooden door",
  "Stuck or swollen wooden door (DC 12 STR to force)",
  "Iron-bound door, barred from the far side",
  "Locked wooden door (Thieves' Tools DC 12 + tier)",
  "Heavy iron door, locked (Thieves' Tools DC 14 + tier)",
  "Open archway with torn curtain or portcullis groove",
  "Secret masonry door (Investigation/Perception DC 14 + tier)",
]

const PASSAGE_CONTENTS = [
  "Clear flagged corridor, quiet and dusty",
  "Crossroads / T-junction with drafts from one branch",
  "Side door set flush into the left or right wall",
  "Narrow stone stairs descending or ascending 10 ft",
  "Partial collapse creating 10 ft of difficult rubble",
  "Deep wall alcoves holding weathered statues or empty sconces",
  "Shallow seepage puddle reflecting torchlight",
  "Fresh scuff marks, ash, or dragged grit along the center stones",
  "Concealed side passage seam (Investigation DC 14 + tier)",
  "Iron grate in the floor leading to a dark drain below",
]

const CAVERN_FEATURES = [
  "Narrow winding tunnel (10 ft wide) with low stalactites",
  "Broad vaulted grotto (40 x 30 ft) echoing with dripping water",
  "Underground stream cutting diagonally across slick shale",
  "Narrow squeeze chute requiring single-file movement",
  "Bioluminescent fungal shelves casting faint blue-green dim light",
  "Jagged 15 ft chasm spanned by a natural rock arch",
  "Sloping loose scree descending toward a deeper level",
  "Warm mineral spring steaming quietly in a side basin",
  "Crystalline mineral seam glinting along the eastern wall",
  "Collapsed sinkhole opening a shaft of dim air from above",
]

const CASTLE_AREAS = [
  "Gatehouse and murder-hole passage",
  "Outer bailey yard with cart tracks and well",
  "Curtain wall parapet and crenellated walkway",
  "Stables and harness loft",
  "Garrison barracks and weapon racks",
  "Great hall with cold hearth and high gallery",
  "Keep chapel or private reliquary",
  "Inner keep stairwell and arrow-slit landings",
  "Steward's solar, ledger room, or armory",
  "Vaulted undercroft and dungeon cells",
]

const CASTLE_CONDITIONS = [
  "Intact and actively maintained",
  "Weathered and neglected, shutters hanging askew",
  "Partially burned or breached on one side",
  "Ruined shell overgrown with ivy and nesting birds",
]

const BIOME_LANDMARKS: Record<WildernessBiome, string[]> = {
  forest: ["Hollow ancient oak", "Mossy stone boundary marker", "Overgrown logging clearing", "Creek ford under willow roots", "Fallen watchtower timber", "Dense bramble ravine"],
  swamp: ["Sunken stone causeway", "Dry hummock ringed by cypress knees", "Rotting plank pier over black water", "Peat bog venting sulfur bubbles", "Half-submerged shrine ruin", "Tangled reed maze"],
  hills: ["Wind-scoured rocky tor", "Abandoned prospectors' adit", "Dry-stone shepherd's fold", "Shallow limestone overhang", "Sunken barrow mound", "High ridge overlooking two valleys"],
  mountains: ["Switchback scree ledge", "Cairn-marked wind gap", "Frozen runoff cascade", "Collapsed mine tramway", "Sheltered glacial hollow", "Narrow stone bridge over a gorge"],
  plains: ["Lone lightning-split tree", "Weathered milepost at a fork", "Sunken stream cutbank", "Abandoned stone windmill", "Standing stone ring", "Burnt-out homestead foundation"],
  desert: ["Wind-carved sandstone arch", "Dry wadi with damp sand below", "Half-buried caravan wreck", "Shaded alkali seep", "Sun-bleached watch cairn", "Salt flat shimmering with mirage"],
  coast: ["Sea-cave mouth exposed at low tide", "Tide-pool shelf and kelp beds", "Weathered stone beacon tower", "Splintered hull wedged in rocks", "Cliffside smuggler stair", "Driftwood-choked cove"],
  arctic: ["Ice-ribbed crevasse ridge", "Snow-drifted hunter's lean-to", "Frozen pond cracking underfoot", "Wind-scoured boulder shelter", "Glacial erratic etched with runes", "Steaming geothermal melt-pool"],
}

const URBAN_STREETS = [
  "Busy cobbled market lane lined with overhanging timber eaves",
  "Narrow flagstone alley smelling of coal smoke and wet laundry",
  "Broad guild thoroughfare with wagon traffic and carved signboards",
  "Quiet residential court opening onto a shared stone well",
  "Steep stepped lane climbing toward the upper ward",
  "Dockside or canal-front quay stacked with barrels and tarred rope",
  "Small public square around a weathered fountain or pillory",
  "Covered arcade of cramped craft stalls and shuttered lofts",
]

const isNonEmptyString = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0

const NOTABLE_ARCHITECTURAL_FEATURES: Record<"dungeon" | "cavern" | "castle" | "wilderness" | "urban", string[]> = {
  dungeon: [
    "Narrow overhead gallery or catwalk 10 ft up along one wall",
    "Echoing vaulted acoustics that carry whispered voices two rooms away",
    "Half-flooded sunken center with raised dry flagstone ledges",
    "Collapsed side alcove revealing older masonry beneath",
    "Heavy iron portcullis or winch mechanism mounted beside the main arch",
  ],
  cavern: [
    "Natural 10 ft rock shelf overlooking the chamber floor",
    "Chimney vent drawing a chill upward draft from a deeper tunnel",
    "Echoing stalactite curtain that breaks long sightlines",
    "Slippery mineral terrace coated in wet calcite",
  ],
  castle: [
    "Arrow-slit embrasures commanding the courtyard approach",
    "Spiral service stair concealed behind a tapestry or wainscot",
    "Charred roof beams threatening loose slate overhead",
    "Murder-hole grating cut cleanly through the ceiling vault",
  ],
  wilderness: [
    "Elevated rocky outcrop offering a wide view of surrounding approaches",
    "Tangled sunken hollow that conceals tracks and camp smoke",
    "Natural bottleneck formed by fallen timber, scree, or deep water",
    "Old boundary cairn or carved waystone half-swallowed by growth",
  ],
  urban: [
    "Covered timber overpass connecting second-story lofts above the lane",
    "Stepped cellar entrances and storm grates offering quick duck-ins",
    "Busy choke point where side alleys split in three directions",
    "Public water pump or notice board drawing lingering onlookers",
  ],
}

export interface StockLocationInput {
  context: StockContext
  partyLevel?: number
  terrain?: WildernessBiome
  includeDressing?: boolean
  dataRoot?: string
}

export interface StockLocationResult {
  context: StockContext
  tier: PartyTier
  dice6d12: {
    architecture: number
    inhabitants: number
    clue: number
    trap: number
    treasure: number
    event: number
  }
  architecture: {
    description: string
    notableFeature?: string
    exits?: number
    doors?: string[]
    condition?: string
  }
  inhabitants: {
    status: "empty" | "signs_only" | "npc_present" | "monsters_lurking" | "monsters_active"
    suggestedDifficulty?: "easy" | "medium" | "hard" | "deadly"
    note: string
  }
  clue: {
    present: boolean
    text?: string
    discoverySkill?: "Investigation" | "Perception" | "Survival" | "Arcana" | "Insight"
    dc?: number
    awardsCluePoint?: boolean
  }
  trap: {
    present: boolean
    details?: ProceduralTrap
  }
  treasure: {
    status: "none" | "dressing_only" | "minor_cache" | "hoard_hook"
    itemDressing?: string[]
    suggestedHoardSize?: "pocket" | "stash" | "hoard"
    note: string
  }
  event: {
    kind: "quiet" | "random_encounter" | "skill_challenge" | "boon_opportunity" | "bane_hazard"
    prompt?: string
  }
  summaryLine: string
}

/**
 * Rolls all 6 parallel d12 channels to stock a dungeon room/passage, cavern, castle ward,
 * wilderness area, or urban street in a single call.
 */
export function stockLocation(input: StockLocationInput, rng: Rng = Math.random): StockLocationResult {
  const tier = partyTierForLevel(input.partyLevel ?? 1)
  const dArch = rollDie(12, rng)
  const dInhab = rollDie(12, rng)
  const dClue = rollDie(12, rng)
  const dTrap = rollDie(12, rng)
  const dTreas = rollDie(12, rng)
  const dEvent = rollDie(12, rng)

  const isSpecial = input.context === "dungeon_special_room" || input.context === "wilderness_special"
  const isWild = input.context === "wilderness" || input.context === "wilderness_special"
  const isUrban = input.context === "urban_street"

  const resolveTierDc = (text: string) => resolveTierFormulas(text, tier)

  // 1. Architecture / Feature (dArch 9+ — or 7+ in special areas — adds a notable tactical/spatial feature)
  const archKind: keyof typeof NOTABLE_ARCHITECTURAL_FEATURES =
    input.context === "cavern"
      ? "cavern"
      : input.context === "castle"
        ? "castle"
        : isWild
          ? "wilderness"
          : isUrban
            ? "urban"
            : "dungeon"
  const notableFeature = dArch >= (isSpecial ? 7 : 9) ? uniformPick(NOTABLE_ARCHITECTURAL_FEATURES[archKind], rng) : undefined
  let architecture: StockLocationResult["architecture"]
  if (input.context === "dungeon_room" || input.context === "dungeon_special_room") {
    const exits = rollDie(3, rng) + (isSpecial ? 1 : 0)
    const doors = Array.from({ length: exits }, () => resolveTierDc(uniformPick(DOOR_STATES, rng)))
    architecture = {
      description: `${uniformPick(DUNGEON_SHAPES, rng)} — former ${uniformPick(DUNGEON_PURPOSES, rng).toLowerCase()}`,
      ...(notableFeature ? { notableFeature } : {}),
      exits,
      doors,
    }
  } else if (input.context === "dungeon_passage") {
    architecture = {
      description: resolveTierDc(uniformPick(PASSAGE_CONTENTS, rng)),
      ...(notableFeature ? { notableFeature } : {}),
      exits: rollDie(2, rng),
    }
  } else if (input.context === "cavern") {
    architecture = {
      description: uniformPick(CAVERN_FEATURES, rng),
      ...(notableFeature ? { notableFeature } : {}),
      exits: rollDie(3, rng),
    }
  } else if (input.context === "castle") {
    architecture = {
      description: uniformPick(CASTLE_AREAS, rng),
      ...(notableFeature ? { notableFeature } : {}),
      condition: uniformPick(CASTLE_CONDITIONS, rng),
      exits: rollDie(3, rng),
    }
  } else if (isWild) {
    const biome: WildernessBiome = input.terrain && input.terrain in BIOME_LANDMARKS ? input.terrain : "forest"
    architecture = {
      description: `${biome[0].toUpperCase()}${biome.slice(1)} feature: ${uniformPick(BIOME_LANDMARKS[biome], rng)}`,
      ...(notableFeature ? { notableFeature } : {}),
    }
  } else {
    architecture = {
      description: uniformPick(URBAN_STREETS, rng),
      ...(notableFeature ? { notableFeature } : {}),
    }
  }

  // 2. Inhabitants / Monsters (calibrated by context)
  let inhabitants: StockLocationResult["inhabitants"]
  if (isUrban) {
    if (dInhab <= 5) inhabitants = { status: "empty", note: "Ordinary foot traffic only; no direct threat." }
    else if (dInhab <= 9) inhabitants = { status: "npc_present", note: "Notable citizen, merchant, or witness stands out here (call roll_npc if engaged)." }
    else if (dInhab <= 11) inhabitants = { status: "signs_only", note: "Suspicious watchmen, informants, or street toughs linger at the edge of view." }
    else inhabitants = { status: "monsters_active", suggestedDifficulty: "medium", note: "Immediate urban trouble or ambush brewing (call roll_encounter if it escalates)." }
  } else {
    const activeMin = isSpecial ? 7 : input.context === "dungeon_passage" ? 10 : 9
    const lurkMin = isSpecial ? 5 : 7
    const npcVal = isSpecial ? 4 : 6
    if (dInhab >= activeMin) {
      const diffRoll = rollDie(10, rng)
      const diff: "easy" | "medium" | "hard" | "deadly" =
        isSpecial
          ? (diffRoll <= 2 ? "medium" : diffRoll <= 7 ? "hard" : "deadly")
          : (diffRoll <= 3 ? "easy" : diffRoll <= 7 ? "medium" : diffRoll <= 9 ? "hard" : "deadly")
      inhabitants = {
        status: "monsters_active",
        suggestedDifficulty: diff,
        note: `Hostile occupants present (${diff} difficulty). Show observable signs or sound first before rolling initiative.`,
      }
    } else if (dInhab >= lurkMin) {
      inhabitants = {
        status: "monsters_lurking",
        suggestedDifficulty: "medium",
        note: "Something lurks in hiding or patrols nearby; allow Perception/Stealth before contact.",
      }
    } else if (dInhab === npcVal) {
      inhabitants = {
        status: "npc_present",
        note: "A non-hostile stranger, prisoner, scout, or rival explorer occupies this spot (call roll_npc).",
      }
    } else if (dInhab >= (isSpecial ? 3 : 4)) {
      inhabitants = {
        status: "signs_only",
        note: "Unoccupied right now, but fresh tracks, voices, or disturbed gear prove others pass through.",
      }
    } else {
      inhabitants = { status: "empty", note: "Quiet and unoccupied." }
    }
  }

  // 3. Clue Presence
  const clueThreshold = isSpecial ? 6 : 8
  let clue: StockLocationResult["clue"] = { present: false }
  if (dClue >= clueThreshold) {
    const cluePool = isWild
      ? getToolboxList<string>("wildernessClues", "clues-wilderness.json", { root: input.dataRoot, validate: isNonEmptyString })
      : getToolboxList<string>("dungeonClues", "clues-dungeon.json", { root: input.dataRoot, validate: isNonEmptyString })
    const skills: NonNullable<StockLocationResult["clue"]["discoverySkill"]>[] = isWild
      ? ["Survival", "Perception", "Investigation"]
      : isUrban
        ? ["Insight", "Perception", "Investigation"]
        : ["Investigation", "Perception", "Arcana"]
    clue = {
      present: true,
      text: resolveTierDc(uniformPick(cluePool, rng)),
      discoverySkill: uniformPick(skills, rng),
      dc: 11 + tier + (rollDie(4, rng) - 1),
      awardsCluePoint: true,
    }
  }

  // 4. Trap / Hazard
  const trapThreshold = isUrban ? 12 : isSpecial ? 8 : isWild ? 10 : 9
  const trap: StockLocationResult["trap"] =
    dTrap >= trapThreshold
      ? { present: true, details: rollProceduralTrap(tier, rng) }
      : { present: false }

  // 5. Treasure / Item Dressing (gate full "hoard" on occupied or special spaces, per TSAT2 6d12)
  const hasHostiles = inhabitants.status === "monsters_active" || inhabitants.status === "monsters_lurking"
  const dressingPool = getToolboxList<string>("itemDressing", "item-dressing.json", {
    root: input.dataRoot,
    validate: isNonEmptyString,
  })
  const wantDressing = input.includeDressing !== false
  let treasure: StockLocationResult["treasure"]
  if (dTreas >= (isSpecial ? 9 : 11)) {
    const hoardSize = isSpecial || (hasHostiles && dTreas === 12) ? "hoard" : "stash"
    treasure = {
      status: "hoard_hook",
      suggestedHoardSize: hoardSize,
      ...(wantDressing ? { itemDressing: [resolveTierDc(uniformPick(dressingPool, rng))] } : {}),
      note: `${hasHostiles ? "Guarded" : "Hidden or sealed"} treasure cache (call generate_hoard size: "${hoardSize}" if recovered).`,
    }
  } else if (dTreas >= 8) {
    treasure = {
      status: "minor_cache",
      suggestedHoardSize: "pocket",
      ...(wantDressing ? { itemDressing: [resolveTierDc(uniformPick(dressingPool, rng))] } : {}),
      note: 'Small coin pouch, supply cache, or single curio (call generate_loot or generate_hoard size: "pocket" if searched).',
    }
  } else if (wantDressing && dTreas >= 4) {
    const count = dTreas >= 6 ? 2 : 1
    const picked = pickDistinct(dressingPool, count, rng).map(resolveTierDc)
    treasure = {
      status: "dressing_only",
      itemDressing: picked,
      note: "Mundane scene dressing only (no major treasure).",
    }
  } else {
    treasure = { status: "none", note: "Picked clean or bare." }
  }

  // 6. Wildcard Event
  let event: StockLocationResult["event"] = { kind: "quiet" }
  if (dEvent >= 8) {
    if (dEvent === 12) {
      event = { kind: "boon_opportunity", prompt: "A shrine, relic, or fortunate opening here can grant a Boon (call roll_boon_bane action: boon)." }
    } else if (dEvent === 11) {
      event = { kind: "bane_hazard", prompt: "A lingering curse, bad omen, or foul taint risks a Bane (call roll_boon_bane action: bane)." }
    } else if (dEvent === 10) {
      event = { kind: "skill_challenge", prompt: "An active non-combat obstacle blocks or tests the party here (call skill_challenge action: roll)." }
    } else {
      const encKey = isWild ? "encountersWilderness" : isUrban ? "encountersUrban" : "encountersDungeon"
      const encFile = isWild ? "encounters-wilderness.json" : isUrban ? "encounters-urban.json" : "encounters-dungeon.json"
      const pool = getToolboxList<string>(encKey, encFile, { root: input.dataRoot, validate: isNonEmptyString })
      event = { kind: "random_encounter", prompt: resolveTierDc(uniformPick(pool, rng)) }
    }
  }

  const tags = [
    inhabitants.status !== "empty" ? `inhabitants: ${inhabitants.status}` : null,
    clue.present ? `clue (DC ${clue.dc})` : null,
    trap.present ? `trap (${trap.details!.severity}, DC ${trap.details!.detectionDc})` : null,
    treasure.status !== "none" ? `treasure: ${treasure.status}` : null,
    event.kind !== "quiet" ? `event: ${event.kind}` : null,
  ].filter(Boolean)

  return {
    context: input.context,
    tier,
    dice6d12: { architecture: dArch, inhabitants: dInhab, clue: dClue, trap: dTrap, treasure: dTreas, event: dEvent },
    architecture,
    inhabitants,
    clue,
    trap,
    treasure,
    event,
    summaryLine: `[DM 6d12 ${input.context}, Tier ${tier}] ${architecture.description}${tags.length ? ` | ${tags.join(", ")}` : " | quiet"}`,
  }
}
