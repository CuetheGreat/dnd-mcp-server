/**
 * Procedural Settlement, District, Urban Disorder, Tavern, Rumor & Dynamic Merchant Generator.
 *
 * - Builds settlements (Thorp through Metropolis) with population, demographics, Law Strictness
 *   & Disorder Modifier (-5 martial down to +4 lawless), and typed districts with disturbance DCs.
 * - Rolls district disturbances adjusted by disorderMod plus quick street citizens.
 * - Generates taverns with room/meal pricing, innkeep hooks, and rumors blending real campaign
 *   quests/locations with local gossip.
 * - Generates realistic merchant stock directly from SRD equipment & rarity-gated magic items,
 *   always complying with srd.ts validateShopStock so stock plugs straight into NPC.shop / buy_item.
 *
 * Pure module: no MCP or transport imports.
 */

import { pickDistinct, rollDie, uniformPick, weightedPick, type Rng } from "./dice.js"
import { RARITY_VALUE_GP, itemValueInGold, listEquipment, listMagicItems, salePrice, validateShopStock } from "./srd.js"
import { getToolboxList, loadToolboxDefaults, readLocalToolboxFile } from "./toolboxStore.js"

export const SETTLEMENT_SIZES = [
  "thorp",
  "hamlet",
  "village",
  "small_town",
  "large_town",
  "small_city",
  "large_city",
  "metropolis",
] as const
export type SettlementSize = (typeof SETTLEMENT_SIZES)[number]

export const LAW_STRICTNESS = ["lawless", "lax", "moderate", "strict", "martial"] as const
export type LawStrictness = (typeof LAW_STRICTNESS)[number]

export const MERCHANT_TYPES = [
  "general",
  "weaponsmith",
  "armorer",
  "alchemist",
  "apothecary",
  "magic",
  "jeweler",
  "scrolls",
  "black_market",
  "stables",
] as const
export type MerchantType = (typeof MERCHANT_TYPES)[number]

export const MERCHANT_QUALITIES = ["poor", "modest", "wealthy", "aristocratic"] as const
export type MerchantQuality = (typeof MERCHANT_QUALITIES)[number]

export interface SettlementDistrict {
  name: string
  type: string
  disturbanceDc: number
}

export interface SettlementProfile {
  size: SettlementSize
  population: number
  lawStrictness: LawStrictness
  /** Added to d20 urban disturbance checks (-5 martial police state to +4 lawless). */
  disorderMod: number
  demographics: string
  districts: SettlementDistrict[]
  notableFeature?: string
}

const SIZE_SPECS: Record<SettlementSize, { popMin: number; popMax: number; minDistricts: number; maxDistricts: number; maxGp: number; magicRarity: string[] }> = {
  thorp: { popMin: 20, popMax: 80, minDistricts: 1, maxDistricts: 1, maxGp: 25, magicRarity: [] },
  hamlet: { popMin: 81, popMax: 350, minDistricts: 1, maxDistricts: 2, maxGp: 50, magicRarity: [] },
  village: { popMin: 351, popMax: 1000, minDistricts: 2, maxDistricts: 3, maxGp: 100, magicRarity: ["common"] },
  small_town: { popMin: 1001, popMax: 3000, minDistricts: 3, maxDistricts: 4, maxGp: 250, magicRarity: ["common"] },
  large_town: { popMin: 3001, popMax: 6000, minDistricts: 4, maxDistricts: 6, maxGp: 500, magicRarity: ["common", "uncommon"] },
  small_city: { popMin: 6001, popMax: 15000, minDistricts: 6, maxDistricts: 8, maxGp: 1500, magicRarity: ["common", "uncommon"] },
  large_city: { popMin: 15001, popMax: 35000, minDistricts: 8, maxDistricts: 11, maxGp: 5000, magicRarity: ["common", "uncommon", "rare"] },
  metropolis: { popMin: 35001, popMax: 120000, minDistricts: 10, maxDistricts: 14, maxGp: 25000, magicRarity: ["common", "uncommon", "rare", "very rare"] },
}

const DISORDER_BY_LAW: Record<LawStrictness, number> = {
  lawless: 4,
  lax: 2,
  moderate: 0,
  strict: -2,
  martial: -5,
}

const DEMOGRAPHICS = [
  "Mostly local humans with a handful of dwarven smiths and halfling traders",
  "Cosmopolitan river-port mix of humans, halflings, half-elves, and tieflings",
  "Tight-knit frontier folk, wary of outsiders and proud of self-reliance",
  "Dwarven and gnomish craft enclaves alongside human laborers and merchants",
  "Elven-influenced border settlement with woodcarvers, herbalists, and scouts",
  "Refugee-swollen crossroads where three regional dialects compete in every square",
]

