/**
 * Lightweight, zero-network canon-lookup hint builders for Antigravity's `search_web` tool.
 *
 * Emits compact, ready-to-run `forgottenrealms.fandom.com` (or D&D 5e 2024 rules) queries at
 * prep/arrival/festival/downtime/lookup boundaries — never mid-combat, never overriding local
 * campaign canon, and always keeping DM-only wiki spoilers behind the screen.
 */

export interface WebCanonLookupHint {
  tool: "search_web"
  domain: string
  query: string
  note: string
}

const NON_FR_SETTINGS_RE = /\b(eberron|greyhawk|ravenloft|barovia|dragonlance|krynn|dark\s+sun|athas|spelljammer|planescape|exandria|wildemount|strixhaven|theros|ravnica|homebrew\s+world)\b/i

export function isForgottenRealmsSetting(setting?: string): boolean {
  if (!setting || !setting.trim()) return true
  if (NON_FR_SETTINGS_RE.test(setting)) return false
  return true
}

const CANON_FR_PLACES: readonly string[] = [
  "Waterdeep",
  "Neverwinter",
  "Baldur's Gate",
  "Luskan",
  "Port Llast",
  "Daggerford",
  "Phandalin",
  "Triboar",
  "Silverymoon",
  "Candlekeep",
  "Mirabar",
  "Ten-Towns",
  "Bryn Shander",
  "Targos",
  "Easthaven",
  "Lonelywood",
  "Bremen",
  "Fireshear",
  "Calimport",
  "Calimshan",
  "Athkatla",
  "Amn",
  "Suzail",
  "Marsember",
  "Arabel",
  "Eveningstar",
  "Cormyr",
  "Mulmaster",
  "Phlan",
  "Hillsfar",
  "Melvaunt",
  "Zhentil Keep",
  "Port Nyanzaru",
  "Chult",
  "Yartar",
  "Loudwater",
  "Secomber",
  "Red Larch",
  "Amphail",
  "Leilon",
  "Longsaddle",
  "Beregost",
  "Westgate",
  "Selgaunt",
  "Saerloon",
  "Sembia",
  "Caer Callidyrr",
  "Moonshae",
  "Rashemen",
  "Immilmar",
  "Thay",
  "Icewind Dale",
  "High Forest",
  "Menzoberranzan",
  "Gauntlgrym",
  "Mithral Hall",
  "Citadel Adbar",
  "Helm's Hold",
  "Summit Hall",
  "Dragonspear",
  "Mintarn",
  "Lantan",
  "Halruaa",
  "Evermeet",
  "Anauroch",
  "Underdark",
  "Sword Coast",
]

const CANON_FR_FACTIONS: readonly string[] = [
  "Harpers",
  "Zhentarim",
  "Black Network",
  "Lords' Alliance",
  "Order of the Gauntlet",
  "Emerald Enclave",
  "Xanathar Guild",
  "Xanathar",
  "Watchful Order",
  "Bregan D'aerthe",
  "Red Wizards",
  "Flaming Fist",
  "Cult of the Dragon",
  "Arcane Brotherhood",
  "Hosttower",
  "Shadow Thieves",
  "Purple Dragon",
  "Knights of Samular",
  "Order of the Aster",
  "House of Inspired Hands",
  "Force Grey",
  "Blackstaff",
  "Avowed",
  "Kraken Society",
  "Cowled Wizards",
  "Wychlaran",
]

function matchKnownEntry(text: string, list: readonly string[]): string | undefined {
  const lower = text.trim().toLowerCase()
  if (!lower) return undefined
  for (const item of list) {
    const escaped = item.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    if (new RegExp(`\\b${escaped}\\b`, "i").test(lower)) return item
  }
  return undefined
}

export function canonSettlementLookup(placeName: string, setting?: string): WebCanonLookupHint | undefined {
  if (!isForgottenRealmsSetting(setting)) return undefined
  const matched = matchKnownEntry(placeName, CANON_FR_PLACES)
  if (!matched) return undefined
  return {
    tool: "search_web",
    domain: "forgottenrealms.fandom.com",
    query: `${matched} 1492 DR landmarks inns rulers Forgotten Realms`,
    note: `Canon FR location detected ("${matched}"): optionally use search_web on arrival/prep to pull real inns, districts, local watch, and 1492 DR rumors (live campaign state always overrides wiki canon; keep DM-only wiki secrets in add_secret/dmNotes).`,
  }
}

export function canonFestivalLookup(
  festivals: string[],
  location?: string,
  setting?: string,
): WebCanonLookupHint | undefined {
  if (!isForgottenRealmsSetting(setting) || festivals.length === 0) return undefined
  const first = festivals[0]!
  const placePart = location && matchKnownEntry(location, CANON_FR_PLACES) ? ` ${matchKnownEntry(location, CANON_FR_PLACES)}` : ""
  return {
    tool: "search_web",
    domain: "forgottenrealms.fandom.com",
    query: `${first} festival traditions customs${placePart} Forgotten Realms`,
    note: `Harptos observance active/crossed (${festivals.join(", ")}): optionally use search_web on forgottenrealms.fandom.com for authentic festival customs, food, drinks, and street events.`,
  }
}

export function canonFactionLookup(factionOrTopic: string, setting?: string): WebCanonLookupHint | undefined {
  if (!isForgottenRealmsSetting(setting)) return undefined
  const matched = matchKnownEntry(factionOrTopic, CANON_FR_FACTIONS)
  if (!matched) return undefined
  return {
    tool: "search_web",
    domain: "forgottenrealms.fandom.com",
    query: `${matched} 1492 DR leadership ranks rivalries Forgotten Realms`,
    note: `Canon FR faction detected ("${matched}"): optionally use search_web behind the DM screen for 1492 DR ranks, symbols, safe houses, and rivalries (keep hidden faction truths in add_secret/dmNotes).`,
  }
}

export function canonMonsterEcologyLookup(monsterName: string, setting?: string): WebCanonLookupHint | undefined {
  if (!isForgottenRealmsSetting(setting) || !monsterName.trim()) return undefined
  return {
    tool: "search_web",
    domain: "forgottenrealms.fandom.com",
    query: `${monsterName.trim()} ecology lair behavior tactics Forgotten Realms`,
    note: "Optional prep-only ecology lookup (never mid-combat): pull lair smells, hunting behavior, and speech/loot flavor without modifying the stat block.",
  }
}

export function canonVillainEcologyLookup(archetype: string, setting?: string): WebCanonLookupHint | undefined {
  if (!isForgottenRealmsSetting(setting) || !archetype.trim()) return undefined
  return {
    tool: "search_web",
    domain: "forgottenrealms.fandom.com",
    query: `${archetype.trim()} lair lore minions Forgotten Realms`,
    note: "DM-only prep lookup: enrich this villain archetype's lair atmosphere and Forgotten Realms ties while keeping DM secrets hidden.",
  }
}

export function srdMissWebHint(category: string, name: string): string {
  return `Not in local SRD 5.2 / homebrew — use search_web to verify official D&D 5e (2024) rules for ${category} "${name}", show the transcription to the player, and save it via homebrew_add once approved.`
}

export function glossaryMissWebHint(name: string): string {
  return `Not in local glossary — use search_web with domain "forgottenrealms.fandom.com" to verify canon lore for "${name}", and optionally persist recurring entries via homebrew_add (kind: "glossary").`
}
