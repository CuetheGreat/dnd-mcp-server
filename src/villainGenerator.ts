/**
 * Emergent Villain / BBEG & Lair Generator.
 *
 * Builds multi-dimensional villains either emergently from gathered campaign clues or fresh
 * for the party's tier: creature archetype, motivation, disposition, methods, distinctive feature,
 * exploitable flaw/weakness, humanizing likeable trait, lair architecture, and tactical lair
 * terrain features, plus a ready-to-save CampaignArc compatible with threats.ts.
 *
 * Pure module: no MCP or transport imports.
 */

import type { CampaignArc } from "./campaign.js"
import { uniformPick, type Rng } from "./dice.js"
import { partyTierForLevel, type PartyTier } from "./locationStocking.js"
import { loadToolboxDefaults, type TerrainFeatureSpec } from "./toolboxStore.js"
import type { MapTheme } from "./map/types.js"

interface VillainArchetype {
  archetype: string
  creatureTypes: string[]
  keywords: string[]
  lairs: { label: string; theme: MapTheme }[]
  minions: string
}

const ARCHETYPES: VillainArchetype[] = [
  {
    archetype: "Necromancer or Death-Sworn Sovereign",
    creatureTypes: ["Undead", "Humanoid (Wizard/Cleric)"],
    keywords: ["crypt", "bone", "grave", "corpse", "undead", "blood", "curse", "bell", "ash", "ghost", "skull", "necromancer", "lich", "vampire", "wight", "wraith"],
    lairs: [
      { label: "Sunken Catacomb & Ossuary Vault", theme: "crypt" },
      { label: "Ruined Abbey Reliquary", theme: "crypt" },
    ],
    minions: "skeletal guards, grave-robbers, and bound wights",
  },
  {
    archetype: "Coven Hag or Blight-Weaving Fey",
    creatureTypes: ["Fey", "Monstrosity"],
    keywords: ["fen", "swamp", "bog", "mire", "herb", "root", "spore", "fey", "mist", "bargain", "child", "well", "hag", "coven", "blight", "witch"],
    lairs: [
      { label: "Half-Submerged Hollow & Cypress Sanctum", theme: "forest" },
      { label: "Fungal Root-Cavern beneath a Sinkhole", theme: "cavern" },
    ],
    minions: "twisted beasts, charmed locals, and bog stalkers",
  },
  {
    archetype: "Syndicate Mastermind or Corrupt Magistrate",
    creatureTypes: ["Humanoid (Rogue/Noble)", "Shapechanger"],
    keywords: ["coin", "tax", "ledger", "guild", "barge", "smuggler", "dock", "bribe", "seal", "guard", "signet", "murder", "syndicate", "magistrate", "mastermind", "assassin", "thief", "crime"],
    lairs: [
      { label: "Fortified Cellar Warehouse & Smuggler Lock", theme: "stone" },
      { label: "Gated Estate & Private Counting-Vault", theme: "stone" },
    ],
    minions: "hired thugs, bribed bailiffs, and poison-blade assassins",
  },
  {
    archetype: "Fanatical Cult Prelate or Fiend-Bound Warlock",
    creatureTypes: ["Fiend", "Humanoid (Warlock/Cultist)"],
    keywords: ["cult", "cultist", "ritual", "altar", "rune", "infernal", "fire", "sulfur", "pact", "sacrifice", "idol", "portal", "fiend", "warlock", "demon", "devil", "prelate"],
    lairs: [
      { label: "Hidden Subterranean Shrine beneath a Ruin", theme: "crypt" },
      { label: "Volcanic or Steam-Vented Ritual Cavern", theme: "cavern" },
    ],
    minions: "masked initiates, bound imps, and zealous enforcers",
  },
  {
    archetype: "Warlord or Mercenary Tyrant",
    creatureTypes: ["Humanoid (Fighter/Warlord)", "Giant"],
    keywords: ["army", "raid", "fort", "banner", "weapon", "iron", "caravan", "deserter", "toll", "horse", "siege", "warlord", "mercenary", "tyrant", "bandit", "giant"],
    lairs: [
      { label: "Reclaimed Hilltop Watchtower & Palisade", theme: "stone" },
      { label: "Ravine Redoubt Blocking the Mountain Pass", theme: "forest" },
    ],
    minions: "hardened sellswords, scouts, and warhounds",
  },
  {
    archetype: "Planar Manipulator or Aberrant Seer",
    creatureTypes: ["Aberration", "Construct"],
    keywords: ["dream", "whisper", "eye", "portal", "mirror", "astral", "crystal", "star", "mind", "clockwork", "tower", "planar", "aberration", "aberrant", "construct", "seer"],
    lairs: [
      { label: "Crystalline Resonance Cavern", theme: "cavern" },
      { label: "Warped Observatory Spire", theme: "stone" },
    ],
    minions: "entranced thralls, clockwork sentinels, and star-spawned horrors",
  },
  {
    archetype: "Wyrm, Brood-Tyrant, or Apex Beast",
    creatureTypes: ["Dragon", "Monstrosity"],
    keywords: ["claw", "hoard", "scale", "wing", "roar", "cattle", "burn", "crater", "cliff", "egg", "lair", "dragon", "wyrm", "beast", "monstrosity"],
    lairs: [
      { label: "High Gorge Aerie & Hoard Cavern", theme: "cavern" },
      { label: "Drowned Caldera & Ruined Fortress", theme: "cavern" },
    ],
    minions: "terrified kobolds, cultists, or scavenger packs",
  },
]