const DISTRICT_TEMPLATES: { name: string; type: string; disturbanceDc: number }[] = [
  { name: "Market Square", type: "market", disturbanceDc: 13 },
  { name: "Guild Ward", type: "market", disturbanceDc: 15 },
  { name: "Dockside / River Quay", type: "docks", disturbanceDc: 11 },
  { name: "Old Quarter / Slums", type: "slums", disturbanceDc: 10 },
  { name: "Temple Row", type: "temple", disturbanceDc: 16 },
  { name: "High Terrace / Noble Ward", type: "noble", disturbanceDc: 17 },
  { name: "Lantern Lane / Tavern Row", type: "tavern", disturbanceDc: 12 },
  { name: "Gate Ward & Stables", type: "general", disturbanceDc: 13 },
  { name: "Tanneries & Craft Yard", type: "general", disturbanceDc: 13 },
  { name: "Scribes & Archive Court", type: "temple", disturbanceDc: 16 },
  { name: "Garrison Yard", type: "noble", disturbanceDc: 17 },
  { name: "Foreign / Caravan Quarter", type: "market", disturbanceDc: 12 },
  { name: "Adventurers' & Mercenary Row", type: "tavern", disturbanceDc: 11 },
  { name: "Foundry & Smithing Row", type: "general", disturbanceDc: 14 },
]

const NOTABLE_FEATURES = [
  "An ancient stone bridge spanning a steep gorge with a tollhouse at the center",
  "A bell tower whose cracked bronze bell rings out across every ward at dusk",
  "Hot mineral springs channeled into public bathhouses and dye vats",
  "A sprawling open-air stockyard and horse market held every tenday",
  "Sunken foundation ruins visible beneath the oldest cellars",
  "A fortified granary built around a dry medieval keep",
  "Windmills crowding the western ridge, grinding grain day and night",
  "A narrow timber canal network crisscrossed by footbridges and skiffs",
]

export function normalizeSettlementProfile(raw: unknown): SettlementProfile | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const s = raw as Record<string, unknown>
  if (!SETTLEMENT_SIZES.includes(s.size as SettlementSize)) return undefined
  const law = LAW_STRICTNESS.includes(s.lawStrictness as LawStrictness) ? (s.lawStrictness as LawStrictness) : "moderate"
  const districts: SettlementDistrict[] = Array.isArray(s.districts)
    ? s.districts
        .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === "object" && typeof (d as { name?: unknown }).name === "string" && String((d as { name: string }).name).trim().length > 0))
        .map(d => ({
          name: String(d.name).trim(),
          type: typeof d.type === "string" && d.type.trim() ? d.type.trim() : "general",
          disturbanceDc: typeof d.disturbanceDc === "number" && Number.isFinite(d.disturbanceDc) ? Math.round(d.disturbanceDc) : 13,
        }))
    : []
  return {
    size: s.size as SettlementSize,
    population: typeof s.population === "number" && Number.isFinite(s.population) ? Math.max(10, Math.round(s.population)) : 200,
    lawStrictness: law,
    disorderMod: typeof s.disorderMod === "number" && Number.isFinite(s.disorderMod) ? Math.round(s.disorderMod) : DISORDER_BY_LAW[law],
    demographics: typeof s.demographics === "string" && s.demographics.trim() ? s.demographics.trim() : DEMOGRAPHICS[0],
    districts,
    ...(typeof s.notableFeature === "string" && s.notableFeature.trim() ? { notableFeature: s.notableFeature.trim() } : {}),
  }
}

