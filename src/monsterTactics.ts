/**
 * Tactical Monster AI & Menace/Morale Engine.
 *
 * Tracks battlefield momentum ("Menace Points") as enemies take wounds or fall, and resolves
 * intelligence-aware, role-aware tactical directives so monsters flank, use cover/terrain,
 * target casters, rally, retreat, or surrender instead of blindly fighting to 0 HP.
 *
 * Pure module: no MCP or transport imports.
 */

import { rollDie, type Rng } from "./dice.js"

export const MONSTER_ROLES = [
  "auto",
  "brute",
  "skirmisher",
  "ranged",
  "caster",
  "leader",
  "beast",
  "mindless",
] as const

export type MonsterRole = (typeof MONSTER_ROLES)[number]

export type MoraleState = "pressing" | "steady" | "shaken" | "breaking" | "relentless"

export interface MonsterTacticsInput {
  combatantName: string
  hp: number
  maxHp: number
  menacePoints: number
  creatureType?: string
  intelligence?: number
  role?: MonsterRole
  hasRanged?: boolean
  hasSpecial?: boolean
  nearbyCover?: boolean
  nearbyTerrainFeature?: string
  alliesStanding?: number
  enemyCasterConcentrating?: boolean
  /** Optional commander Persuasion / CHA mod for rally attempts when morale cracks. */
  leaderCharismaMod?: number
  allyWisdomScore?: number
}

export interface MonsterTacticsResult {
  combatantName: string
  role: Exclude<MonsterRole, "auto">
  roll: number
  menacePoints: number
  total: number
  hpPercent: number
  moraleState: MoraleState
  action: string
  targetPriority: string
  terrainTip?: string
  casterFocusCheck?: { roll: number; intMod: number; total: number; dc: number; spotted: boolean }
  rallyCheck?: { roll: number; chaMod: number; total: number; dc: number; rallied: boolean }
  guidance: string
}

/**
 * Menace step earned each time an enemy takes damage (2x on enemy defeat; -1x on party damage).
 * Scales inversely with total enemy CR so swarms build morale pressure gradually while a
 * single boss or small pack feels every solid hit.
 */
export function computeMenaceStep(totalEnemyCR: number): number {
  const safeCR = Number.isFinite(totalEnemyCR) && totalEnemyCR > 0 ? totalEnemyCR : 0.5
  return Math.max(1, Math.min(20, Math.floor(20 / Math.max(0.5, safeCR))))
}

/** Estimates CR from standard 5e XP when an ad-hoc combatant has no SRD stat block. */
export function estimateCRFromXP(xp: number): number {
  if (!Number.isFinite(xp) || xp <= 0) return 0.25
  if (xp <= 25) return 0.125
  if (xp <= 50) return 0.25
  if (xp <= 100) return 0.5
  if (xp <= 200) return 1
  if (xp <= 450) return 2
  if (xp <= 700) return 3
  if (xp <= 1100) return 4
  if (xp <= 1800) return 5
  if (xp <= 2300) return 6
  if (xp <= 2900) return 7
  if (xp <= 3900) return 8
  if (xp <= 5000) return 9
  if (xp <= 5900) return 10
  if (xp <= 7200) return 11
  if (xp <= 8400) return 12
  if (xp <= 10000) return 13
  if (xp <= 11500) return 14
  if (xp <= 13000) return 15
  if (xp <= 15000) return 16
  if (xp <= 18000) return 17
  if (xp <= 20000) return 18
  if (xp <= 22000) return 19
  return 20
}

/** True for mindless creatures that ignore fear-based morale collapse (oozes, constructs, low-INT undead/plants). */
export function isMindlessCreature(creatureType?: string, intelligence?: number): boolean {
  const t = (creatureType ?? "").trim().toLowerCase()
  const intScore = typeof intelligence === "number" && Number.isFinite(intelligence) ? intelligence : undefined
  if (/\b(ooze|construct)\b/.test(t)) return true
  if (/\b(undead|plant)\b/.test(t) && intScore !== undefined && intScore <= 4) return true
  return false
}