const MOTIVATIONS = [
  "Reclaim an ancestral title, land, or heirloom stolen a generation ago",
  "Prevent or reverse the death of someone they refuse to let go",
  "Monopolize a vital regional resource (trade route, water, iron, or arcane ley-line)",
  "Complete an ancient rite before a celestial or seasonal deadline closes",
  "Destroy a rival faction or ruling house no matter who is caught in the middle",
  "Impose iron order on a chaotic borderland at any human cost",
  "Break free of an older pact or curse by shifting its price onto others",
  "Hoard forbidden knowledge that peers declared too dangerous to unseal",
]

const DISPOSITIONS = [
  "Coldly methodical and polite until crossed",
  "Paranoid and obsessed with testing subordinates' loyalty",
  "Charismatic and theatrical, treating conflict like a grand wager",
  "Bitterly pragmatic, viewing cruelty as mere accounting",
  "Zealously serene, convinced history will vindicate them",
  "Impatient and volatile when plans slip off schedule",
]

const METHODS = [
  "Debt traps, blackmail, and quietly compromised officials",
  "False-flag raids designed to turn neighbors against each other",
  "Patient infiltration through trusted servants and couriers",
  "Surgical nighttime abductions and erased trails",
  "Relentless siege of supply lines until resistance starves out",
  "Tempting bargains that bind desperate locals one small favor at a time",
]

const DISTINCTIVE_FEATURES = [
  "Speaks in an eerily calm murmur that forces whole rooms to go silent",
  "Bears pale burn or frost scars along one wrist hidden beneath neat cuffs",
  "Always carries a tarnished pocket compass or prayer beads tapped in rhythm",
  "Has one mismatched clouded eye that never seems to blink during lies",
  "Smells faintly of clove oil, lamp smoke, and wet iron",
  "Walks with a measured limp masked by a silver-shod walking stick",
  "Wears practical, unadorned travel clothes finer than any crown",
  "Laughs softly only when genuinely threatened",
]

const EXPLOITABLE_FLAWS = [
  "Vanity about their craft: cannot resist correcting someone who misstates their work or leaves a deliberate bait flaw.",
  "Obsessive schedule: key rituals, deliveries, or inspections always happen at fixed hours.",
  "Deeply protective of one living person, relic, or pet that can be leveraged or isolated.",
  "Over-relies on one trusted lieutenant who privately fears or resents them.",
  "Bound by a strict personal oath or superstition that forbids breaking a formal hospitality/parley rule.",
  "Vulnerable to a specific environmental counter (sunlight, running water, silver, loud bells, or broken circle).",
  "Hoards detailed private journals or ledgers that prove every crime if stolen.",
  "Underestimates 'ordinary' locals and ignores warnings delivered by lower-ranking scouts.",
]

const LIKEABLE_TRAITS = [
  "Keeps their word scrupulously once a deal is sealed on fair terms.",
  "Genuinely cares for the orphaned, displaced, or injured within their own immediate circle.",
  "Respects courage and cleverness, even from an enemy who bested their trap.",
  "Tipped generously and remembers the names of common servants and laborers.",
  "Has a dry, self-deprecating sense of humor about their own reputation.",
  "Started this path trying to fix a real injustice that the authorities ignored.",
  "Hates needless waste or mindless slaughter when clean coercion works.",
  "Loves music, rare cooking, or fine craftsmanship and pauses to admire true skill.",
]