/** Generates a settlement profile (size, population, law strictness, disorderMod, districts, feature). */
export function generateSettlement(
  options: { name?: string; size?: SettlementSize; lawStrictness?: LawStrictness } = {},
  rng: Rng = Math.random,
): { name: string; profile: SettlementProfile; summaryLine: string } {
  const sizeWeights: { value: SettlementSize; weight: number }[] = [
    { value: "thorp", weight: 2 },
    { value: "hamlet", weight: 4 },
    { value: "village", weight: 5 },
    { value: "small_town", weight: 4 },
    { value: "large_town", weight: 3 },
    { value: "small_city", weight: 2 },
    { value: "large_city", weight: 1 },
    { value: "metropolis", weight: 1 },
  ]
  const size = options.size && SETTLEMENT_SIZES.includes(options.size)
    ? options.size
    : weightedPick(sizeWeights, s => s.weight, rng).value
  const spec = SIZE_SPECS[size]
  const population = spec.popMin + Math.floor(rng() * (spec.popMax - spec.popMin + 1))

  const lawWeights: { value: LawStrictness; weight: number }[] = [
    { value: "lawless", weight: 1 },
    { value: "lax", weight: 3 },
    { value: "moderate", weight: 5 },
    { value: "strict", weight: 3 },
    { value: "martial", weight: 1 },
  ]
  const lawStrictness = options.lawStrictness && LAW_STRICTNESS.includes(options.lawStrictness)
    ? options.lawStrictness
    : weightedPick(lawWeights, l => l.weight, rng).value
  const disorderMod = DISORDER_BY_LAW[lawStrictness]

  const distCount = spec.minDistricts + Math.floor(rng() * (spec.maxDistricts - spec.minDistricts + 1))
  const districts = pickDistinct(DISTRICT_TEMPLATES, distCount, rng)
  const demographics = uniformPick(DEMOGRAPHICS, rng)
  const notableFeature = uniformPick(NOTABLE_FEATURES, rng)
  const name = options.name?.trim() || `${size.replace(/_/g, " ")} settlement`

  const profile: SettlementProfile = {
    size,
    population,
    lawStrictness,
    disorderMod,
    demographics,
    districts,
    notableFeature,
  }
  const modStr = disorderMod === 0 ? "0" : `${disorderMod > 0 ? "+" : ""}${disorderMod}`
  return {
    name,
    profile,
    summaryLine: `Settlement "${name}" (${size.replace(/_/g, " ")}, pop ~${population}, law: ${lawStrictness}, disorder ${modStr}, ${districts.length} district(s))`,
  }
}

const isNonEmptyString = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0

export const DISTRICT_DEFAULT_DC: Record<string, number> = {
  slums: 10,
  docks: 11,
  tavern: 12,
  market: 13,
  general: 13,
  temple: 16,
  noble: 17,
}

/** Rolls an urban district disturbance check (d20 + disorderMod >= districtDc) plus a quick passerby citizen. */
export function rollDistrictEvent(
  options: { districtType?: string; disturbanceDc?: number; disorderMod?: number; dataRoot?: string } = {},
  rng: Rng = Math.random,
): {
  districtType: string
  roll: number
  disorderMod: number
  total: number
  disturbanceDc: number
  disturbanceTriggered: boolean
  disturbance?: string
  quickCitizen: string
  summaryLine: string
} {
  const districtType = (options.districtType ?? "general").trim().toLowerCase() || "general"
  const disorderMod = options.disorderMod !== undefined && Number.isFinite(options.disorderMod) ? Math.round(options.disorderMod) : 0
  const disturbanceDc =
    options.disturbanceDc !== undefined && Number.isFinite(options.disturbanceDc)
      ? Math.round(options.disturbanceDc)
      : (DISTRICT_DEFAULT_DC[districtType] ?? 13)
  const roll = rollDie(20, rng)
  const total = roll + disorderMod
  const disturbanceTriggered = total >= disturbanceDc

  const localDist = readLocalToolboxFile<Record<string, unknown>>("urban-disturbances.json", options.dataRoot)
  const defaultDist = loadToolboxDefaults().urbanDisturbances as Record<string, string[]>
  const cleanStrings = (arr: unknown): string[] => (Array.isArray(arr) ? arr.filter(isNonEmptyString) : [])
  const localTyped = cleanStrings(localDist?.[districtType])
  const localGeneral = cleanStrings(localDist?.general)
  const pool =
    (localTyped.length ? localTyped : undefined) ??
    (localGeneral.length ? localGeneral : undefined) ??
    defaultDist[districtType] ??
    defaultDist.general

  const disturbance = disturbanceTriggered ? uniformPick(pool, rng) : undefined
  const citizens = getToolboxList<string>("quickCitizens", "quick-citizens.json", {
    root: options.dataRoot,
    validate: isNonEmptyString,
  })
  const quickCitizen = uniformPick(citizens, rng)

  const modStr = disorderMod === 0 ? "" : ` ${disorderMod > 0 ? "+" : ""}${disorderMod}`
  return {
    districtType,
    roll,
    disorderMod,
    total,
    disturbanceDc,
    disturbanceTriggered,
    ...(disturbance ? { disturbance } : {}),
    quickCitizen,
    summaryLine: `Urban check (${districtType}): d20 ${roll}${modStr} = ${total} vs DC ${disturbanceDc} -> ${disturbanceTriggered ? "disturbance" : "calm street"}`,
  }
}