/** True for creatures intelligent enough to parley, surrender, or read spellcasting. */
export function isIntelligentCreature(creatureType?: string, intelligence?: number): boolean {
  if (typeof intelligence === "number" && Number.isFinite(intelligence)) return intelligence >= 7
  const t = (creatureType ?? "").trim().toLowerCase()
  return /\b(humanoid|fey|fiend|celestial|dragon|giant|aberration)\b/.test(t)
}

function inferRole(input: MonsterTacticsInput): Exclude<MonsterRole, "auto"> {
  if (input.role && input.role !== "auto" && (MONSTER_ROLES as readonly string[]).includes(input.role)) return input.role
  if (isMindlessCreature(input.creatureType, input.intelligence)) return "mindless"
  const t = (input.creatureType ?? "").trim().toLowerCase()
  const intScore = typeof input.intelligence === "number" && Number.isFinite(input.intelligence) ? input.intelligence : 10
  if (/\bgiant\b/.test(t)) return "brute"
  if (/\b(beast|beasts|monstrosity)\b/.test(t)) return "beast"
  if (input.hasRanged && !input.hasSpecial) return "ranged"
  if (input.hasSpecial && intScore >= 12 && !/\bdragon\b/.test(t)) return "caster"
  if (!input.hasRanged && !input.hasSpecial && input.maxHp >= 45 && intScore <= 9) return "brute"
  if (/\bdragon\b/.test(t)) return "brute"
  return "skirmisher"
}

/**
 * Resolves a combatant's tactical decision and morale check for the current turn.
 * DM-only guidance: keeps enemy turns varied, responsive to terrain, and honest about retreat/surrender.
 */
