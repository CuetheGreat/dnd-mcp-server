/**
 * Structured Multi-Day Downtime Activities & Faction Renown Tracker.
 *
 * Resolves carousing, crafting, research, training, work, crime, pit fighting, recuperation,
 * and temple service with PHB lifestyle gold costs, Harptos calendar progression, complications,
 * and faction renown standing changes.
 *
 * Pure module: no MCP or transport imports.
 */

import { rollDie, uniformPick, type Rng } from "./dice.js"

export const DOWNTIME_ACTIVITIES = [
  "carouse",
  "craft",
  "research",
  "train",
  "work",
  "crime",
  "pit_fight",
  "recuperate",
  "temple_service",
] as const

export type DowntimeActivity = (typeof DOWNTIME_ACTIVITIES)[number]

export const LIFESTYLES = ["squalid", "poor", "modest", "comfortable", "wealthy", "aristocratic"] as const
export type LifestyleTier = (typeof LIFESTYLES)[number]

export const LIFESTYLE_GP_PER_DAY: Record<LifestyleTier, number> = {
  squalid: 0.1,
  poor: 0.2,
  modest: 1,
  comfortable: 2,
  wealthy: 4,
  aristocratic: 10,
}

export interface FactionStanding {
  name: string
  renown: number
  rank: string
  notes?: string
}

/** Derives a human-readable standing rank from numeric faction renown. */
export function renownRank(renown: number): string {
  if (!Number.isFinite(renown)) return "Neutral / Outsider"
  if (renown <= -10) return "Hunted / Bitter Enemy"
  if (renown < 0) return "Distrusted / Disfavored"
  if (renown < 3) return "Neutral / Outsider"
  if (renown < 10) return "Known Ally"
  if (renown < 25) return "Trusted Agent"
  if (renown < 50) return "Champion"
  return "Pillar of the Order"
}

export function normalizeFactions(raw: unknown): FactionStanding[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const byKey = new Map<string, FactionStanding>()
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const e = item as Record<string, unknown>
    if (typeof e.name !== "string" || !e.name.trim()) continue
    const name = e.name.trim()
    const key = name.toLowerCase().replace(/\s+/g, " ")
    const renown = typeof e.renown === "number" && Number.isFinite(e.renown) ? Math.round(e.renown) : 0
    const existing = byKey.get(key)
    byKey.set(key, {
      name: existing?.name ?? name,
      renown,
      rank: renownRank(renown),
      ...(typeof e.notes === "string" && e.notes.trim() ? { notes: e.notes.trim() } : existing?.notes ? { notes: existing.notes } : {}),
    })
  }
  const out = [...byKey.values()]
  return out.length ? out : undefined
}

const COMPLICATIONS: Record<DowntimeActivity, string[]> = {
  carouse: [
    "A rival took offense at a careless toast and now expects either an apology or a duel.",
    "You ran up a side tab or promised a favor you barely remember to a shrewd local.",
    "Someone overheard your tavern talk and passed word to an unfriendly faction.",
  ],
  craft: [
    "A key component turned out flawed, costing extra time or attracting a suspicious guild inspector.",
    "A local artisan resents an unlicensed competitor working in their ward.",
    "A buyer offers double coin to divert your finished piece to them instead.",
  ],
  research: [
    "Someone else recently requested the exact same dusty volumes and left a watcher behind.",
    "A critical page was torn out; finding the missing copy points toward a restricted archive or NPC.",
    "The scholar assisting you demands a favor in return for keeping your query private.",
  ],
  train: [
    "Your instructor has an old enemy who mistakes you for their sworn apprentice.",
    "A sparring mishap leaves sore ribs or strained gear until your next long rest.",
    "The guild demands a modest certification fee or public demonstration.",
  ],
  work: [
    "Your employer tries to shortchange the final day's wage, forcing negotiation or walking away.",
    "A guild rival blames you for undercutting local rates.",
    "A shady client hires the shop while you are on duty and leaves an unwanted parcel behind.",
  ],
  crime: [
    "A fence lowers the payout sharply, claiming the watch is already asking questions.",
    "A witness caught a clear glimpse of your cloak or build near the scene.",
    "A local thieves' crew demands a 25% street cut for operating on their turf.",
  ],
  pit_fight: [
    "A losing gambler blames you for fixing the bout and hires two bruisers to wait outside.",
    "A bruised opponent nurses a bitter grudge and vows a rematch in public.",
    "The promoter skims the purse unless confronted.",
  ],
  recuperate: [
    "The healer or innkeeper asks you to check on a troubling local patient or stray omen.",
    "Word of your quiet stay reaches an acquaintance who drops by unannounced.",
    "Restless fever dreams linger, hinting at an active campaign threat.",
  ],
  temple_service: [
    "A junior priest envies the elder's favor toward you and spreads quiet doubt.",
    "A desperate parishioner pleads for direct armed intervention outside the temple's remit.",
    "A rival sect notes your name and affiliation with cool interest.",
  ],
}