/** Generates a tavern (name, quality, room/meal costs, innkeep hook, and 1-3 campaign-blended rumors). */
export function generateTavern(
  options: { quality?: MerchantQuality; campaignHooks?: string[]; rumorCount?: number; dataRoot?: string } = {},
  rng: Rng = Math.random,
): {
  name: string
  quality: MerchantQuality
  roomPerNightGp: number
  mealGp: number
  atmosphere: string
  innkeepHook: string
  rumors: string[]
  summaryLine: string
} {
  const defaults = loadToolboxDefaults()
  const prefixes = defaults.tavernPrefixes as string[]
  const suffixes = defaults.tavernSuffixes as string[]
  const name = `${uniformPick(prefixes, rng)} ${uniformPick(suffixes, rng)}`
  const quality = options.quality && MERCHANT_QUALITIES.includes(options.quality)
    ? options.quality
    : uniformPick([...MERCHANT_QUALITIES], rng)
  const rates: Record<MerchantQuality, { room: number; meal: number; atmo: string }> = {
    poor: { room: 0.2, meal: 0.1, atmo: "Low rafters thick with peat smoke, sticky benches, and watered ale." },
    modest: { room: 0.5, meal: 0.3, atmo: "Warm hearth, honest mutton stew, and noisy regulars trading local news." },
    wealthy: { room: 2, meal: 0.8, atmo: "Polished oak booths, private upstairs chambers, and spiced wine in clean glass." },
    aristocratic: { room: 4, meal: 2, atmo: "Quiet carpeted parlor, silver plate, and discreet attendants who remember names." },
  }
  const innkeeps = [
    "Keeps a heavy cudgel behind the taps and asks every stranger where the road is washed out.",
    "Nurses an old feud with the tax collector and discounts rooms for people who pay in silver.",
    "Chats freely about everyone except one corner table that never gets disturbed.",
    "Takes quiet messages for a single silver piece and delivers them before dawn.",
    "Recently bought out the prior owner and is eager to hear what brings armed travelers to town.",
  ]
  const rumorPool = getToolboxList<string>("rumors", "rumors.json", {
    root: options.dataRoot,
    validate: isNonEmptyString,
  })
  const rawRumorCount = options.rumorCount !== undefined && Number.isFinite(options.rumorCount) ? options.rumorCount : 2
  const count = Math.max(1, Math.min(4, Math.round(rawRumorCount)))
  const rumors: string[] = []
  const validHooks = (options.campaignHooks ?? []).map(h => h.trim()).filter(Boolean)
  if (validHooks.length) {
    const hook = uniformPick(validHooks, rng)
    rumors.push(`Local talk connects to an active thread: ${hook}`)
  }
  const extraNeeded = Math.max(0, count - rumors.length)
  rumors.push(...pickDistinct(rumorPool, extraNeeded, rng))

  return {
    name,
    quality,
    roomPerNightGp: rates[quality].room,
    mealGp: rates[quality].meal,
    atmosphere: rates[quality].atmo,
    innkeepHook: uniformPick(innkeeps, rng),
    rumors,
    summaryLine: `Tavern "${name}" (${quality}, room ${rates[quality].room} gp/night, ${rumors.length} rumor(s))`,
  }
}

const QUALITY_PRICE_MULT: Record<MerchantQuality, number> = {
  poor: 0.85,
  modest: 1.0,
  wealthy: 1.15,
  aristocratic: 1.35,
}

const MERCHANT_FILTERS: Record<MerchantType, RegExp> = {
  general: /rope|torch|lantern|ration|waterskin|backpack|bedroll|tent|blanket|oil|tinderbox|chalk|crowbar|piton|hammer|sack|pouch|soap|mirror|bell|candle|flask|mess kit|climber|healer/i,
  weaponsmith: /sword|dagger|axe|mace|spear|bow|crossbow|bolt|arrow|javelin|halberd|glaive|flail|hammer|morningstar|rapier|scimitar|trident|whip|club|quarterstaff|sling|dart|lance|maul|pike/i,
  armorer: /armor|leather|mail|plate|shield|breastplate|half plate|hide|padded|studded/i,
  alchemist: /acid|alchemist|antitoxin|oil|vial|flask|poison|potion|holy water|perfume|tinderbox|alchemical/i,
  apothecary: /healer|herbalism|antitoxin|potion of healing|vial|poultice|perfume|soap|mortar|candle/i,
  magic: /arcane|focus|orb|crystal|rod|staff|wand|component|spellbook|parchment|ink|potion|scroll|ring|cloak|amulet|boots/i,
  jeweler: /signet|mirror|hourglass|spyglass|magnifying|jeweler|chest|lock|bell|ring|amulet/i,
  scrolls: /book|paper|parchment|ink|case|spellbook|calligrapher|cartographer|scroll|candle|sealing/i,
  black_market: /thieves|poison|caltrops|ball bearings|crowbar|grappling|hooded|disguise|forgery|dagger|hand crossbow|dart|manacles|oil|vial/i,
  stables: /saddle|bit|bridle|feed|cart|wagon|carriage|mule|horse|pony|donkey|mastiff|rope|lantern|barding/i,
}

