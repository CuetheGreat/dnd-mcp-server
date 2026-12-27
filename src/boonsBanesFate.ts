/**
 * Boons, Banes & Opt-In Daily Fate Rolls (Life Events + News Delivery Lag).
 *
 * - Boons & Banes give shrines, wild magic, curses, and heroic moments real mechanical
 *   persistence on the campaign (auto-expiring on short/long rests or when charges finish).
 * - Daily Fate Rolls (opt-in via Campaign.fateRollsEnabled) roll a quiet d100 pulse
 *   (2% Cataclysm, 3% Neutral Life Event, 2% Miracle) with realistic news delivery lag
 *   so characters' homelands, relatives, and pasts stay alive off-screen.
 *
 * Pure module: no MCP or transport imports.
 */

import { rollDie, uniformPick, type Rng } from "./dice.js"
import { partyTierForLevel, resolveTierFormulas } from "./locationStocking.js"
import { getToolboxList, loadToolboxDefaults, readLocalToolboxFile } from "./toolboxStore.js"

export type EffectDuration = "charges" | "short_rest" | "long_rest" | "quest" | "removable"

export interface BoonBaneSpec {
  name: string
  duration: EffectDuration
  charges?: number
  effect: string
  removal?: string
}

export interface CampaignEffect {
  id: string
  kind: "boon" | "bane"
  name: string
  effect: string
  /** Target character name or "Party". */
  target: string
  duration: EffectDuration
  chargesLeft?: number
  removal?: string
  addedAt: string
}

const VALID_DURATIONS = new Set<EffectDuration>(["charges", "short_rest", "long_rest", "quest", "removable"])
let effectSeq = 0

function isBoonBaneSpec(item: unknown): item is BoonBaneSpec {
  if (!item || typeof item !== "object") return false
  const e = item as Record<string, unknown>
  if (
    typeof e.name !== "string" ||
    e.name.trim().length === 0 ||
    typeof e.effect !== "string" ||
    e.effect.trim().length === 0 ||
    typeof e.duration !== "string" ||
    !VALID_DURATIONS.has(e.duration as EffectDuration)
  ) {
    return false
  }
  if (e.charges !== undefined && (typeof e.charges !== "number" || !Number.isFinite(e.charges) || e.charges < 1)) {
    return false
  }
  if (e.removal !== undefined && typeof e.removal !== "string") {
    return false
  }
  return true
}

export function rollBoon(rng: Rng = Math.random, dataRoot?: string, partyLevel = 1): BoonBaneSpec {
  const pool = getToolboxList<BoonBaneSpec>("boons", "boons.json", { root: dataRoot, validate: isBoonBaneSpec })
  const picked = uniformPick(pool, rng)
  const tier = partyTierForLevel(partyLevel)
  return {
    ...picked,
    effect: resolveTierFormulas(picked.effect, tier),
    ...(picked.removal ? { removal: resolveTierFormulas(picked.removal, tier) } : {}),
  }
}

export function rollBane(rng: Rng = Math.random, dataRoot?: string, partyLevel = 1): BoonBaneSpec {
  const pool = getToolboxList<BoonBaneSpec>("banes", "banes.json", { root: dataRoot, validate: isBoonBaneSpec })
  const picked = uniformPick(pool, rng)
  const tier = partyTierForLevel(partyLevel)
  return {
    ...picked,
    effect: resolveTierFormulas(picked.effect, tier),
    ...(picked.removal ? { removal: resolveTierFormulas(picked.removal, tier) } : {}),
  }
}