export function resolveMonsterTactics(input: MonsterTacticsInput, rng: Rng = Math.random): MonsterTacticsResult {
  const role = inferRole(input)
  const mindless = role === "mindless" || isMindlessCreature(input.creatureType, input.intelligence)
  const intelligent = !mindless && isIntelligentCreature(input.creatureType, input.intelligence)
  const menacePoints = Number.isFinite(input.menacePoints) ? Math.max(0, Math.round(input.menacePoints)) : 0
  const safeHp = Number.isFinite(input.hp) ? input.hp : 0
  const safeMaxHp = Number.isFinite(input.maxHp) ? input.maxHp : 0
  const hpPercent = safeMaxHp > 0 ? Math.max(0, Math.min(100, Math.round((safeHp / safeMaxHp) * 100))) : 0
  const roll = rollDie(100, rng)
  const total = roll + menacePoints
  const intScore =
    typeof input.intelligence === "number" && Number.isFinite(input.intelligence)
      ? input.intelligence
      : mindless
        ? 2
        : role === "beast"
          ? 3
          : 10
  const intMod = Math.floor((intScore - 10) / 2)

  const rollCasterFocus = (): MonsterTacticsResult["casterFocusCheck"] => {
    if (!input.enemyCasterConcentrating || intScore < 8) return undefined
    const cRoll = rollDie(20, rng)
    const cTotal = cRoll + intMod
    const dc = 12
    return { roll: cRoll, intMod, total: cTotal, dc, spotted: cTotal >= dc }
  }

  const baseMoraleState: MoraleState = mindless
    ? "relentless"
    : hpPercent <= 50 && menacePoints >= 25
      ? "shaken"
      : menacePoints >= 15
        ? "steady"
        : "pressing"

  const terrainTip = input.nearbyTerrainFeature
    ? `Battlefield feature available: ${input.nearbyTerrainFeature}.`
    : undefined

  // Morale collapse bands (non-mindless only)
  if (!mindless) {
    const wantsSurrender = intelligent && hpPercent <= 20 && total >= 95
    const wantsFlee = hpPercent <= 50 && menacePoints >= 30 && total >= 85

    if (wantsSurrender || wantsFlee) {
      let rallyCheck: MonsterTacticsResult["rallyCheck"]
      const leaderCha =
        typeof input.leaderCharismaMod === "number" && Number.isFinite(input.leaderCharismaMod)
          ? input.leaderCharismaMod
          : undefined
      if (leaderCha !== undefined && (input.alliesStanding ?? 0) > 1 && role !== "leader") {
        const rRoll = rollDie(20, rng)
        const rTotal = rRoll + leaderCha
        // Higher-WIS allies keep cooler heads and are easier to rally; panicking low-WIS allies are harder to steady.
        const rawWis = typeof input.allyWisdomScore === "number" && Number.isFinite(input.allyWisdomScore) ? input.allyWisdomScore : 10
        const allyWisMod = Math.floor((rawWis - 10) / 2)
        const dc = Math.max(8, Math.min(18, 12 - allyWisMod))
        rallyCheck = { roll: rRoll, chaMod: leaderCha, total: rTotal, dc, rallied: rTotal >= dc }
        if (rallyCheck.rallied) {
          const casterFocusCheck = rollCasterFocus()
          return {
            combatantName: input.combatantName,
            role,
            roll,
            menacePoints,
            total,
            hpPercent,
            moraleState: "shaken",
            action: "Rallied defensive stand: hold formation, Dodge or strike cautiously from cover",
            targetPriority: "Nearest threat pressing the line",
            ...(terrainTip ? { terrainTip } : {}),
            ...(casterFocusCheck ? { casterFocusCheck } : {}),
            rallyCheck,
            guidance: "Morale wavered, but a leader barked them back into line. Fight defensively and refuse reckless charges.",
          }
        }
      }

      if (wantsSurrender) {
        return {
          combatantName: input.combatantName,
          role,
          roll,
          menacePoints,
          total,
          hpPercent,
          moraleState: "breaking",
          action: "Surrender or demand parley (drop weapon, yield, or bargain for life)",
          targetPriority: "Closest armed PC able to accept surrender",
          ...(terrainTip ? { terrainTip } : {}),
          ...(rallyCheck ? { rallyCheck } : {}),
          guidance: "Severely wounded with momentum lost. Unless fanatical, offer surrender, plea for quarter, or throw down arms.",
        }
      }

      return {
        combatantName: input.combatantName,
        role,
        roll,
        menacePoints,
        total,
        hpPercent,
        moraleState: "breaking",
        action: "Break and flee (Disengage or Dash toward the nearest exit or cover)",
        targetPriority: "Clear escape path away from melee threats",
        ...(terrainTip ? { terrainTip } : {}),
        ...(rallyCheck ? { rallyCheck } : {}),
        guidance: "Morale snapped (below half HP with high Menace). Prioritize escaping alive rather than trading blows.",
      }
    }
  }

  const casterFocusCheck = rollCasterFocus()

  // Unhurt enemies at low Menace (<15) should fight decisively instead of retreating on Round 1.
  const underPressure = !mindless && (menacePoints >= 15 || hpPercent <= 75)
  const effectiveTotal = mindless
    ? ((roll - 1) % 65) + 1
    : !underPressure && total > 68
      ? ((roll - 1) % 68) + 1
      : total
  // Never report "breaking" (or unpressured "shaken") when the creature held its nerve and acted aggressively.
  const moraleState: MoraleState =
    !mindless && underPressure && effectiveTotal > 84 ? "shaken" : baseMoraleState

  let action: string
  let targetPriority: string
  let guidance: string

  if (effectiveTotal <= 20) {
    if (input.nearbyTerrainFeature && !mindless) {
      action = `Exploit battlefield terrain (${input.nearbyTerrainFeature}) or force a tactical Shove/Grapple`
      targetPriority = casterFocusCheck?.spotted ? "Concentrating spellcaster" : "Target nearest the hazard or edge"
      guidance = "Press tactical advantage: shove a foe into a hazard, knock them prone for allies, or take high ground/cover."
    } else if (role === "leader") {
      action = "Coordinate allies (Help / focus-fire callout) and strike exposed flank"
      targetPriority = casterFocusCheck?.spotted ? "Concentrating spellcaster" : "Most wounded or isolated PC"
      guidance = "Direct allies onto one target and deny the party clean positioning."
    } else if (role === "ranged" || role === "caster") {
      action = "Take superior firing angle or cover and target high-priority caster/backliner"
      targetPriority = casterFocusCheck?.spotted ? "Concentrating spellcaster" : "Unarmored or wounded backline PC"
      guidance = "Stay out of melee reach, use cover, and disrupt party support."
    } else if (role === "brute") {
      action = "Bull-rush through the frontline: Shove prone, smash light cover, or grapple the toughest blocker"
      targetPriority = casterFocusCheck?.spotted ? "Break through toward concentrating spellcaster" : "Strongest frontline PC holding the line"
      guidance = "Use raw bulk and reach to shatter formation and force melee attention."
    } else {
      action = "Flank, Grapple, Shove prone, or set up Help/Pack advantage before attacking"
      targetPriority = casterFocusCheck?.spotted ? "Concentrating spellcaster" : "Closest frontline PC blocking access"
      guidance = "Fight smart and opportunistic rather than standing still trading flat swings."
    }
  } else if (effectiveTotal <= 45) {
    action = role === "ranged" || role === "caster"
      ? "Fire primary ranged attack or core offensive cantrip/spell from safe distance"
      : "Advance directly and deliver full primary attack / Multiattack"
    targetPriority = casterFocusCheck?.spotted
      ? "Concentrating spellcaster (spotted spell focus)"
      : role === "beast"
        ? "Nearest moving target or whoever last struck it"
        : "Primary frontline threat in reach"
    guidance = "Committed offensive pressure using the creature's bread-and-butter attack."
  } else if (effectiveTotal <= 68) {
    if (input.hasSpecial) {
      action = "Unleash signature feature, recharge power, breath/spell, or secondary maneuver"
      targetPriority = "Clustered foes or highest-impact target in range"
      guidance = "Spend the creature's standout ability now to swing momentum."
    } else if (input.hasRanged) {
      action = input.nearbyCover
        ? "Shift behind Half or Three-Quarters Cover and loose a ranged attack"
        : "Keep distance and pressure with ranged attacks"
      targetPriority = casterFocusCheck?.spotted ? "Concentrating spellcaster" : "Exposed target without cover"
      guidance = "Play range and sightlines rather than charging into melee."
    } else {
      action = role === "beast"
        ? "Lunge, pounce, or circle to a flanking angle on an isolated target"
        : "Aggressive press with secondary weapon, ambush strike, or flanking angle"
      targetPriority = "Wounded target or ally left uncovered"
      guidance = "Keep moving so the battlefield stays dynamic."
    }
  } else if (effectiveTotal <= 84) {
    action = input.nearbyCover
      ? "Move to cover or choke point; attack defensively or Ready an attack"
      : role === "ranged" || role === "caster"
        ? "Backpedal out of threat range and use ranged/defensive spell or Dodge"
        : "Fight cautiously: shift to defensive ground, guard an ally, or take Dodge if badly exposed"
    targetPriority = "Whoever closes into threat range"
    guidance = "Momentum is tilting against the foes; trade reckless damage for survival and positioning."
  } else {
    action = "Wary fighting retreat: Disengage toward allies, choke point, or exit while testing for escape"
    targetPriority = "Avoid opportunity attacks and keep allies between self and strongest PC"
    guidance = menacePoints >= 15
      ? "High Menace pressure. Not quite broken yet (still above retreat HP), so pull back and regroup."
      : "Wounded and wary. Not quite broken yet, so pull back and regroup."
  }

  return {
    combatantName: input.combatantName,
    role,
    roll,
    menacePoints,
    total,
    hpPercent,
    moraleState,
    action,
    targetPriority,
    ...(terrainTip ? { terrainTip } : {}),
    ...(casterFocusCheck ? { casterFocusCheck } : {}),
    guidance,
  }
}