export interface DowntimeInput {
  character: string
  activity: DowntimeActivity
  days: number
  lifestyle?: LifestyleTier
  /** Character's skill/tool/ability check total (optional; rolls d20 + defaultCheckMod if omitted). */
  checkTotal?: number
  /** Fallback check modifier when checkTotal is omitted (derived from character sheet in index.ts, else +2). */
  defaultCheckMod?: number
  faction?: string
  itemOrTopic?: string
}

export interface DowntimeResult {
  character: string
  activity: DowntimeActivity
  days: number
  lifestyle: LifestyleTier
  lifestyleCostGp: number
  goldDeltaGp: number
  netGoldGp: number
  checkTotal: number
  outcomeTier: "poor" | "modest" | "strong" | "exceptional"
  outcome: string
  renownDelta: number
  complication?: string
  summaryLine: string
}

/** Resolves a multi-day downtime stretch, computing lifestyle expenses, earnings/progress, renown shift, and complications. */
export function resolveDowntimeActivity(input: DowntimeInput, rng: Rng = Math.random): DowntimeResult {
  const character = input.character.trim()
  if (!character) throw new Error("Downtime requires a non-empty `character`.")
  if (!DOWNTIME_ACTIVITIES.includes(input.activity)) {
    throw new Error(`Unknown downtime activity "${String(input.activity)}". Valid activities: ${DOWNTIME_ACTIVITIES.join(", ")}.`)
  }
  if (!Number.isFinite(input.days) || input.days < 1) {
    throw new Error(`Downtime days must be a finite number >= 1, got ${input.days}.`)
  }
  if (input.checkTotal !== undefined && !Number.isFinite(input.checkTotal)) {
    throw new Error(`Downtime checkTotal must be a finite number, got ${input.checkTotal}.`)
  }
  const days = Math.max(1, Math.min(365, Math.round(input.days)))
  const lifestyle: LifestyleTier = input.lifestyle && input.lifestyle in LIFESTYLE_GP_PER_DAY ? input.lifestyle : "modest"
  const lifestyleCostGp = Number((LIFESTYLE_GP_PER_DAY[lifestyle] * days).toFixed(2))
  const fallbackMod = input.defaultCheckMod !== undefined && Number.isFinite(input.defaultCheckMod) ? Math.round(input.defaultCheckMod) : 2
  const checkTotal = input.checkTotal !== undefined ? Math.round(input.checkTotal) : rollDie(20, rng) + fallbackMod
  const outcomeTier: DowntimeResult["outcomeTier"] =
    checkTotal <= 9 ? "poor" : checkTotal <= 14 ? "modest" : checkTotal <= 19 ? "strong" : "exceptional"

  let goldDeltaGp = 0
  let renownDelta = 0
  let outcome = ""
  const subject = input.itemOrTopic?.trim() ? ` (${input.itemOrTopic.trim()})` : ""
  // Multi-day scale for non-linear activities (1-5d = 1x, 6-10d = 2x, 11-15d = 3x, capped at 4x).
  const workweeks = Math.max(1, Math.min(4, Math.ceil(days / 5)))

  switch (input.activity) {
    case "carouse": {
      const extraSpend = Math.round(days * (lifestyle === "aristocratic" ? 10 : lifestyle === "wealthy" ? 5 : 2))
      goldDeltaGp = -extraSpend
      if (outcomeTier === "poor") {
        outcome = `Awkward nights out${subject}: spent ${extraSpend} gp with little to show besides sore heads.`
      } else if (outcomeTier === "modest") {
        const contacts = workweeks
        outcome = `Made ${contacts} useful local contact${contacts > 1 ? "s" : ""} and picked up ${contacts} fresh rumor${contacts > 1 ? "s" : ""}${subject}.`
        renownDelta = input.faction ? workweeks : 0
      } else if (outcomeTier === "strong") {
        const contacts = workweeks + 1
        outcome = `Won warm standing: gained ${contacts} solid contacts, ${contacts} concrete rumors, and +${workweeks} Clue Point lead${workweeks > 1 ? "s" : ""}${subject}.`
        renownDelta = workweeks
      } else {
        outcome = `Toast of the ward: gained an influential ally, ${workweeks + 1} actionable leads, and notable local goodwill${subject}.`
        renownDelta = workweeks * 2
      }
      break
    }
    case "craft": {
      // 2024 PHB crafting pace: 10 gp market value/day (5 gp material cost/day).
      const marketValue = days * (outcomeTier === "exceptional" ? 15 : outcomeTier === "strong" ? 12 : outcomeTier === "modest" ? 10 : 5)
      const materialCost = Number((marketValue / 2).toFixed(2))
      goldDeltaGp = -materialCost
      outcome = `Crafted ${marketValue} gp worth of progress${subject} (materials cost ${materialCost} gp).`
      break
    }
    case "research": {
      const archiveFees = Math.round(days * 2)
      goldDeltaGp = -archiveFees
      const baseLore = outcomeTier === "poor" ? 0 : outcomeTier === "modest" ? 1 : outcomeTier === "strong" ? 2 : 3
      const lorePieces = baseLore * workweeks
      outcome = lorePieces === 0
        ? `Hit dead ends in local records${subject} (archive fees ${archiveFees} gp).`
        : `Uncovered ${lorePieces} verified piece${lorePieces > 1 ? "s" : ""} of lore${subject} (consider awarding ${Math.min(3, lorePieces)} Clue Point${lorePieces > 1 ? "s" : ""}; fees ${archiveFees} gp).`
      break
    }
    case "train": {
      const tuition = days * 1
      goldDeltaGp = -tuition
      const effectiveDays = outcomeTier === "exceptional" ? Math.round(days * 1.5) : outcomeTier === "strong" ? Math.round(days * 1.25) : outcomeTier === "modest" ? days : Math.max(1, Math.floor(days * 0.5))
      outcome = `Logged ${effectiveDays} effective training day(s)${subject} (tuition ${tuition} gp; 5e proficiency typically requires 50-70 effective days or 10 workweeks minus INT mod).`
      break
    }
    case "work": {
      const rate = outcomeTier === "poor" ? 0.5 : outcomeTier === "modest" ? 2 : outcomeTier === "strong" ? 4 : 6
      goldDeltaGp = Number((days * rate).toFixed(2))
      outcome = `Earned ${goldDeltaGp} gp through honest trade or guard work${subject} (${rate} gp/day).`
      if (outcomeTier === "exceptional" && input.faction) renownDelta = workweeks
      break
    }
    case "crime": {
      if (outcomeTier === "poor") {
        const fine = Math.max(5, days * 5)
        goldDeltaGp = -fine
        renownDelta = input.faction ? -1 : 0
        outcome = `Job went sour${subject}: lost ${fine} gp in bribes, bail, or blown gear.`
      } else {
        const haul = days * (outcomeTier === "modest" ? 5 : outcomeTier === "strong" ? 12 : 25)
        goldDeltaGp = haul
        outcome = `Pulled off a quiet score${subject}, netting ${haul} gp.`
      }
      break
    }
    case "pit_fight": {
      if (outcomeTier === "poor") {
        outcome = `Rough bouts${subject}: bruised and outmatched, earning no purse.`
      } else {
        const purse = days * (outcomeTier === "modest" ? 5 : outcomeTier === "strong" ? 15 : 30)
        goldDeltaGp = purse
        renownDelta = outcomeTier === "exceptional" ? workweeks * 2 : outcomeTier === "strong" ? workweeks : 0
        outcome = `Won crowd backing in the ring${subject}, claiming ${purse} gp in purses.`
      }
      break
    }
    case "recuperate": {
      const exhaustionNote = days === 1 ? "1 level of Exhaustion cleared" : `up to ${days} levels of Exhaustion cleared`
      outcome =
        outcomeTier === "poor"
          ? `Slow recovery over ${days} day(s): full HP and ${exhaustionNote}, but lingering soreness remains.`
          : `Thorough recovery over ${days} day(s): full HP/Hit Dice, ${exhaustionNote}, and advantage on saving throws against one lingering poison or disease for 24 hours.`
      break
    }
    case "temple_service": {
      const baseRenown = outcomeTier === "poor" ? 0 : outcomeTier === "modest" ? 1 : outcomeTier === "strong" ? 2 : 3
      renownDelta = baseRenown * workweeks
      outcome =
        renownDelta === 0
          ? `Performed quiet chores for ${days} day(s)${subject} with polite thanks.`
          : `Earned +${renownDelta} Renown through faithful service${subject}${outcomeTier === "exceptional" ? " and a minor temple blessing (consider rolling a Boon)" : ""}.`
      break
    }
  }

  const netGoldGp = Number((goldDeltaGp - lifestyleCostGp).toFixed(2))
  const compThreshold = input.activity === "crime" ? 6 : input.activity === "carouse" || input.activity === "pit_fight" ? 4 : 2
  const compRoll = rollDie(20, rng)
  const complication = compRoll <= compThreshold ? uniformPick(COMPLICATIONS[input.activity], rng) : undefined

  const netStr = netGoldGp === 0 ? "0 gp net" : `${netGoldGp > 0 ? "+" : ""}${netGoldGp} gp net`
  const renownStr = renownDelta !== 0 ? `, ${renownDelta > 0 ? "+" : ""}${renownDelta} renown` : ""
  const compStr = complication ? " [complication!]" : ""

  return {
    character,
    activity: input.activity,
    days,
    lifestyle,
    lifestyleCostGp,
    goldDeltaGp,
    netGoldGp,
    checkTotal,
    outcomeTier,
    outcome,
    renownDelta,
    ...(complication ? { complication } : {}),
    summaryLine: `Downtime (${character}, ${input.activity}, ${days}d ${lifestyle}): check ${checkTotal} (${outcomeTier}, ${netStr}${renownStr})${compStr}`,
  }
}