const FIRST_NAMES = ["Maren", "Corvus", "Vesper", "Tarin", "Aldric", "Sable", "Oswin", "Ysolde", "Dorian", "Kestrel", "Vael", "Rowan", "Hester", "Bramwell"]
const SURNAMES = ["Vane", "Blackwood", "Morne", "Ashford", "Kestrel", "Thorn", "Crowley", "Harrow", "Dunmore", "Voss", "Kall", "Marrow", "Gale", "Rook"]

const CR_BAND_BY_TIER: Record<PartyTier, string> = {
  1: "CR 3-5",
  2: "CR 6-10",
  3: "CR 11-16",
  4: "CR 17-22",
}

export interface GenerateVillainInput {
  partyLevel?: number
  clues?: string[]
  name?: string
  archetypeHint?: string
  /** Existing campaign names (party, NPCs, locations) to avoid echoing when rolling a fresh name. */
  takenNames?: string[]
  /** Existing campaign quest names so saved arcs never collide on duplicate quest titles. */
  existingQuestNames?: string[]
}

export interface GeneratedVillain {
  name: string
  archetype: string
  creatureTypes: string[]
  deducedFromClues: boolean
  matchedClueKeywords: string[]
  suggestedCrBand: string
  tier: PartyTier
  motivation: string
  disposition: string
  methods: string
  distinctiveFeature: string
  exploitableFlaw: string
  likeableTrait: string
  lair: {
    name: string
    theme: MapTheme
    minions: string
    terrainFeatures: { label: string; kind: string; effect: string }[]
  }
  arcPreview: CampaignArc
  summaryLine: string
}