const MAGIC_MERCHANT_FILTERS: Partial<Record<MerchantType, RegExp>> = {
  alchemist: /potion|oil|philter|elixir|dust|salve|sovereign|alchemy|poison|eversmoking|bead of/i,
  apothecary: /potion|elixir|periapt|keoghtom|salve|ointment|healing|vitality|health/i,
  scrolls: /scroll|tome|manual|book|wand|rod|staff|spellguard|spell|deck|libram/i,
  jeweler: /ring|amulet|necklace|brooch|gem|ioun|medallion|periapt|pearl|scarab|talisman|circlet|diadem|stone|cube|figurine/i,
  black_market: /dagger|cloak|boots|gloves|dust|poison|ring|hat of disguise|goggles|slippers|rope|bag|portable|chime|eyes of|deck/i,
}

export interface MerchantStockItem {
  itemName: string
  price: number
  catalogGp: number
  rarity?: string
}

/** Cached gold values for immutable built-in SRD items (homebrew items are always priced live). */
const srdGoldValueCache = new Map<string, number | undefined>()

function cachedItemValueInGold(name: string, isHomebrew?: boolean): number | undefined {
  if (isHomebrew) return itemValueInGold(name)
  if (srdGoldValueCache.has(name)) return srdGoldValueCache.get(name)
  const value = itemValueInGold(name)
  srdGoldValueCache.set(name, value)
  return value
}

/**
 * Dynamically generates realistic, catalog-validated merchant inventory sized by settlementSize,
 * merchantType, and quality. Every entry passes srd.ts validateShopStock for immediate buy_item use.
 */