export function createCampaignEffect(
  kind: "boon" | "bane",
  spec: BoonBaneSpec,
  target: string,
  existingCount = 0,
): CampaignEffect {
  const safeCount = Number.isFinite(existingCount) ? Math.max(0, Math.round(existingCount)) : 0
  const chargesLeft =
    spec.duration === "charges"
      ? typeof spec.charges === "number" && Number.isFinite(spec.charges)
        ? Math.max(1, Math.round(spec.charges))
        : 1
      : undefined
  const removal = typeof spec.removal === "string" && spec.removal.trim() ? spec.removal.trim() : undefined
  return {
    id: `${kind}_${Date.now().toString(36)}_${safeCount + 1}_${++effectSeq}`,
    kind,
    name: spec.name.trim(),
    effect: spec.effect.trim(),
    target: target.trim() || "Party",
    duration: spec.duration,
    ...(chargesLeft !== undefined ? { chargesLeft } : {}),
    ...(removal ? { removal } : {}),
    addedAt: new Date().toISOString(),
  }
}

/**
 * Expires short_rest (and on long rest, both short_rest and long_rest) CampaignEffects.
 * When `options.targets` is passed, only effects targeting one of those characters (plus "Party"
 * unless `includeParty === false`) expire — preventing skipped/unrested characters from losing effects.
 */
export function expireCampaignEffectsOnRest(
  effects: CampaignEffect[] | undefined,
  rest: "short" | "long",
  options?: { targets?: string[]; includeParty?: boolean },
): { remaining: CampaignEffect[]; expired: CampaignEffect[] } {
  if (!effects?.length) return { remaining: [], expired: [] }
  const targetSet = options?.targets
    ? new Set(options.targets.map(t => t.trim().toLowerCase()).filter(Boolean))
    : null
  const includeParty = options?.includeParty !== false
  const matchesTarget = (e: CampaignEffect) => {
    if (!targetSet) return true
    const key = e.target.trim().toLowerCase()
    return (includeParty && key === "party") || targetSet.has(key)
  }
  const expires = (e: CampaignEffect) =>
    (rest === "long" ? e.duration === "short_rest" || e.duration === "long_rest" : e.duration === "short_rest") &&
    matchesTarget(e)
  return {
    remaining: effects.filter(e => !expires(e)),
    expired: effects.filter(expires),
  }
}

export function normalizeCampaignEffects(raw: unknown): CampaignEffect[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const usedIds = new Set<string>()
  const maxNum: Record<"boon" | "bane", number> = { boon: 0, bane: 0 }
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const e = item as Record<string, unknown>
    if (typeof e.id === "string" && e.id.trim()) {
      const id = e.id.trim()
      usedIds.add(id)
      const m = /^(boon|bane)_(\d+)$/.exec(id)
      if (m) maxNum[m[1] as "boon" | "bane"] = Math.max(maxNum[m[1] as "boon" | "bane"], Number(m[2]))
    }
  }
  const assignedIds = new Set<string>()
  const nextId = (kind: "boon" | "bane") => {
    let candidate: string
    do {
      candidate = `${kind}_${++maxNum[kind]}`
    } while (usedIds.has(candidate) || assignedIds.has(candidate))
    return candidate
  }
  const out: CampaignEffect[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const e = item as Record<string, unknown>
    if (
      (e.kind !== "boon" && e.kind !== "bane") ||
      typeof e.name !== "string" ||
      !e.name.trim() ||
      typeof e.effect !== "string" ||
      !e.effect.trim()
    ) {
      continue
    }
    const duration = (VALID_DURATIONS.has(e.duration as EffectDuration)
      ? e.duration
      : "quest") as EffectDuration
    const chargesLeft =
      duration === "charges"
        ? typeof e.chargesLeft === "number" && Number.isFinite(e.chargesLeft) && e.chargesLeft >= 1
          ? Math.round(e.chargesLeft)
          : 1
        : undefined
    const explicitId = typeof e.id === "string" && e.id.trim() ? e.id.trim() : undefined
    const id = explicitId && !assignedIds.has(explicitId) ? explicitId : nextId(e.kind)
    assignedIds.add(id)
    out.push({
      id,
      kind: e.kind,
      name: e.name.trim(),
      effect: e.effect.trim(),
      target: typeof e.target === "string" && e.target.trim() ? e.target.trim() : "Party",
      duration,
      ...(chargesLeft !== undefined ? { chargesLeft } : {}),
      ...(typeof e.removal === "string" && e.removal.trim() ? { removal: e.removal.trim() } : {}),
      addedAt: typeof e.addedAt === "string" && e.addedAt.trim() ? e.addedAt.trim() : new Date().toISOString(),
    })
  }
  return out.length ? out : undefined
}