/** Generates a complete emergent Villain/BBEG and Lair, optionally deduced from gathered campaign clues. */
export function generateVillainAndLair(input: GenerateVillainInput = {}, rng: Rng = Math.random): GeneratedVillain {
  const rawLevel = input.partyLevel !== undefined && Number.isFinite(input.partyLevel) ? input.partyLevel : 1
  const tier = partyTierForLevel(rawLevel)
  const clueText = (input.clues ?? []).join(" ").toLowerCase()
  const hintText = (input.archetypeHint ?? "").toLowerCase()
  const combinedCorpus = `${clueText} ${hintText}`.trim()

  const matchKeywords = (arch: VillainArchetype, text: string) =>
    text.trim()
      ? arch.keywords.filter(kw => new RegExp(`\\b${kw}(?:s|es)?\\b`, "i").test(text))
      : []

  let chosen: VillainArchetype | undefined
  let matchedClueKeywords: string[] = []

  const pickBestArchetype = (text: string): { arch: VillainArchetype; hits: string[] } | undefined => {
    if (!text.trim()) return undefined
    let bestScore = 0
    let tied: { arch: VillainArchetype; hits: string[] }[] = []
    for (const arch of ARCHETYPES) {
      const hits = matchKeywords(arch, text)
      if (hits.length > bestScore) {
        bestScore = hits.length
        tied = [{ arch, hits }]
      } else if (hits.length > 0 && hits.length === bestScore) {
        tied.push({ arch, hits })
      }
    }
    return tied.length ? uniformPick(tied, rng) : undefined
  }

  // Prefer explicit archetypeHint when provided and recognized; otherwise score combined clue + hint corpus.
  const hintMatch = pickBestArchetype(hintText)
  if (hintMatch) {
    chosen = hintMatch.arch
    matchedClueKeywords = matchKeywords(chosen, clueText)
  } else {
    const clueMatch = pickBestArchetype(combinedCorpus)
    if (clueMatch) {
      chosen = clueMatch.arch
      matchedClueKeywords = matchKeywords(chosen, clueText)
    }
  }

  const deducedFromClues = Boolean(chosen && matchedClueKeywords.length > 0)
  if (!chosen) chosen = uniformPick(ARCHETYPES, rng)

  const takenWords = new Set((input.takenNames ?? []).flatMap(n => n.toLowerCase().split(/\s+/)).filter(Boolean))
  const freshPart = (pool: string[], exclude?: string) => {
    const left = pool.filter(w => !takenWords.has(w.toLowerCase()) && (!exclude || w.toLowerCase() !== exclude.toLowerCase()))
    const fallback = exclude ? pool.filter(w => w.toLowerCase() !== exclude.toLowerCase()) : pool
    return uniformPick(left.length ? left : fallback.length ? fallback : pool, rng)
  }
  const firstName = freshPart(FIRST_NAMES)
  const name = input.name?.trim() || `${firstName} ${freshPart(SURNAMES, firstName)}`
  const motivation = uniformPick(MOTIVATIONS, rng)
  const disposition = uniformPick(DISPOSITIONS, rng)
  const methods = uniformPick(METHODS, rng)
  const distinctiveFeature = uniformPick(DISTINCTIVE_FEATURES, rng)
  const exploitableFlaw = uniformPick(EXPLOITABLE_FLAWS, rng)
  const likeableTrait = uniformPick(LIKEABLE_TRAITS, rng)
  const lairSpec = uniformPick(chosen.lairs, rng)

  const defaults = loadToolboxDefaults()
  const themePool: TerrainFeatureSpec[] = [...(defaults.terrainFeatures[lairSpec.theme] ?? defaults.terrainFeatures.stone)]
  const terrainFeatures: { label: string; kind: string; effect: string }[] = []
  for (let i = 0; i < 3 && themePool.length > 0; i++) {
    const idx = Math.floor(rng() * themePool.length)
    const f = themePool.splice(idx, 1)[0]
    terrainFeatures.push({ label: f.label, kind: f.kind, effect: f.effect })
  }

  // Keep the villain's unlearned proper name out of the player-visible quest title (partySheet surfaces activeQuests[].name).
  const existingQuests = new Set((input.existingQuestNames ?? []).map(q => q.trim().toLowerCase()))
  const baseQuestName = `The Shadow Behind ${lairSpec.label}`
  let questName = baseQuestName
  let suffix = 2
  while (existingQuests.has(questName.toLowerCase())) {
    questName = `${baseQuestName} (${suffix++})`
  }
  const lv = Math.max(1, Math.min(20, Math.round(rawLevel)))
  const arcPreview: CampaignArc = {
    npcs: [
      {
        name,
        description: `${chosen.archetype}. ${distinctiveFeature}. Disposition: ${disposition}. Humanizing trait: ${likeableTrait}`,
        disposition: "hostile (hidden)",
        motive: motivation,
        nameKnown: false,
        alias: `Unseen figure behind ${lairSpec.label}`,
      },
    ],
    locations: [
      {
        name: lairSpec.label,
        description: `Hidden stronghold defended by ${chosen.minions}. Notable terrain: ${terrainFeatures.map(t => t.label).join(", ")}.`,
        notes: `DM only: stronghold of ${name} (${chosen.archetype}).`,
      },
    ],
    quest: {
      name: questName,
      status: "active",
      notes: `${name} (${chosen.archetype}) operates through ${methods.toLowerCase()} to ${motivation.toLowerCase()}.`,
      escalationStages: [
        `Quiet probes and proxy operations tied to ${methods.toLowerCase()} disturb local routines.`,
        `${name}'s agents tighten grip on key witnesses, routes, or supplies while fortifying ${lairSpec.label}.`,
        `Open crisis breaks out as ${chosen.minions} strike boldly to secure the final piece of the plan.`,
        `${name} moves directly to complete their goal: ${motivation}.`,
      ],
      escalationStage: 1,
      villain: name,
      kind: "villain",
      levelRange: [lv, Math.min(20, lv + 4)],
    },
    secrets: [
      `${name} is the true mastermind (${chosen.archetype}) based in ${lairSpec.label}. Exploitable flaw: ${exploitableFlaw}`,
    ],
  }

  return {
    name,
    archetype: chosen.archetype,
    creatureTypes: chosen.creatureTypes,
    deducedFromClues,
    matchedClueKeywords,
    suggestedCrBand: CR_BAND_BY_TIER[tier],
    tier,
    motivation,
    disposition,
    methods,
    distinctiveFeature,
    exploitableFlaw,
    likeableTrait,
    lair: {
      name: lairSpec.label,
      theme: lairSpec.theme,
      minions: chosen.minions,
      terrainFeatures,
    },
    arcPreview,
    summaryLine: `[DM Villain] ${name} — ${chosen.archetype} (${CR_BAND_BY_TIER[tier]}, lair: ${lairSpec.label})${deducedFromClues ? ` [deduced from clues: ${matchedClueKeywords.join(", ")}]` : ""}`,
  }
}