export function generateMerchantStock(
  options: {
    settlementSize?: SettlementSize
    merchantType?: MerchantType
    quality?: MerchantQuality
    itemCount?: number
  } = {},
  rng: Rng = Math.random,
): {
  settlementSize: SettlementSize
  merchantType: MerchantType
  quality: MerchantQuality
  priceMultiplier: number
  stock: MerchantStockItem[]
  summaryLine: string
} {
  const settlementSize = options.settlementSize && SETTLEMENT_SIZES.includes(options.settlementSize) ? options.settlementSize : "small_town"
  const merchantType = options.merchantType && MERCHANT_TYPES.includes(options.merchantType) ? options.merchantType : "general"
  const quality = options.quality && MERCHANT_QUALITIES.includes(options.quality) ? options.quality : "modest"
  const spec = SIZE_SPECS[settlementSize]
  const baseMult = QUALITY_PRICE_MULT[quality]
  const rawItemCount =
    options.itemCount !== undefined && Number.isFinite(options.itemCount)
      ? options.itemCount
      : (settlementSize === "thorp" || settlementSize === "hamlet" ? 6 : 10)
  const targetCount = Math.max(3, Math.min(18, Math.round(rawItemCount)))

  const filterRe = MERCHANT_FILTERS[merchantType]
  const rawEquip = listEquipment()
  const filteredNames = rawEquip.filter(e => filterRe.test(e.name))
  const priceEquipmentPool = (list: { name: string; homebrew?: true }[]) => {
    const seen = new Set<string>()
    const out: { name: string; value: number; homebrew?: true }[] = []
    for (const e of list) {
      const key = e.name.toLowerCase()
      if (seen.has(key)) continue
      const value = cachedItemValueInGold(e.name, e.homebrew)
      if (value !== undefined && value > 0 && value <= spec.maxGp) {
        seen.add(key)
        out.push({ name: e.name, value, ...(e.homebrew ? { homebrew: true as const } : {}) })
      }
    }
    return out
  }

  // Filter by merchant specialty BEFORE pricing so we only read ~15-30 SRD files instead of ~240+.
  let equipPool = priceEquipmentPool(filteredNames)
  if (equipPool.length < 3) {
    // Keep affordable specialty items and supplement with a bounded fallback slice in small settlements.
    const existingKeys = new Set(equipPool.map(e => e.name.toLowerCase()))
    const remaining = rawEquip.filter(e => !existingKeys.has(e.name.toLowerCase()))
    const fallbackNames = pickDistinct(remaining, Math.min(remaining.length, 40), rng)
    equipPool = [...equipPool, ...priceEquipmentPool(fallbackNames)]
  }

  const toShopPrice = (name: string, catalogGp: number, isHomebrew?: boolean): number => {
    const jitter = 0.92 + rng() * 0.16 // +/-8% local haggle variance
    const raw = catalogGp * baseMult * jitter
    // SRD equipment and magic items always sell at half market value; call salePrice directly for homebrew/unknown.
    const floor = isHomebrew ? salePrice(name) : catalogGp / 2
    const ceiling = catalogGp * 3
    const clamped = Math.min(ceiling, Math.max(floor, raw))
    const rounded = clamped >= 5 ? Math.round(clamped) : Number(clamped.toFixed(2))
    return Math.min(ceiling, Math.max(floor, rounded))
  }

  // Reserve 1-3 slots for magic items in magic/alchemist/apothecary/scrolls/black_market/jeweler when town supports them.
  const magicFriendly = ["magic", "alchemist", "apothecary", "scrolls", "black_market", "jeweler"].includes(merchantType)
  const magicSlots =
    magicFriendly && spec.magicRarity.length > 0
      ? Math.min(3, quality === "aristocratic" ? 3 : quality === "wealthy" ? 2 : 1)
      : 0

  const mundanePicked = pickDistinct(equipPool, Math.max(2, targetCount - magicSlots), rng)
  const stock: MerchantStockItem[] = mundanePicked.map(item => ({
    itemName: item.name,
    price: toShopPrice(item.name, item.value, item.homebrew),
    catalogGp: item.value,
  }))

  if (magicSlots > 0) {
    const allowedRarities = new Set(spec.magicRarity)
    const seenMagic = new Set<string>()
    // Derive magic item value directly from RARITY_VALUE_GP (O(1), zero disk lookups across 360+ items).
    const allMagicPool = listMagicItems()
      .filter(m => allowedRarities.has(m.rarity.toLowerCase()))
      .filter(m => {
        const key = m.name.toLowerCase()
        if (seenMagic.has(key)) return false
        seenMagic.add(key)
        return true
      })
      .map(m => ({ name: m.name, rarity: m.rarity, homebrew: m.homebrew, value: RARITY_VALUE_GP[m.rarity.toLowerCase()] }))
      .filter((m): m is { name: string; rarity: string; homebrew: true | undefined; value: number } => m.value !== undefined && m.value <= spec.maxGp * 2)
    const magicRe = MAGIC_MERCHANT_FILTERS[merchantType]
    const typedMagicPool = magicRe ? allMagicPool.filter(m => magicRe.test(m.name)) : allMagicPool
    const magicPool = typedMagicPool.length > 0 ? typedMagicPool : allMagicPool
    const magicCandidates = pickDistinct(magicPool, Math.min(magicPool.length, magicSlots + 3), rng)
    let addedMagic = 0
    for (const m of magicCandidates) {
      if (addedMagic >= magicSlots) break
      if (stock.some(s => s.itemName.toLowerCase() === m.name.toLowerCase())) continue
      const catalogGp = cachedItemValueInGold(m.name, m.homebrew)
      if (catalogGp === undefined || catalogGp <= 0 || catalogGp > spec.maxGp * 2) continue
      stock.push({
        itemName: m.name,
        price: toShopPrice(m.name, catalogGp, m.homebrew),
        catalogGp,
        rarity: m.rarity,
      })
      addedMagic++
    }
  }

  // Guarantee 100% compatibility with shop.ts buy_item validation.
  validateShopStock(stock.map(s => ({ itemName: s.itemName, price: s.price })))
  stock.sort((a, b) => a.price - b.price || a.itemName.localeCompare(b.itemName))

  return {
    settlementSize,
    merchantType,
    quality,
    priceMultiplier: baseMult,
    stock,
    summaryLine: `Merchant stock (${merchantType}, ${quality}, ${settlementSize.replace(/_/g, " ")}): ${stock.length} item(s) priced ${stock[0]?.price ?? 0}-${stock[stock.length - 1]?.price ?? 0} gp`,
  }
}