// ---------- Daily Fate Rolls & Life Events ----------

export type FateKind = "nothing" | "cataclysm" | "neutral" | "miracle"

interface FateTablePack {
  cataclysm: string[]
  neutral: string[]
  miracle: string[]
}

const NEWS_LAG: [max: number, label: string][] = [
  [2, "Today"],
  [4, "Yesterday"],
  [8, "3-7 days ago"],
  [12, "1-2 weeks ago"],
  [14, "3-4 weeks ago"],
  [16, "1-2 months ago"],
  [18, "3-5 months ago"],
  [20, "6-12 months ago"],
]

const DELIVERY_METHODS = [
  "Sealed letter carried by a road courier",
  "Overheard from a traveling merchant or caravan",
  "A vivid dream, prayer omen, or sudden intuition",
  "A panting runner or familiar face catching up on the road",
  "A Sending spell, raven message, or temple relay",
  "Tavern gossip or a freshly posted broadsheet in town",
]

const nonEmptyStrings = (arr: unknown): string[] =>
  Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : []

function loadFateTables(dataRoot?: string): FateTablePack {
  const local = readLocalToolboxFile<Partial<FateTablePack>>("fate-events.json", dataRoot)
  const defaults = loadToolboxDefaults().fateEvents as FateTablePack
  const localCat = nonEmptyStrings(local?.cataclysm)
  const localNeu = nonEmptyStrings(local?.neutral)
  const localMir = nonEmptyStrings(local?.miracle)
  return {
    cataclysm: localCat.length ? localCat : defaults.cataclysm,
    neutral: localNeu.length ? localNeu : defaults.neutral,
    miracle: localMir.length ? localMir : defaults.miracle,
  }
}

export interface FateRollResult {
  character: string
  roll: number
  kind: FateKind
  event?: string
  occurredWhen?: string
  deliveryMethod?: string
  summaryLine: string
}

/**
 * Rolls a daily d100 Fate check for a character (01-02 Cataclysm, 50-52 Neutral Life Event,
 * 99-100 Miracle, otherwise quiet) plus optional forced kind, news lag, and delivery method.
 */
export function rollDailyFate(
  character: string,
  options: { forceKind?: Exclude<FateKind, "nothing">; dataRoot?: string; partyLevel?: number } = {},
  rng: Rng = Math.random,
): FateRollResult {
  const who = character.trim() || "Party"
  const roll = rollDie(100, rng)
  const kind: FateKind = options.forceKind
    ?? (roll <= 2 ? "cataclysm" : roll >= 50 && roll <= 52 ? "neutral" : roll >= 99 ? "miracle" : "nothing")

  if (kind === "nothing") {
    return {
      character: who,
      roll,
      kind,
      summaryLine: `Daily Fate (${who}): d100 ${roll} -> quiet morning`,
    }
  }

  const tables = loadFateTables(options.dataRoot)
  const tier = partyTierForLevel(options.partyLevel ?? 1)
  const event = resolveTierFormulas(uniformPick(tables[kind], rng), tier)
  const lagRoll = rollDie(20, rng)
  const occurredWhen = NEWS_LAG.find(([max]) => lagRoll <= max)![1]
  const deliveryMethod = uniformPick(DELIVERY_METHODS, rng)
  return {
    character: who,
    roll,
    kind,
    event,
    occurredWhen,
    deliveryMethod,
    summaryLine: `Daily Fate (${who}): d100 ${roll} -> ${kind.toUpperCase()} (${occurredWhen}, via ${deliveryMethod.toLowerCase()})`,
  }
}
