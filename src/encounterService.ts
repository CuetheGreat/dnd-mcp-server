/**
 * Encounter orchestration that sits between the MCP handlers (index.ts) and the storage-agnostic
 * Encounter class: resolving raw start_encounter input into Combatants (persisted character,
 * SRD monster, or ad-hoc), the "one active encounter" guard, the delete-character guard, and the
 * XP award at end_encounter. Lives here, not in index.ts, so it can be tested without an MCP
 * client. No MCP/transport imports.
 */

import fs from "fs"
import path from "path"
import crypto from "crypto"
import { atomicWriteFileSync, readJson } from "./atomicWrite.js"
import type { Campaign } from "./campaign.js"
import { campaignEncounterFile, exists as campaignExists, getActiveName, load as loadCampaign, logRuling } from "./campaignStore.js"
import {
  abilityModifier,
  exhaustionPenalty,
  saveConditionEffects,
  resolveAttack,
  tickConditionsList,
  type Ability,
  type AttackResult,
  type Character,
  type InventoryItem,
  freeCastResource,
} from "./character.js"
import { addItemFromCatalog } from "./characterBuilder.js"
import { exists, loadOrThrow, save, slugify } from "./characterStore.js"
import { DEFAULT_CHAOS, makeImmune, parseDamageNotation, rollCheck, rollD20, rollDamage, rollNotation, type CheckResult, type DamageRollResult } from "./dice.js"
import { Encounter, isCombatantDead, suggestEncounterDifficulty, type CombatEvent, type Combatant, type CombatantIntel, type EncounterDifficulty, type EncounterSnapshot, type MovementTrail, type TurnState } from "./encounter.js"
import { fuzzyMatch } from "./fuzzyMatch.js"
import { dataDir } from "./paths.js"
import { generateHoard, inventoryName, lootCreature, lootTables, type CreatureLoot, type Hoard, type HoardSize, type LootItem } from "./loot.js"
import { prepareSpell, slotResourceName, spellSlotsFor, syncSpellSlots } from "./spellcasting.js"
import { MAX_COMBATANT_XP, exactName, findCondition, findMonsterExact, monsterStatBlock, srdSlugify, type MonsterAction, type MonsterStatBlock } from "./srd.js"
import { attackLine, checkLine, conditionsText, d20Text, damageText, hpText } from "./summary.js"
import { MASTERY_EFFECTS, findClass2024, findSpecies2024, findSpell2024, parseSizeCategory, weaponProfile, type WeaponProfile } from "./srd2024.js"
import {
  combatantsInAoe,
  computeVisibleCells,
  expandRectsToCellSet,
  lineOfSightAndCover,
  moveDistanceFeet,
  normalizeTokenSize,
  occupiedCells,
  opportunityAttackThreats,
  packCellsToRects,
  pathMovementCostFt,
  tokenCenter,
  tokenDistanceFeet,
  tokenOccupiedSpan,
  zoneFromDistanceFeet,
  type CoverGrade,
} from "./map/geometry.js"
import {
  computeCampaignMapImageHash,
  listAvailableMapImages,
  loadCampaignMapImageData,
  resolveCampaignMapImageFile,
} from "./atlasService.js"
import { autoPlaceCombatants, findNearestPlacement, generateBattleMap, getMapCell, markOccupied, renderBattleMapSvg, type GenerateMapInput } from "./map/mapGenerator.js"
import type { AoeShape, AoeTemplate, BattleMapState, FogRect, MapObject, MapObjectKind } from "./map/types.js"
import { computeMenaceStep, estimateCRFromXP } from "./monsterTactics.js"
import { seedBattlefieldFeatures } from "./terrainFeatures.js"
import { encounterView } from "./views.js"

/** One raw combatant as passed to start_encounter, before it's resolved to a persisted character, SRD monster, or ad-hoc entry. */
export interface CombatantInput {
  name: string
  modifier: number
  hp?: number
  maxHp?: number
  ac?: number
  xp?: number
  monster?: string
  team?: string
  /** Optional observable gear/appearance cues visible at a glance (e.g. ["Rusty chain shirt", "Hooked spear"]). */
  visibleGear?: string[]
}

/**
 * Best-effort size category for a persisted-character combatant, sourced from their species' SIZE
 * trait -- a visual nicety, not a hard requirement, so any failure (no race set, an unmatched
 * species name, a missing SIZE trait, or a dual-choice species parseSizeCategory can't resolve)
 * falls back to undefined instead of aborting start_encounter for every combatant.
 */
export function resolvePersistedCharacterSizeCategory(race: string | undefined): string | undefined {
  if (!race) return undefined
  try {
    const species = exactName(findSpecies2024(race) as { name: string; traits: Array<{ name: string; desc: string }> }, race, "Species")
    const sizeTrait = species.traits.find(t => t.name === "Size")
    return sizeTrait ? parseSizeCategory(sizeTrait.desc) : undefined
  } catch {
    return undefined
  }
}

/** A saved character's initiative modifier: 2024 Alert (a feat, or a trait named "Alert"/"Feat: Alert") adds Proficiency Bonus; Exhaustion is -2 per level on every d20 test. */
export function initiativeModifier(char: Character): number {
  const alert =
    [...char.feats, char.backgroundFeat].some(f => typeof f === "string" && /^(feat:\s*)?alert$/i.test(f.trim())) ||
    char.traits.some(t => /^(feat:\s*)?alert$/i.test(t.name.trim()))
  return (
    char.abilityModifier("dex") +
    (alert ? char.proficiencyBonus : 0) +
    char.equipmentAbilityCheckBonus() -
    char.exhaustionPenalty()
  )
}

// A name with no usable slug ("???", an emoji) can't be a saved character, so it's ad-hoc.
function isSavedName(name: string): boolean {
  try {
    return exists(name)
  } catch {
    return false
  }
}

/** Caller-supplied stats for an ad-hoc combatant stay inside what any SRD creature could have. */
function assertAdHocStats(c: CombatantInput): void {
  const check = (field: string, value: number | undefined, min: number, max: number) => {
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
      throw new Error(`Ad-hoc combatant "${c.name}": ${field} must be a whole number from ${min} to ${max}, got ${value}.`)
    }
  }
  check("maxHp", c.maxHp, 1, 1000)
  check("hp", c.hp, 0, c.maxHp ?? 1000)
  check("ac", c.ac, 1, 30)
  check("modifier", c.modifier, -5, 15)
}

/** Resolves one raw input to a Combatant: a persisted character's real stats win, then an SRD monster's, else the caller-supplied ad-hoc values. */
export function resolveCombatant(c: CombatantInput): Combatant {
  if (c.xp !== undefined && (!Number.isInteger(c.xp) || c.xp < 0 || c.xp > MAX_COMBATANT_XP)) {
    throw new Error(`Combatant "${c.name}": xp must be a whole number from 0 to ${MAX_COMBATANT_XP}, got ${c.xp}.`)
  }
  if (isSavedName(c.name)) {
    if (c.monster) throw new Error(`"${c.name}" is a saved character, so it can't also be a "${c.monster}" monster: give the monster combatant a different name (e.g. "${c.name} 1").`)
    const char = loadOrThrow(c.name)
    return {
      name: char.name,
      hp: char.hp,
      maxHp: char.maxHP,
      ac: char.effectiveAC(),
      initiative: rollD20({ modifier: initiativeModifier(char) }).total,
      isPersistedCharacter: true,
      xp: c.xp ?? 0,
      team: c.team,
      conditions: char.conditions,
      sizeCategory: resolvePersistedCharacterSizeCategory(char.race),
      speed: char.effectiveSpeed(),
      isDead: char.isDead(),
      ...(char.tempHP ? { tempHp: char.tempHP } : {}),
      ...(char.tempHP && char.tempHPSource ? { tempHpSource: char.tempHPSource } : {}),
      ...(char.concentration ? { concentratingOn: char.concentration } : {}),
    }
  }
  if (c.monster) {
    const monster = findMonsterExact(c.monster) as {
      name: string
      hit_points: number
      armor_class: Array<{ value: number }>
      xp: number
      dexterity: number
      size: string
      speed?: Record<string, string | number>
    }
    const rawWalk = monster.speed?.walk ?? monster.speed?.fly ?? monster.speed?.swim
    const parsedSpeed = typeof rawWalk === "number" ? rawWalk : typeof rawWalk === "string" ? Number.parseInt(rawWalk, 10) : NaN
    const visibleGear = c.visibleGear?.map(g => g.trim()).filter(Boolean)
    return {
      name: c.name,
      hp: monster.hit_points,
      maxHp: monster.hit_points,
      ac: monster.armor_class?.[0]?.value ?? 10,
      initiative: rollD20({ modifier: abilityModifier(monster.dexterity) }).total,
      isPersistedCharacter: false,
      xp: monster.xp,
      monsterName: monster.name,
      team: c.team,
      sizeCategory: monster.size,
      speed: Number.isFinite(parsedSpeed) && parsedSpeed > 0 ? parsedSpeed : 30,
      ...(visibleGear?.length ? { intel: { visibleGear } } : {}),
    }
  }
  if (c.hp === undefined || c.maxHp === undefined || c.ac === undefined) {
    throw new Error(`Ad-hoc combatant "${c.name}" must have hp, maxHp, and ac defined (or a monster name).`)
  }
  assertAdHocStats(c)
  const visibleGear = c.visibleGear?.map(g => g.trim()).filter(Boolean)
  return {
    name: c.name,
    hp: c.hp,
    maxHp: c.maxHp,
    ac: c.ac,
    initiative: rollD20({ modifier: c.modifier }).total,
    isPersistedCharacter: false,
    xp: c.xp ?? 0,
    team: c.team,
    ...(visibleGear?.length ? { intel: { visibleGear } } : {}),
  }
}

/** One raw reinforcement/late-arrival combatant for encounter_add_combatant. */
export interface AddCombatantInput extends CombatantInput {
  /** Optional explicit initiative total (skips rolling initiative when joining on a fixed count or shared wave initiative). */
  initiative?: number
  /** Optional explicit battle-map grid X coordinate (0-indexed column). */
  x?: number
  /** Optional explicit battle-map grid Y coordinate (0-indexed row). */
  y?: number
}

function computeEncounterMenaceStep(encounter: Encounter, partyMembers?: string[]): number {
  const isParty = isPartySide(encounter, partyMembers)
  const isEnemy = encounter.enemyFilter(isParty)
  const totalEnemyCR = encounter.combatants
    .filter(isEnemy)
    .reduce((sum, c) => {
      if (c.monsterName) {
        try {
          const m = findMonsterExact(c.monsterName) as { challenge_rating?: number }
          if (typeof m.challenge_rating === "number" && Number.isFinite(m.challenge_rating)) {
            return sum + m.challenge_rating
          }
        } catch {
          // fall back to XP estimate
        }
      }
      return sum + estimateCRFromXP(c.xp)
    }, 0)
  return computeMenaceStep(totalEnemyCR)
}

/** Builds a new Encounter from raw inputs. Refuses to replace one that's still running -- that would silently drop its XP and campaign log entry. */
export function startEncounter(
  current: Encounter | null,
  inputs: CombatantInput[],
  options?: { partyMembers?: string[] },
): Encounter {
  if (current) {
    throw new Error("An encounter is already active. Call end_encounter (awards XP) or discard_encounter first.")
  }
  const combatants = inputs.map(resolveCombatant)
  // "Grog" and "grog" resolve to one saved file; two combatants on it would fight over one sheet.
  const seen = new Set<string>()
  for (const c of combatants.filter(c => c.isPersistedCharacter)) {
    if (seen.has(slugify(c.name))) throw new Error(`"${c.name}" is listed twice (names that differ only in case or punctuation are the same saved character).`)
    seen.add(slugify(c.name))
  }
  const encounter = new Encounter(combatants)
  encounter.menaceStep = computeEncounterMenaceStep(encounter, options?.partyMembers)
  encounter.menacePoints = 0
  return encounter
}

/**
 * Adds mid-combat reinforcements or late-joining allies to an active encounter without
 * resetting initiative, round count, active conditions, concentration, or battle map state.
 * Auto-places tokens cleanly onto the active Battle Map (or honors explicit x/y coordinates).
 */
export function addCombatantsToEncounter(
  encounter: Encounter,
  inputs: AddCombatantInput[],
  options: { partyMembers?: string[]; autoPlace?: boolean } = {},
) {
  if (inputs.length === 0) {
    throw new Error("Provide at least one combatant to add.")
  }
  for (const input of inputs) {
    if ((input.x === undefined) !== (input.y === undefined)) {
      throw new Error(`Combatant "${input.name}": provide both x and y coordinates (or omit both to auto-place).`)
    }
  }
  const resolved = inputs.map(input => {
    const c = resolveCombatant(input)
    if (input.initiative !== undefined) {
      if (!Number.isFinite(input.initiative)) {
        throw new Error(`Combatant "${input.name}": initiative must be finite, got ${input.initiative}.`)
      }
      c.initiative = Math.round(input.initiative)
    }
    return c
  })
  // Guard against duplicate persisted character slugs across existing + incoming combatants.
  const seenSlugs = new Set(encounter.combatants.filter(c => c.isPersistedCharacter).map(c => slugify(c.name)))
  for (const c of resolved.filter(c => c.isPersistedCharacter)) {
    const slug = slugify(c.name)
    if (seenSlugs.has(slug)) {
      throw new Error(`"${c.name}" is already in this encounter (names that differ only in case or punctuation are the same saved character).`)
    }
    seenSlugs.add(slug)
  }

  encounter.addCombatants(resolved)
  encounter.menaceStep = computeEncounterMenaceStep(encounter, options.partyMembers)

  const placed: Record<string, { x: number; y: number }> = {}
  const map = encounter.battleMap
  if (map) {
    const generated = generateBattleMap(map.config)
    const isStanding = (c: Combatant) => c.hp > 0 && !isCombatantDead(c)
    const occupied = new Set<string>()
    for (const c of encounter.combatants) {
      if (c.position && isStanding(c)) {
        markOccupied(occupied, c.position.x, c.position.y, tokenOccupiedSpan(normalizeTokenSize(c.sizeCategory)))
      }
    }
    const isParty = isPartySide(encounter, options.partyMembers)
    const placedParty = encounter.combatants.filter(c => c.position && isStanding(c) && isParty(c))
    const placedEnemies = encounter.combatants.filter(c => c.position && isStanding(c) && !isParty(c))
    const avgPos = (list: Combatant[], fallback: { x: number; y: number }) =>
      list.length > 0
        ? {
            x: Math.round(list.reduce((s, c) => s + c.position!.x, 0) / list.length),
            y: Math.round(list.reduce((s, c) => s + c.position!.y, 0) / list.length),
          }
        : fallback
    const defaultPartyAnchor = { x: Math.floor(generated.grid.w * 0.25), y: Math.floor(generated.grid.h * 0.5) }
    const defaultEnemyAnchor = { x: Math.floor(generated.grid.w * 0.72), y: Math.floor(generated.grid.h * 0.5) }

    const autoPlace = options.autoPlace ?? true
    let anyPartyPlaced = false
    for (let i = 0; i < resolved.length; i++) {
      const c = resolved[i]
      const raw = inputs[i]
      const span = tokenOccupiedSpan(normalizeTokenSize(c.sizeCategory))
      let pos: { x: number; y: number } | undefined
      if (raw.x !== undefined && raw.y !== undefined) {
        const updated = encounter.setTokenPosition(c.name, raw.x, raw.y)
        pos = updated.position!
      } else if (autoPlace) {
        const partySide = isParty(c)
        const anchor = partySide
          ? avgPos(placedParty, defaultPartyAnchor)
          : avgPos(placedEnemies, defaultEnemyAnchor)
        const best = findNearestPlacement(generated.grid, occupied, anchor.x, anchor.y, span)
        const updated = encounter.setTokenPosition(c.name, best.x, best.y)
        pos = updated.position!
      }
      if (pos) {
        markOccupied(occupied, pos.x, pos.y, span)
        placed[c.name] = pos
        if (isParty(c)) {
          placedParty.push(c)
          anyPartyPlaced = true
        } else {
          placedEnemies.push(c)
        }
      }
    }
    if (Object.keys(placed).length > 0) {
      syncZonesFromBattleMap(encounter)
      if (map.fog.enabled && anyPartyPlaced) {
        revealFogAroundParty(encounter, map.fog.visionRadiusFt ?? 30, options.partyMembers)
      }
    }
  }

  const summaryParts = resolved.map(c => `${c.name} (init ${c.initiative}${placed[c.name] ? ` @ ${placed[c.name].x},${placed[c.name].y}` : ""})`)
  const line = `Joined Round ${encounter.round}: ${summaryParts.join(", ")} · Current turn: ${encounter.getCurrentTurn().name}`

  return {
    line,
    added: resolved,
    placed,
    round: encounter.round,
    combatants: encounter.combatants,
    currentTurn: encounter.getCurrentTurn(),
    upcoming: encounter.upcomingTurns(),
    combatOver: encounter.isCombatOver(),
    version: encounter.version,
  }
}

function savedEncounterSnapshotPaths(root = dataDir): string[] {
  const encountersDir = path.join(root, "encounters")
  return [
    path.join(root, "active-encounter.json"),
    ...(fs.existsSync(encountersDir)
      ? fs.readdirSync(encountersDir).filter(f => f.endsWith(".json") && !f.endsWith(".last.json")).map(f => path.join(encountersDir, f))
      : []),
  ]
}

/** Throws if `name` is a persisted-character combatant in the active encounter -- deleting them would make next_turn/end_encounter fail on every later call. */
export function assertNotInEncounter(encounter: Encounter | null, name: string, root = dataDir): void {
  // Compare slugs, not raw names: deleteCharacter resolves the file by slug, so "bob_smith" deletes "Bob Smith".
  const slug = slugify(name)
  // Every saved fight, not just this process's: another campaign or session sharing data/ may have them in one.
  const files = savedEncounterSnapshotPaths(root)
  for (const fight of [encounter, ...files.map(f => loadEncounterSnapshot(f))]) {
    const combatant = fight?.combatants.find(c => c.isPersistedCharacter && slugify(c.name) === slug)
    if (combatant) {
      throw new Error(`"${combatant.name}" is in the active encounter. Call end_encounter or discard_encounter before deleting them.`)
    }
  }
}

/** Throws if a combatant in the active encounter (or any saved campaign fight) is the monster `name`: attacks and loot re-resolve it by name, so removing or replacing it mid-fight would silently swap its stat block. */
export function assertMonsterNotInEncounter(encounter: Encounter | null, name: string, root = dataDir): void {
  const targetSlug = srdSlugify(name)
  const files = savedEncounterSnapshotPaths(root)
  for (const fight of [encounter, ...files.map(f => loadEncounterSnapshot(f))]) {
    const combatant = fight?.combatants.find(c => c.monsterName && srdSlugify(c.monsterName) === targetSlug)
    if (combatant) {
      throw new Error(`"${combatant.name}" in the active encounter is a ${combatant.monsterName}. Call end_encounter or discard_encounter before changing it.`)
    }
  }
}

/**
 * Which combatants are the party: saved characters on the campaign's partyMembers roster, so a saved
 * villain on the other side neither earns a share nor makes its own team's deaths pay nothing. With
 * no roster (or none of the fight's saved characters on it), every saved character counts.
 */
export function partyCombatantFilter(encounter: Encounter, partyMembers: string[] = []): (c: Combatant) => boolean {
  const roster = new Set(partyMembers.map(slugify))
  const onRoster = (c: Combatant) => c.isPersistedCharacter && roster.has(slugify(c.name))
  return encounter.combatants.some(onRoster) ? onRoster : c => c.isPersistedCharacter
}

/**
 * Broad party-side predicate for Battle Map visibility, Fog LOS, Menace tracking, and player-facing
 * masking. When persisted party members are present, includes them and non-persisted allies on their
 * team while strictly excluding saved-sheet villains. In pure ad-hoc encounters with no persisted
 * characters, treats combatants on team "party" (case-insensitive) as the party side.
 */
export function isPartySide(encounter: Encounter, partyMembers: string[] = []): (c: Combatant) => boolean {
  const baseParty = partyCombatantFilter(encounter, partyMembers)
  if (encounter.combatants.some(baseParty)) {
    const isEnemy = encounter.enemyFilter(baseParty)
    return c => (c.isPersistedCharacter ? baseParty(c) : !isEnemy(c))
  }
  if (encounter.combatants.some(c => c.team?.trim().toLowerCase() === "party")) {
    return c => c.team?.trim().toLowerCase() === "party"
  }
  return () => false
}

/**
 * Splits the encounter's earned XP evenly (rounded down) among surviving (not dead) party members (see
 * partyCombatantFilter) and saves each. Loads every survivor before saving any: a failed load must not
 * leave half the party paid, since a retry would pay them twice. `beforeSave` runs between the loads and
 * the saves -- end_encounter clears the fight there, so a save failing part-way can't be retried into a
 * second payout. `load`/`persist` default to the real character store; tests inject fakes.
 */
export function awardEncounterXP(
  encounter: Encounter,
  load: (name: string) => Character = loadOrThrow,
  persist: (character: Character) => void = save,
  options: { partyMembers?: string[]; beforeSave?: () => void } = {},
): { total: number; xpEach: number; survivors: string[]; down: string[]; readyToLevel: string[] } {
  const isParty = partyCombatantFilter(encounter, options.partyMembers)
  const total = encounter.totalXPEarned(isParty)
  // A hero at 0 hp who isn't dead (dying or stable) is listed as down, not a survivor, but still earns a share.
  const living = encounter.combatants.filter(c => isParty(c) && !isCombatantDead(c))
  const paid = living.map(c => load(c.name))
  const xpEach = paid.length > 0 ? Math.floor(total / paid.length) : 0
  options.beforeSave?.()
  for (const character of paid) {
    character.xp += xpEach
    persist(character)
  }
  return {
    total,
    xpEach,
    survivors: living.filter(c => c.hp > 0).map(c => c.name),
    down: living.filter(c => c.hp <= 0).map(c => c.name),
    readyToLevel: paid.filter(c => c.canLevelUp()).map(c => c.name),
  }
}

/** True when the party (see partyCombatantFilter) fought and every member ended at 0 HP or dead. */
export function isPartyDefeated(encounter: Encounter, isParty: (c: Combatant) => boolean = partyCombatantFilter(encounter)): boolean {
  const party = encounter.combatants.filter(isParty)
  return party.length > 0 && party.every(c => c.hp <= 0 || isCombatantDead(c))
}

/** end_encounter's guidance when the party fell: the foes' choice is the story, not a game over. */
export const PARTY_DEFEATED_GUIDANCE =
  "The whole party is down. Don't end the story: ask the oracle what the foes do with them (capture them, rob them, " +
  "leave them for dead), then play the result, from waking in chains to a stranger's rescue. " +
  "Unless the foes finish them, each downed character is stable: heal 1 when they wake (it's hours later)."

/** end_encounter's spoils: the hoard rolled, or why there's none. */
export interface FightSpoils {
  difficulty?: EncounterDifficulty
  size: HoardSize | null
  hoard?: Hoard
  reason?: string
}

/**
 * The fight's treasure: its difficulty (the party's saved characters' levels against the defeated foes' XP, foes as
 * totalXPEarned counts them) picks a size from lootTables().spoilsByDifficulty, rolled at the party's rounded average level,
 * its magic items leaning toward what those characters can use.
 */
export function rollFightSpoils(encounter: Encounter, partyMembers?: string[], load: (name: string) => Character = loadOrThrow, recentValuables: string[] = []): FightSpoils {
  const isParty = partyCombatantFilter(encounter, partyMembers)
  const isEnemy = encounter.enemyFilter(isParty)
  const fighters = encounter.combatants.filter(isParty).map(c => load(c.name))
  const levels = fighters.map(c => c.level ?? 1)
  const foeXPs = encounter.combatants.filter(c => (c.hp <= 0 || isCombatantDead(c)) && isEnemy(c)).map(c => c.xp)
  if (levels.length === 0) return { size: null, reason: "no saved party character fought" }
  if (foeXPs.length === 0) return { size: null, reason: "no foe was defeated" }
  const { difficulty } = suggestEncounterDifficulty(levels, foeXPs)
  const size = lootTables().spoilsByDifficulty[difficulty]
  if (!size) return { difficulty, size, reason: `a ${difficulty} fight leaves no treasure` }
  const partyLevel = Math.round(levels.reduce((sum, l) => sum + l, 0) / levels.length)
  return { difficulty, size, hoard: generateHoard(partyLevel, { size, party: fighters, recent: recentValuables }) }
}

/**
 * end_encounter's payouts, ordered so no failure pays twice or loses the roll: spoilsTo is checked and the spoils rolled
 * while the fight is whole, then XP is paid (options.beforeSave clears the fight), then the hoard goes onto a fresh load
 * of spoilsTo, so it keeps the XP just saved.
 */
export function endEncounterRewards(
  encounter: Encounter,
  options: { partyMembers?: string[]; beforeSave?: () => void; spoils?: boolean; spoilsTo?: string; recentValuables?: string[] } = {},
): ReturnType<typeof awardEncounterXP> & { partyDefeated: boolean; spoils?: FightSpoils } {
  if (options.spoilsTo && !options.spoils) throw new Error("spoilsTo needs spoils: true.")
  if (options.spoilsTo) loadOrThrow(options.spoilsTo)
  const partyDefeated = isPartyDefeated(encounter, partyCombatantFilter(encounter, options.partyMembers))
  const spoils = options.spoils ? rollFightSpoils(encounter, options.partyMembers, loadOrThrow, options.recentValuables) : undefined
  const xp = awardEncounterXP(encounter, undefined, undefined, options)
  if (spoils?.hoard && options.spoilsTo) depositHoard(spoils.hoard, loadOrThrow(options.spoilsTo), null)
  return { ...xp, partyDefeated, ...(spoils ? { spoils } : {}) }
}

/** The persisted-character combatant matching this character's name in the given encounter, or undefined if there isn't one. */
export function findPersistedCombatant(encounter: Encounter, character: Character): Combatant | undefined {
  const combatant = encounter.combatants.find(c => c.name === character.name)
  return combatant?.isPersistedCharacter ? combatant : undefined
}

/**
 * Copies a persisted character's live state (hp, max hp, effective AC, conditions) onto its
 * combatant in the active encounter, after any character_* tool saved it -- so a mid-fight heal,
 * level-up, or equipped shield shows up in the fight. Silently no-ops with no encounter, or when the
 * character isn't in it -- the common case, since most character_* calls happen outside combat.
 */
export function syncEncounterCombatant(encounter: Encounter | null, character: Character): void {
  const combatant = encounter && findPersistedCombatant(encounter, character)
  if (!encounter || !combatant) return
  combatant.maxHp = character.maxHP
  combatant.ac = character.effectiveAC()
  combatant.speed = character.effectiveSpeed()
  combatant.isDead = character.isDead()
  combatant.tempHp = character.tempHP || undefined
  combatant.tempHpSource = character.tempHP ? character.tempHPSource : undefined
  combatant.concentratingOn = character.concentration || undefined
  encounter.setHp(character.name, character.hp)
  encounter.setConditions(character.name, character.conditions)
}


/**
 * apply_damage. For a persisted character, Character.takeDamage() is the source of truth
 * (it absorbs tempHP first): the character is saved, then the combatant is synced to it. A monster's
 * unconditional stat-block defenses against `damageType` scale the amount (see defenseAgainst).
 */
export function applyEncounterDamage(
  encounter: Encounter,
  name: string,
  amount: number,
  options?: { critical?: boolean; damageType?: string; damageCapPercent?: number; partyMembers?: string[] },
): Combatant & { concentrationCheck?: string; damageCappedFrom?: number; damageCappedTo?: number } {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error(`Damage can't be negative, got ${amount}.`)
  }
  const target = encounter.combatantNamed(name)
  const prevHp = target.hp
  const isParty = isPartySide(encounter, options?.partyMembers)
  const isEnemy = !isParty(target)
  const updateMenaceForHpLoss = (afterHp: number) => {
    if (prevHp <= 0 || afterHp >= prevHp) return
    const swing = afterHp <= 0 ? encounter.menaceStep * 2 : encounter.menaceStep
    encounter.adjustMenace(isEnemy ? swing : -swing)
  }
  if (!target.isPersistedCharacter) {
    const own = options?.damageType ? defenseAgainst(target, options.damageType) : NO_DEFENSE
    if (options?.damageType && amount > 0 && isEnemy) recordObservedDefense(target, options.damageType, own)
    const scaled = own.immune ? 0 : rollDamage(String(Math.round(amount)), false, own.vulnerable, own.resistant).total
    const updated = encounter.applyDamage(name, scaled)
    updateMenaceForHpLoss(updated.hp)
    return updated
  }
  const character = loadOrThrow(name)
  const prevConc = character.concentration
  if (options?.damageType && amount > 0 && isEnemy) {
    const own = defenseAgainst(target, options.damageType, character.resistances())
    recordObservedDefense(target, options.damageType, own)
  }
  character.takeDamage(amount, {
    critical: options?.critical,
    damageType: options?.damageType,
    ...(!isEnemy && options?.damageCapPercent !== undefined ? { damageCapPercent: options.damageCapPercent } : {}),
  })
  const damageCappedFrom = character.lastDamageCappedFrom
  const damageCappedTo = character.lastDamageCappedTo
  save(character)
  syncEncounterCombatant(encounter, character)
  if (prevConc && !character.concentration) {
    clearSustainedSpellEffect(character.name, prevConc, {
      encounter,
      ...(options?.partyMembers ? { partyMembers: options.partyMembers } : {}),
    })
  }
  const combatant = encounter.combatantNamed(name)
  updateMenaceForHpLoss(combatant.hp)
  return {
    ...combatant,
    ...(character.concentrationCheck ? { concentrationCheck: character.concentrationCheck } : {}),
    ...(damageCappedFrom !== undefined ? { damageCappedFrom } : {}),
    ...(damageCappedTo !== undefined ? { damageCappedTo } : {}),
  }
}

/** The concentration save a hit forced, as a suffix for a reply line. */
export function concentrationText(target: { concentrationCheck?: string }): string {
  return target.concentrationCheck ? ` (${target.concentrationCheck})` : ""
}

/**
 * heal. Same order as applyEncounterDamage: heal and save the character first (which
 * throws for a dead one), then sync the combatant -- so a refused heal changes nothing.
 */
export function healInEncounter(encounter: Encounter, name: string, amount: number): Combatant {
  if (!encounter.combatantNamed(name).isPersistedCharacter) {
    return encounter.heal(name, amount)
  }
  const character = loadOrThrow(name)
  character.heal(amount)
  save(character)
  syncEncounterCombatant(encounter, character)
  return encounter.combatantNamed(name)
}

/** next_turn: ticks the timed conditions of the combatant whose turn is ending (saving a persisted character), then advances. */
export function endTurn(encounter: Encounter): string[] {
  const ending = encounter.getCurrentTurn()
  if (ending.isPersistedCharacter) {
    const character = loadOrThrow(ending.name)
    character.tickConditions()
    save(character)
    // tickConditions also expires rounds-based temp HP, so sync it all, not just the conditions.
    syncEncounterCombatant(encounter, character)
  } else if (ending.conditions) {
    encounter.setConditions(ending.name, tickConditionsList(ending.conditions))
  }
  const next = encounter.nextTurn()
  if (encounter.battleMap) syncZonesFromBattleMap(encounter)
  return rollRecharges(encounter, next)
}

/** end_encounter: sets a baseline lastSeen on every campaign NPC that fell in the fight (matched by combatant name). Returns their names. */
export function markDefeatedNPCs(
  encounter: Encounter,
  campaign: Campaign,
  isParty: (c: Combatant) => boolean = partyCombatantFilter(encounter, campaign.partyMembers),
): string[] {
  const isEnemy = encounter.enemyFilter(isParty)
  const defeated = encounter.combatants
    .filter(c => isEnemy(c) && (c.hp <= 0 || isCombatantDead(c)) && campaign.npcs.some(npc => npc.name === c.name))
    .map(c => c.name)
  for (const name of defeated) {
    campaign.updateNPC(name, { lastSeen: "Defeated in the party's last encounter." })
  }
  return defeated
}

/**
 * end_encounter's baseline campaign log line. A tracked NPC is named by its own name rather than
 * its monsterName (e.g. "Grung the Butcher", not "Bandit Captain").
 */
export function endEncounterLogText(
  encounter: Encounter,
  total: number,
  defeatedNPCs: string[] = [],
  isParty: (c: Combatant) => boolean = partyCombatantFilter(encounter),
): string {
  const names = (list: Combatant[]) => (list.length > 0 ? list.map(c => c.name).join(", ") : "none")
  const party = encounter.combatants.filter(isParty)
  const isEnemy = encounter.enemyFilter(isParty)
  const enemyName = (c: Combatant) => (defeatedNPCs.includes(c.name) ? c.name : c.monsterName ?? c.name)
  const defeatedEnemies = encounter.combatants.filter(c => isEnemy(c) && (c.hp <= 0 || isCombatantDead(c))).map(enemyName)
  const counts = new Map<string, number>()
  for (const c of encounter.combatants) if (isEnemy(c) && c.hp > 0 && !isCombatantDead(c)) counts.set(enemyName(c), (counts.get(enemyName(c)) ?? 0) + 1)
  const standing = [...counts].map(([name, n]) => (n > 1 ? `${n} ${name}${/(s|x|z|ch|sh)$/i.test(name) ? "es" : "s"}` : name))
  const down = party.filter(c => !isCombatantDead(c) && c.hp <= 0)
  const fallen = party.filter(c => isCombatantDead(c))
  const outcome = isPartyDefeated(encounter, isParty)
    ? `The party fell to ${standing.length > 0 ? standing.join(", ") : "their foes"}. ` +
      (down.length > 0 ? `Down: ${names(down)}. ` : "") +
      (fallen.length > 0 ? `Fallen: ${names(fallen)}. ` : "")
    : `Survivors: ${names(party.filter(c => !isCombatantDead(c) && c.hp > 0))}. ` +
      (down.length > 0 ? `Down: ${names(down)}. ` : "") +
      `Fallen: ${names(fallen)}. `
  return (
    `Encounter ended: ${total} XP earned. ` +
    outcome +
    `Defeated: ${defeatedEnemies.length > 0 ? defeatedEnemies.join(", ") : "none"}.`
  )
}

export interface EncounterAttackInput {
  attacker: string
  target: string
  /** Persisted-character attacker: the attack's ability and damage dice, as character_attack takes them. */
  ability?: Ability
  damageNotation?: string
  proficient?: boolean
  /** Persisted-character attacker: a weapon by exact name (SRD or homebrew) instead of ability + damageNotation; see weaponAttack. */
  weapon?: string
  /** Monster attacker: the SRD action to use (fuzzy-matched against its stat block). */
  action?: string
  /** A spell already read for its caster (spellcasting.ts's prepareSpell): resolved like a monster action. */
  spellAction?: MonsterAction
  /** Optional spell range in feet (for Battle Map range warnings on spell attacks). */
  spellRangeFt?: number
  advantage?: boolean
  disadvantage?: boolean
  vulnerable?: boolean
  resistant?: boolean
  immune?: boolean
  /** Given, it wins; omitted, a target in the "melee" zone is within 5 ft and any other target isn't. */
  withinFiveFeet?: boolean
  /** The target's cover: +2 (half) or +5 (three-quarters) to its AC and Dex saves. Total cover can't be targeted at all. */
  cover?: "half" | "three-quarters"
  /** Optional opt-in soloRules single-hit damage cap (% of maxHP) applied to party members. */
  damageCapPercent?: number
  /** Optional campaign partyMembers roster so saved-sheet villains aren't misclassified as party. */
  partyMembers?: string[]
}

const COVER_BONUS = { half: 2, "three-quarters": 5 } as const

export interface TacticalAttackContext {
  distanceFt: number
  cover: CoverGrade
  coverReasons?: string[]
  blockedByWall?: boolean
  autoDisadvantageReasons?: string[]
  warnings?: string[]
}

export interface EncounterAttackOutcome {
  line: string
  /** Tabletop-faithful player-facing summary: keeps party rolls & HP exact, hides unlearned enemy AC/HP/modifiers/dice. */
  playerLine: string
  attack?: AttackResult
  save?: CheckResult & { ability: string; onSave: string }
  /** A monster action's full text: effects beyond its damage dice (a poison save, knocking prone, a grapple) are in here for the DM to resolve. */
  actionText?: string
  /** A weapon's creature-type extras left unrolled because the target's type is unknown; see WeaponAttackResult. */
  skippedExtras?: string[]
  /** Stat-block defenses that mention the damage type but hinge on something untracked (e.g. "from nonmagical weapons"): not applied. */
  conditionalDefenses?: string[]
  /** The attacker's mastered weapon property and what to apply; see WeaponAttackResult. */
  mastery?: string
  /** Grid-derived spatial context (distance, auto-cover, line of sight, range/melee-crowding penalties) when a Battle Map is active. */
  tactical?: TacticalAttackContext
  damageTotal: number
  target: Combatant
  combatOver: boolean
  version: number
}

/** A target combatant's creature type ("dragon", "humanoid (any race)") from its stat block; undefined for saved characters and ad-hoc combatants. */
export function targetCreatureType(encounter: Encounter, targetName: string): string | undefined {
  return statBlockFor(encounter.combatantNamed(targetName))?.type
}

export interface Defense {
  resistant: boolean
  vulnerable: boolean
  immune: boolean
  /** A stat-block entry naming the type that hinges on something untracked, e.g. "... from nonmagical weapons". */
  conditional?: string
}

const NO_DEFENSE: Defense = { resistant: false, vulnerable: false, immune: false }

/**
 * How a combatant's own defenses meet one damage type. A saved character resists through its items
 * and traits (`savedResistances`); a monster through its stat block, but only an entry that is
 * exactly that type -- a conditional one ("bludgeoning, piercing, and slashing from nonmagical
 * weapons") is reported, not applied, since nothing here tracks a weapon's magic or silvering.
 */
export function defenseAgainst(target: Combatant, damageType: string, savedResistances: string[] = []): Defense {
  const type = damageType.trim().toLowerCase()
  if (!type) return NO_DEFENSE
  if (target.isPersistedCharacter) return { ...NO_DEFENSE, resistant: savedResistances.includes(type) }
  const block = statBlockFor(target)
  if (!block) return NO_DEFENSE
  const exact = (entries: string[]) => entries.some(e => e.trim().toLowerCase() === type)
  const conditional = [...block.immunities, ...block.resistances, ...block.vulnerabilities].find(
    e => e.trim().toLowerCase() !== type && e.toLowerCase().includes(type),
  )
  return {
    resistant: exact(block.resistances),
    vulnerable: exact(block.vulnerabilities),
    immune: exact(block.immunities),
    ...(conditional ? { conditional } : {}),
  }
}

/** An explicit flag (the DM's override) wins over the derived defense; an omitted one leaves it. */
function withOverrides(own: Defense, flags: { resistant?: boolean; vulnerable?: boolean; immune?: boolean }) {
  return {
    resistant: flags.resistant ?? own.resistant,
    vulnerable: flags.vulnerable ?? own.vulnerable,
    immune: flags.immune ?? own.immune,
  }
}

function statBlockFor(combatant: Combatant): MonsterStatBlock | undefined {
  // Exact: a combatant's monsterName is the resolved name, so a homebrew monster removed since then fails loudly instead of fuzzy-matching a different creature.
  return combatant.monsterName ? monsterStatBlock(findMonsterExact(combatant.monsterName)) : undefined
}

function monsterAction(block: MonsterStatBlock, name: string): MonsterAction {
  const names = block.actions.map(a => a.name)
  const match = names.find(n => n.toLowerCase() === name.trim().toLowerCase()) ?? fuzzyMatch(name, names)
  if (!match) throw new Error(`${block.name} has no action "${name}". Actions: ${names.join(", ")}.`)
  return block.actions.find(a => a.name === match)!
}

const ABILITY_KEYS: Record<string, Ability> = { str: "str", dex: "dex", con: "con", int: "int", wis: "wis", cha: "cha" }

/**
 * Resolves one attack (or one target's save against a monster action) entirely inside the
 * encounter: the target's AC and conditions come from its combatant, a monster's to-hit, damage
 * and save DC come from its SRD stat block, "within 5 ft" comes from the target's zone, and any
 * damage goes through applyEncounterDamage -- so a persisted target's sheet is updated too. An
 * effect that hits several creatures is resolved once per target.
 */
export interface WeaponAttackResult {
  attack: AttackResult
  ability: Ability
  weapon: string
  /** The weapon's extra parts rolled on a hit, each with its damage type (none on a miss). */
  extras: Array<DamageRollResult & { type: string }>
  /** Extras limited to a creature type ("3d6 vs dragon") left unrolled because the target's type is unknown: the DM applies them by hand. */
  skippedExtras?: string[]
  damageTotal: number
  line: string
  /** The weapon's mastery, when the character has mastered it: what to apply (Graze is already in damageTotal). */
  mastery?: string
}

/** A weapon's extra parts that roll against a target of `targetType`; a `vs` part needs that type, and is skipped (listed) when the type is unknown. */
export function extrasFor(parts: WeaponProfile["damage"], targetType: string | undefined) {
  const type = targetType?.toLowerCase()
  return {
    rolled: parts.filter(d => !d.vs || (type?.includes(d.vs) ?? false)),
    skipped: type === undefined ? parts.filter(d => d.vs).map(d => `${d.dice} vs ${d.vs}`) : [],
  }
}

/** Folds a modifier into damage notation's own ("1d8+1" + 3 -> "1d8+4"); a fixed amount ("1", a Blowgun) stays a number, floored at 0. */
export function addDamageModifier(dice: string, m: number): string {
  const { count, sides, modifier } = parseDamageNotation(dice)
  const total = modifier + m
  return count === 0 ? String(Math.max(0, total)) : `${count}d${sides}${total > 0 ? `+${total}` : total < 0 ? total : ""}`
}

/**
 * A saved character's attack with a named weapon. The ability is STR, DEX for ammunition weapons,
 * and the better of the two for finesse, unless `ability` is given. The first damage part takes that
 * modifier and the bonuses; extra parts ("+ 5d10 thunder") share the crit and the resistance flags,
 * like a monster action's extra components. The weapon's own +N is its inventory copy's
 * attackBonus/damageBonus when set, else the catalog's, so a +1 weapon never counts twice; the copy's
 * baseWeapon picks the dice for an "any sword" item. Extras limited to a creature type roll only
 * when `targetType` includes it.
 */
/** Effective AC of a combatant, applying active condition/buff acBonus (Shield, Shield of Faith, Slowed) to ad-hoc/monster combatants as well as persisted characters. */
export function effectiveCombatantAC(combatant: Combatant): number {
  if (combatant.isPersistedCharacter) return combatant.ac
  const condBonus = (combatant.conditions ?? []).reduce((sum, c) => sum + (c.acBonus ?? 0), 0)
  return Math.max(1, combatant.ac + condBonus)
}

function conditionAcBonusForAdHoc(combatant: Combatant): number {
  if (combatant.isPersistedCharacter) return 0
  return (combatant.conditions ?? []).reduce((sum, c) => sum + (c.acBonus ?? 0), 0)
}

const INCAP_NAMES = new Set(["incapacitated", "paralyzed", "stunned", "unconscious", "petrified"])

/** Mechanical attack/DEX-save modifiers from tracked non-SRD combat effects (Dodging, Blur, Faerie Fire, Haste, Slowed). */
function combatEffectModifiers(target: Combatant, attacker: Combatant) {
  const tConds = new Set((target.conditions ?? []).map(c => c.name.trim().toLowerCase()))
  const aConds = new Set((attacker.conditions ?? []).map(c => c.name.trim().toLowerCase()))
  const targetIncap = [...tConds].some(n => INCAP_NAMES.has(n))
  const targetSpeedZero = tConds.has("grappled") || tConds.has("restrained")
  const targetCanDodge = tConds.has("dodging") && !targetIncap && !targetSpeedZero
  const attackerAdvantage = tConds.has("faerie fire")
  const attackerDisadvantage =
    (targetCanDodge && !tConds.has("blinded") && !aConds.has("invisible")) ||
    (tConds.has("blur") && !aConds.has("blinded"))
  const dexSaveAdvantage = targetCanDodge || tConds.has("haste")
  const dexSaveBonus = tConds.has("slowed") ? -2 : 0
  const effectiveTargetConditions = tConds.has("faerie fire")
    ? (target.conditions ?? []).filter(c => c.name.trim().toLowerCase() !== "invisible")
    : target.conditions
  return { attackerAdvantage, attackerDisadvantage, dexSaveAdvantage, dexSaveBonus, effectiveTargetConditions }
}

/** Shared inventory weapon lookup (equipped preferred, supports baseWeapon and "+1 Longsword" naming). */
function findInventoryWeapon(character: Character, weaponName: string): InventoryItem | undefined {
  const key = srdSlugify(weaponName)
  const pick = (match: (i: InventoryItem) => boolean) => {
    const copies = character.inventory.filter(match)
    return copies.find(i => i.equipped) ?? copies[0]
  }
  return (
    pick(i => srdSlugify(i.name) === key) ??
    pick(i => i.baseWeapon !== undefined && srdSlugify(i.baseWeapon) === key) ??
    pick(i => i.slot === "weapon" && srdSlugify(i.name.replace(/^\s*\+\d+\s*|\s*\(?\+\d+\)?\s*$/g, "")) === key)
  )
}

export function weaponAttack(
  character: Character,
  weaponName: string,
  targetAC: number,
  options: NonNullable<Parameters<Character["attack"]>[3]> & {
    ability?: Ability
    targetName?: string
    targetType?: string
    /** The target's own defenses against one damage type (see defenseAgainst); the resistant/vulnerable/immune options override them. */
    defense?: (damageType: string) => Defense
  },
): WeaponAttackResult {
  const item = findInventoryWeapon(character, weaponName)
  const weapon = weaponProfile(weaponName, { baseWeapon: item?.baseWeapon })
  const mod = (a: Ability) => character.abilityModifier(a)
  const ability = options.ability ?? (weapon.finesse ? (mod("dex") > mod("str") ? "dex" : "str") : weapon.ranged ? "dex" : "str")
  const [base, ...extraParts] = weapon.damage
  const { rolled, skipped } = extrasFor(extraParts, options.targetType)
  // An equipped copy outside the weapon slot is already in the every-attack sum, so its own fields aren't added again.
  const ownBonus = (b: number | undefined) => (b === undefined ? weapon.bonus : item!.equipped && item!.slot !== "weapon" ? 0 : b)
  const defended = (type: string) => withOverrides(options.defense?.(type) ?? NO_DEFENSE, options)
  const attack = character.attack(ability, addDamageModifier(base.dice, mod(ability)), targetAC, {
    ...options,
    ...defended(base.type),
    weaponAttackBonus: ownBonus(item?.attackBonus),
    weaponDamageBonus: ownBonus(item?.damageBonus),
    // shortcut: a thrown melee weapon (a javelin) counts as melee here; pass the ranged bonus by hand if it matters.
    weaponKind: weapon.ranged ? "ranged weapon" : "melee weapon",
  })
  const extras = attack.damage
    ? rolled.map(d => {
        const { vulnerable, resistant, immune } = defended(d.type)
        const rolled = rollDamage(d.dice, attack.damage!.critical, vulnerable, resistant)
        return { ...(immune ? makeImmune(rolled) : rolled), type: d.type }
      })
    : []
  let damageTotal = (attack.damage?.total ?? 0) + extras.reduce((sum, d) => sum + d.total, 0)
  let line = attackLine(`${character.name} (${weapon.name})`, attack, options.targetName) + extras.map(d => ` + ${damageText(d)} ${d.type}`).join("")
  const mastered = weapon.mastery && character.weaponMasteries.some(w => srdSlugify(w) === srdSlugify(weapon.mastery!.weapon)) ? weapon.mastery.name : undefined
  let mastery: string | undefined
  if (mastered === "Graze" && !attack.hit && mod(ability) > 0) {
    const { vulnerable, resistant, immune } = defended(base.type)
    damageTotal = immune ? 0 : rollDamage(String(mod(ability)), false, vulnerable, resistant).total
    mastery = `Graze: ${damageTotal} ${base.type} on the miss`
    line += `; ${mastery}`
  } else if (mastered && mastered !== "Graze" && (attack.hit || mastered === "Nick")) {
    const dc = 8 + mod(ability) + character.proficiencyBonus
    mastery = `${mastered}: ${(MASTERY_EFFECTS[mastered] ?? "apply its effect").replace("{dc}", String(dc))}`
    line += `; mastery ${mastered}`
  }
  return { attack, ability, weapon: weapon.name, extras, ...(skipped.length ? { skippedExtras: skipped } : {}), damageTotal, line, ...(mastery ? { mastery } : {}) }
}

export function encounterAttack(encounter: Encounter, input: EncounterAttackInput): EncounterAttackOutcome {
  const startVersion = encounter.version
  const attacker = encounter.combatantNamed(input.attacker)
  const target = encounter.combatantNamed(input.target)
  // Saved characters at 0 hp are already blocked by Unconscious; monsters/ad-hoc combatants have no such condition.
  if (isCombatantDead(attacker)) throw new Error(`${attacker.name} is dead and can't attack.`) // e.g. Exhaustion 6: dead with hp > 0, no Unconscious
  if (!attacker.isPersistedCharacter && attacker.hp <= 0) throw new Error(`${attacker.name} is at 0 HP and can't attack.`)
  const isParty = isPartySide(encounter, input.partyMembers)
  const attackerIsParty = isParty(attacker)
  const targetIsParty = isParty(target)
  const gridScale = encounter.battleMap?.config.gridScale ?? 5
  const mappedDistanceFt =
    attacker.position && target.position
      ? tokenDistanceFeet(attacker.position, attacker.sizeCategory, target.position, target.sizeCategory, gridScale)
      : undefined
  const mappedWithinFiveFeet = mappedDistanceFt !== undefined ? mappedDistanceFt <= 5 : undefined
  const withinFiveFeet = input.withinFiveFeet ?? mappedWithinFiveFeet ?? target.zone === "melee"

  // Grid-connected tactical physics (auto-cover, line of sight, range, ranged-in-melee disadvantage)
  let effectiveCoverGrade: "half" | "three-quarters" | undefined = input.cover
  let tactical: TacticalAttackContext | undefined
  let autoDisadvantage = false
  const tacticalTags: string[] = []
  const attackerChar = attacker.isPersistedCharacter ? loadOrThrow(attacker.name) : undefined

  if (encounter.battleMap && attacker.position && target.position && mappedDistanceFt !== undefined) {
    const grid = generateBattleMap(encounter.battleMap.config).grid
    const interveningTokens =
      mappedDistanceFt > 5
        ? encounter.combatants
            .filter(c => c.name !== attacker.name && c.name !== target.name && c.position && !isCombatantDead(c) && c.hp > 0)
            .map(c => ({ name: c.name, position: c.position!, sizeCategory: c.sizeCategory }))
        : []
    const los = lineOfSightAndCover(
      grid,
      encounter.battleMap.objects,
      tokenCenter(attacker.position, attacker.sizeCategory),
      tokenCenter(target.position, target.sizeCategory),
      {
        fromPos: attacker.position,
        fromSize: attacker.sizeCategory,
        toPos: target.position,
        toSize: target.sizeCategory,
        interveningTokens,
      },
    )

    const autoDisadvReasons: string[] = []
    const tacWarnings: string[] = []

    if (!effectiveCoverGrade && !los.blocked && (los.cover === "half" || los.cover === "three-quarters")) {
      effectiveCoverGrade = los.cover
      const coverLabel = los.cover === "half" ? "Half Cover (+2)" : "Three-Quarters Cover (+5)"
      tacticalTags.push(los.reasons.length ? `${coverLabel}: ${los.reasons[0]}` : coverLabel)
    }
    if (los.blocked) {
      const reason = los.reasons[0] ?? "wall"
      tacWarnings.push(`blocked line of sight (total cover: ${reason})`)
      tacticalTags.push(`Blocked LOS (${reason})`)
    }

    // Resolve attack range/reach profile for weapon, spell, or monster action
    let isRangedAttack = false
    let normalRange: number | undefined
    let longRange: number | undefined
    let reachFt: number | undefined
    let isPureMelee = false

    if (attackerChar && input.weapon) {
      const invCopy = findInventoryWeapon(attackerChar, input.weapon)
      try {
        const wp = weaponProfile(input.weapon, { baseWeapon: invCopy?.baseWeapon })
        if (wp.ranged) {
          isRangedAttack = true
          normalRange = wp.range
          longRange = wp.longRange
        } else if (wp.thrown && mappedDistanceFt > (wp.reachFt ?? 5)) {
          isRangedAttack = true
          normalRange = wp.range
          longRange = wp.longRange
        } else {
          isPureMelee = true
          reachFt = wp.reachFt ?? 5
        }
      } catch {
        // non-SRD/custom weapon name: let weaponAttack report its own error
      }
    } else if (input.spellAction && input.spellAction.toHit !== undefined) {
      isRangedAttack = /ranged\s+spell attack/i.test(input.spellAction.desc)
      if (isRangedAttack && input.spellRangeFt && input.spellRangeFt > 0) {
        longRange = input.spellRangeFt
      } else if (/melee\s+spell attack/i.test(input.spellAction.desc)) {
        isPureMelee = true
        reachFt = 5
      }
    } else if (!attacker.isPersistedCharacter && !input.spellAction && input.action) {
      const blk = statBlockFor(attacker)
      if (blk) {
        try {
          const ma = monsterAction(blk, input.action)
          if (ma.toHit !== undefined) {
            const hasMelee = /\bmelee\b/i.test(ma.desc)
            const hasRanged = /\branged\b/i.test(ma.desc)
            const rangeM = /range\s+(\d+)(?:\/(\d+))?\s*ft/i.exec(ma.desc)
            const reachM = /reach\s+(\d+)\s*ft/i.exec(ma.desc)
            const mReach = reachM ? Number(reachM[1]) : 5
            if (hasRanged && (!hasMelee || mappedDistanceFt > mReach)) {
              isRangedAttack = true
              if (rangeM) {
                normalRange = Number(rangeM[1])
                if (rangeM[2]) longRange = Number(rangeM[2])
              }
            } else if (hasMelee) {
              isPureMelee = true
              reachFt = mReach
            }
          }
        } catch {
          // unknown action: monsterAction will throw below
        }
      }
    }

    if (isRangedAttack) {
      if (longRange !== undefined && mappedDistanceFt > longRange) {
        autoDisadvantage = true
        autoDisadvReasons.push(`out of max range (${mappedDistanceFt}/${longRange} ft)`)
        tacWarnings.push(`out of range (${mappedDistanceFt} ft > max ${longRange} ft)`)
        tacticalTags.push(`Out of Range (${mappedDistanceFt} ft)`)
      } else if (normalRange !== undefined && mappedDistanceFt > normalRange) {
        autoDisadvantage = true
        autoDisadvReasons.push(`long range (${mappedDistanceFt}/${normalRange} ft)`)
        tacticalTags.push(`Long Range disadv. (${mappedDistanceFt} ft)`)
      }
      // 5e rule: making a ranged attack while a seeing, non-incapacitated enemy is within 5 ft imposes Disadvantage
      const attackerTeam = attacker.team?.trim().toLowerCase()
      const attackerInvisible = (attacker.conditions ?? []).some(x => x.name.trim().toLowerCase() === "invisible")
      const crowdingFoe = !attackerInvisible
        ? encounter.combatants.find(c => {
            if (c.name === attacker.name || !c.position || isCombatantDead(c) || c.hp <= 0) return false
            const cTeam = c.team?.trim().toLowerCase()
            const isHostile = attackerTeam && cTeam ? cTeam !== attackerTeam : isParty(c) !== attackerIsParty
            if (!isHostile) return false
            const conds = (c.conditions ?? []).map(x => x.name.trim().toLowerCase())
            if (conds.some(x => INCAP_NAMES.has(x) || x === "blinded")) return false
            return tokenDistanceFeet(attacker.position!, attacker.sizeCategory, c.position, c.sizeCategory, gridScale) <= 5
          })
        : undefined
      if (crowdingFoe) {
        autoDisadvantage = true
        autoDisadvReasons.push(`hostile within 5 ft (${crowdingFoe.name})`)
        tacticalTags.push("Ranged in Melee disadv.")
      }
    } else if (isPureMelee && reachFt !== undefined && mappedDistanceFt > reachFt) {
      tacWarnings.push(`out of melee reach (${mappedDistanceFt} ft > ${reachFt} ft)`)
      tacticalTags.push(`Out of Reach (${mappedDistanceFt} ft)`)
    }

    tactical = {
      distanceFt: mappedDistanceFt,
      cover: los.blocked ? "total" : (effectiveCoverGrade ?? "none"),
      ...(los.reasons.length ? { coverReasons: los.reasons } : {}),
      ...(los.blocked ? { blockedByWall: true } : {}),
      ...(autoDisadvReasons.length ? { autoDisadvantageReasons: autoDisadvReasons } : {}),
      ...(tacWarnings.length ? { warnings: tacWarnings } : {}),
    }
  }

  const cover = effectiveCoverGrade ? COVER_BONUS[effectiveCoverGrade] : 0
  const condAcBonus = conditionAcBonusForAdHoc(target)
  const targetAC = effectiveCombatantAC(target) + cover
  const effectMods = combatEffectModifiers(target, attacker)
  const flags = {
    advantage: input.advantage || effectMods.attackerAdvantage,
    disadvantage: input.disadvantage || autoDisadvantage || effectMods.attackerDisadvantage,
    vulnerable: input.vulnerable,
    resistant: input.resistant,
    immune: input.immune,
  }
  // The target's own defenses apply per damage component, here and never again in takeDamage;
  // an explicit resistant/vulnerable/immune flag overrides them for every component.
  const targetCharacter = target.isPersistedCharacter ? loadOrThrow(target.name) : undefined
  const targetResistances = targetCharacter?.resistances() ?? []
  const conditionalDefenses = new Set<string>()
  const observedDefenseChecks: Array<{ type: string; def: Defense }> = []
  const defense = (type: string): Defense => {
    const own = defenseAgainst(target, type, targetResistances)
    if (own.conditional) conditionalDefenses.add(own.conditional)
    if (!targetIsParty && type.trim()) observedDefenseChecks.push({ type, def: own })
    return own
  }
  const defended = (type: string) => withOverrides(defense(type), input)
  const damageType = (part: string) => part.split(" ").slice(1).join(" ")

  let attack: AttackResult | undefined
  let save: EncounterAttackOutcome["save"]
  let mastery: string | undefined
  let damageTotal = 0
  let line: string
  let monsterActionText: string | undefined
  let skippedExtras: string[] | undefined

  if (attacker.isPersistedCharacter && input.weapon) {
    const result = weaponAttack(loadOrThrow(attacker.name), input.weapon, targetAC, {
      ...flags,
      ability: input.ability,
      proficient: input.proficient,
      targetConditions: effectMods.effectiveTargetConditions,
      withinFiveFeet,
      targetName: target.name,
      targetType: statBlockFor(target)?.type,
      defense,
    })
    skippedExtras = result.skippedExtras
    mastery = result.mastery
    attack = result.attack
    damageTotal = result.damageTotal
    line = result.line
  } else if (attacker.isPersistedCharacter && !input.spellAction) {
    if (!input.ability || !input.damageNotation) {
      throw new Error(`${attacker.name} is a saved character: pass weapon, or ability and damageNotation (e.g. "str", "1d8+3").`)
    }
    attack = loadOrThrow(attacker.name).attack(input.ability, input.damageNotation, targetAC, {
      ...flags,
      proficient: input.proficient,
      targetConditions: effectMods.effectiveTargetConditions,
      withinFiveFeet,
    })
    damageTotal = attack.damage?.total ?? 0
    line = attackLine(attacker.name, attack, target.name)
  } else {
    const block = input.spellAction ? undefined : statBlockFor(attacker)
    if (!input.spellAction && !block) throw new Error(`${attacker.name} has no SRD stat block to act from -- roll with roll_check/roll and apply with apply_damage.`)
    if (!input.spellAction && !input.action) throw new Error(`Pass action, one of: ${block!.actions.map(a => a.name).join(", ")}.`)
    const action = input.spellAction ?? monsterAction(block!, input.action!)
    monsterActionText = action.desc
    if (action.toHit !== undefined) {
      const [first, ...extra] = action.damage
      if (!first) throw new Error(`${action.name} has no damage dice: ${action.desc}`)
      // Blood Frenzy (a Quipper's, a Shark's): advantage on attacks against a creature missing any hit points.
      const frenzy = block?.specialAbilities.includes("Blood Frenzy") && target.hp < target.maxHp
      attack = resolveAttack({
        ...flags,
        advantage: flags.advantage || frenzy,
        ...defended(damageType(first)),
        attackerName: attacker.name,
        attackerConditions: attacker.conditions ?? [],
        modifier: action.toHit,
        targetAC,
        damageNotation: first.split(" ")[0],
        targetConditions: effectMods.effectiveTargetConditions,
        withinFiveFeet,
      })
      if (attack.damage) {
        // Extra components ("+ 2d6 fire") share the hit's crit; the flags apply to every component. An
        // action with its own save (a rider) leaves those components to that save, which actionText describes.
        const extras = (action.dc ? [] : extra).map(d => {
          const { vulnerable, resistant, immune } = defended(damageType(d))
          const rolled = rollDamage(d.split(" ")[0], attack!.damage!.critical, vulnerable, resistant)
          return immune ? makeImmune(rolled) : rolled
        })
        damageTotal = attack.damage.total + extras.reduce((sum, d) => sum + d.total, 0)
        line = attackLine(attacker.name, attack, target.name) + extras.map(d => ` + ${damageText(d)}`).join("")
        if (action.dc || /saving throw|prone|grappled|restrained/i.test(action.desc)) line += " (the hit has an extra effect: see actionText)"
      } else {
        line = attackLine(attacker.name, attack, target.name)
      }
      if (frenzy) line += " (Blood Frenzy: advantage)"
    } else if (action.dc) {
      const ability = ABILITY_KEYS[action.dc.ability.slice(0, 3).toLowerCase()]
      if (!ability) throw new Error(`Unrecognized saving throw ability "${action.dc.ability}" on ${action.name}.`)
      const dexExtraBonus = ability === "dex" ? cover + effectMods.dexSaveBonus : 0
      const saveAdv = Boolean(input.advantage) || (ability === "dex" && effectMods.dexSaveAdvantage)
      let result: CheckResult
      if (targetCharacter) {
        const character = targetCharacter
        result = character.rollAbilityCheck(ability, action.dc.value, {
          isSavingThrow: true,
          bonus: dexExtraBonus,
          proficient: character.savingThrowProficiencies?.includes(ability) ?? false,
          advantage: saveAdv,
          disadvantage: input.disadvantage,
        })
      } else {
        const targetBlock = statBlockFor(target)
        const conditions = saveConditionEffects(target.conditions ?? [], ability)
        result = rollCheck(action.dc.value, {
          modifier: (targetBlock ? (targetBlock.saves[ability] ?? abilityModifier(targetBlock.abilities[ability])) : 0) + dexExtraBonus - exhaustionPenalty(target.conditions ?? []),
          advantage: saveAdv,
          disadvantage: input.disadvantage || conditions.disadvantage,
        })
        if (conditions.autoFail) result.success = false
      }
      save = { ...result, ability, onSave: action.dc.onSave }
      // Halve for the save first, then resistance/vulnerability/immunity (applied through rollDamage's
      // own scaling), per group of components that share the same defenses.
      const parts = action.damage.map(d => ({ rolled: rollDamage(d.split(" ")[0]), defended: defended(damageType(d)) }))
      const rolled = parts.map(p => p.rolled)
      const afterSave = (full: number) => (!result.success ? full : action.dc!.onSave === "half" ? Math.floor(full / 2) : 0)
      const groups = new Map<string, { defended: Defense; total: number }>()
      for (const p of parts) {
        const key = `${p.defended.resistant}${p.defended.vulnerable}${p.defended.immune}`
        const group = groups.get(key) ?? { defended: p.defended, total: 0 }
        group.total += p.rolled.total
        groups.set(key, group)
      }
      damageTotal = [...groups.values()].reduce((sum, g) => {
        const scaled = rollDamage(String(afterSave(g.total)), false, g.defended.vulnerable, g.defended.resistant)
        return sum + (g.defended.immune ? 0 : scaled.total)
      }, 0)
      const defNotes: string[] = []
      if (parts.some(p => p.defended.immune)) defNotes.push("immune")
      if (parts.some(p => p.defended.resistant)) defNotes.push("resisted")
      if (parts.some(p => p.defended.vulnerable)) defNotes.push("vulnerable")
      const resistedNote = defNotes.length ? ` (${defNotes.join(", ")})` : ""
      line =
        checkLine(`${target.name} ${ability} save vs ${attacker.name}'s ${action.name}`, result) +
        (rolled.length > 0 ? `, takes ${damageTotal}${result.success && action.dc.onSave === "half" ? " (half)" : ""}${resistedNote} of ${rolled.map(damageText).join(" + ")}` : "")
    } else {
      throw new Error(`${action.name} isn't an attack or a save -- resolve its parts one call at a time: ${action.desc}`)
    }
  }

  const touchedTarget = attack
    ? (attack.hit || damageTotal > 0)
    : save
      ? (!save.success || save.onSave === "half")
      : damageTotal > 0

  const updated: Combatant & { concentrationCheck?: string; damageCappedFrom?: number; damageCappedTo?: number } =
    damageTotal > 0
      ? applyEncounterDamage(encounter, target.name, damageTotal, {
          critical: attack?.damage?.critical,
          ...(input.damageCapPercent !== undefined ? { damageCapPercent: input.damageCapPercent } : {}),
          ...(input.partyMembers ? { partyMembers: input.partyMembers } : {}),
        })
      : target
  const appliedDamage = updated.damageCappedTo ?? damageTotal
  const capSuffix = updated.damageCappedFrom !== undefined ? ` (capped from ${updated.damageCappedFrom})` : ""

  // Record tabletop-faithful observable combat intel (witnessed actions, deduced AC range, triggered resistances)
  if (!attackerIsParty) {
    const witnessedAction = input.spellAction?.name ?? input.action ?? input.weapon
    if (witnessedAction) recordObservedAction(attacker, witnessedAction)
    const block = statBlockFor(attacker)
    if (
      attacker.turnState?.actionUsed &&
      block?.actions.some(a => a.name.toLowerCase() === "multiattack")
    ) {
      recordObservedAction(attacker, "Multiattack")
    }
  }
  if (!targetIsParty) {
    if (attack && !attack.roll.isCriticalMiss && !attack.roll.isCriticalHit) {
      recordObservedAcRoll(target, attack.roll.total - cover - condAcBonus, attack.hit)
    }
    if (touchedTarget) {
      for (const check of observedDefenseChecks) {
        recordObservedDefense(target, check.type, check.def)
      }
    }
  }

  if (!input.spellAction) {
    const summary = attack
      ? attack.hit
        ? `hit ${target.name} for ${appliedDamage}${capSuffix} (${updated.hp}/${updated.maxHp})`
        : appliedDamage > 0
          ? `grazed ${target.name} for ${appliedDamage}${capSuffix} (${updated.hp}/${updated.maxHp})`
          : `missed ${target.name}`
      : save
        ? `${target.name} ${save.success ? "saved" : "failed"} vs ${input.action ?? "attack"}${appliedDamage > 0 ? ` (${appliedDamage}${capSuffix} dmg → ${updated.hp}/${updated.maxHp})` : ""}`
        : `attacked ${target.name}`
    encounter.recordEvent({ actor: attacker.name, target: target.name, kind: "attack", summary })
  }
  if (encounter.version === startVersion) {
    // Ensure ui_get_battle_map polling and withSavedEncounter persist miss events & intel updates
    encounter.version++
  }
  const conditional = touchedTarget ? [...conditionalDefenses] : []

  // Build spoiler-free player-facing roll line (keeps party rolls & HP exact; masks enemy AC, exact HP, attack/save modifiers, and hidden monster traits)
  const playerTargetStatus = targetIsParty
    ? `${hpText(updated.name, updated.hp, updated.maxHp)}${concentrationText(updated)}`
    : `${updated.name} (${combatantWoundState(updated)})`
  let playerLine: string
  if (attack) {
    if (attackerIsParty) {
      const acPart = targetIsParty ? ` vs AC ${attack.targetAC}` : ""
      if (!attack.hit) {
        const grazePart = appliedDamage > 0 ? `; ${mastery ?? `${appliedDamage} damage`}${capSuffix} → ${playerTargetStatus}` : ""
        playerLine = `${attacker.name} attacks ${target.name}: ${d20Text(attack.roll)}${acPart} → miss${grazePart}`
      } else {
        const hitLabel = attack.roll.isCriticalHit || attack.damage?.critical ? "critical hit" : "hit"
        const dmgPart = attack.damage && appliedDamage === attack.damage.total && !capSuffix
          ? `, ${damageText(attack.damage)} damage`
          : `, ${appliedDamage} damage${capSuffix}`
        playerLine = `${attacker.name} attacks ${target.name}: ${d20Text(attack.roll)}${acPart} → ${hitLabel}${dmgPart} → ${playerTargetStatus}`
      }
    } else {
      if (!attack.hit) {
        const grazePart = appliedDamage > 0 ? `; ${appliedDamage} damage${capSuffix} → ${playerTargetStatus}` : ""
        playerLine = `${attacker.name} attacks ${target.name} → miss${grazePart}`
      } else {
        const hitLabel = attack.roll.isCriticalHit || attack.damage?.critical ? "critical hit" : "hit"
        playerLine = `${attacker.name} attacks ${target.name} → ${hitLabel}, ${appliedDamage} damage${capSuffix} → ${playerTargetStatus}`
      }
    }
  } else if (save) {
    const abil = save.ability.toUpperCase()
    const actName = input.spellAction?.name ?? input.action ?? "attack"
    const dmgSuffix = appliedDamage > 0 ? `, takes ${appliedDamage}${save.success && save.onSave === "half" ? " (half)" : ""}${capSuffix} → ${playerTargetStatus}` : ""
    if (targetIsParty) {
      const dcPart = attackerIsParty ? ` vs DC ${save.dc}` : ""
      playerLine = `${target.name} ${abil} save vs ${attacker.name}'s ${actName}: ${d20Text(save.roll)}${dcPart} → ${save.success ? "success" : "failure"}${dmgSuffix}`
    } else {
      playerLine = `${target.name} ${abil} save vs ${attacker.name}'s ${actName} → ${save.success ? "success" : "failure"}${dmgSuffix}`
    }
  } else {
    playerLine = `${attacker.name} acts against ${target.name} → ${playerTargetStatus}`
  }

  const tacticalSuffix = tacticalTags.length ? ` [${tacticalTags.join(" · ")}]` : ""

  return {
    line: `${line}${capSuffix}${tacticalSuffix} → ${hpText(updated.name, updated.hp, updated.maxHp)}` + concentrationText(updated) + conditional.map(c => ` (not applied, DM's call: ${target.name} has "${c}")`).join(""),
    playerLine: `${playerLine}${tacticalSuffix}`,
    ...(conditional.length ? { conditionalDefenses: conditional } : {}),
    ...(attack ? { attack } : {}),
    ...(save ? { save } : {}),
    ...(attacker.isPersistedCharacter ? {} : { actionText: monsterActionText }),
    ...(skippedExtras ? { skippedExtras } : {}),
    ...(mastery ? { mastery } : {}),
    ...(tactical ? { tactical } : {}),
    damageTotal: appliedDamage,
    ...(updated.damageCappedFrom !== undefined ? { damageCappedFrom: updated.damageCappedFrom } : {}),
    target: updated,
    combatOver: encounter.isCombatOver(),
    version: encounter.version,
  }
}

/* -- Turn order and action economy -- */

export type TurnCost = "attack" | "action" | "bonus" | "reaction"

/** Total attacks per Attack action granted by these 2024 class features (Fighter's upgrades replace Extra Attack). */
const EXTRA_ATTACK_FEATURES: Record<string, number> = { "Extra Attack": 2, "Two Extra Attacks": 3, "Three Extra Attacks": 4 }
const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 }

/**
 * How many attacks one Attack action allows: a saved character's from its class's Extra Attack
 * features at its level; a monster's from its Multiattack text ("makes two attacks"); else 1.
 * shortcut: a Multiattack read as its first number word undercounts "makes one bite and one claw"
 * (a handful of SRD monsters): resolve those extra attacks with dmOverride.
 */
export function attacksPerAction(combatant: Combatant): number {
  if (combatant.isPersistedCharacter) {
    const character = loadOrThrow(combatant.name)
    if (!character.characterClass) return 1
    let classData: { features: Array<{ name: string; gained_at: Array<{ level: number }> }> }
    try {
      classData = findClass2024(character.characterClass) as typeof classData
    } catch {
      return 1 // a homebrew or misspelled class: no Extra Attack data
    }
    const level = character.level ?? 1
    return classData.features
      .filter(f => f.name in EXTRA_ATTACK_FEATURES && f.gained_at.some(g => g.level <= level))
      .reduce((most, f) => Math.max(most, EXTRA_ATTACK_FEATURES[f.name]), 1)
  }
  const multiattack = statBlockFor(combatant)?.actions.find(a => a.name.toLowerCase() === "multiattack")
  const word = multiattack && /\bmakes?\s+(?:either\s+)?(\w+)/i.exec(multiattack.desc)?.[1]?.toLowerCase()
  if (word && /^\d+$/.test(word)) return Math.max(1, Number.parseInt(word, 10))
  return (word && NUMBER_WORDS[word]) || 1
}

/**
 * Checks that `actor` may spend `cost` now and returns the change to make once the action has
 * actually resolved (so a refused or failed attack spends nothing). On its own turn a combatant has
 * one action (an Attack action covers attacksPerAction attacks), one bonus action and one reaction;
 * off its turn, only its reaction. Throws a message naming whose turn it is and what's left.
 */
export function checkTurnCost(encounter: Encounter, actor: string, cost: TurnCost, actionName?: string): () => void {
  const combatant = encounter.combatantNamed(actor)
  const state: TurnState = combatant.turnState ?? {}
  const current = encounter.getCurrentTurn().name
  const left = () =>
    [!state.actionUsed && "action", state.attacksLeft && `${state.attacksLeft} attack${state.attacksLeft > 1 ? "s" : ""}`, !state.bonusUsed && "bonus action", !state.reactionUsed && "reaction"]
      .filter(Boolean)
      .join(", ") || "nothing"
  if (cost !== "reaction" && combatant.name !== current) {
    throw new Error(`It's ${current}'s turn, not ${combatant.name}'s: off its turn a combatant can only use its reaction (asReaction), or pass dmOverride with the reason (e.g. "legendary action").`)
  }
  const refuse = (what: string) => {
    throw new Error(`${combatant.name} has already used ${what} this ${cost === "reaction" ? "round" : "turn"} (left: ${left()}). Pass dmOverride with the reason if a feature allows more.`)
  }
  let next: TurnState
  if (cost === "attack") {
    if (state.attacksLeft) next = { ...state, attacksLeft: state.attacksLeft - 1 }
    else if (!state.actionUsed) next = { ...state, actionUsed: true, attacksLeft: attacksPerAction(combatant) - 1 }
    else return refuse("its action")
  } else if (cost === "action") {
    // One action can hit several targets, one call each (a breath weapon's save per target).
    if (actionName && state.actionName === actionName) return () => {}
    if (state.actionUsed) return refuse("its action")
    next = { ...state, actionUsed: true, attacksLeft: 0, actionName }
  } else if (cost === "bonus") {
    if (state.bonusUsed) return refuse("its bonus action")
    next = { ...state, bonusUsed: true }
  } else {
    if (state.reactionUsed) return refuse("its reaction")
    next = { ...state, reactionUsed: true }
  }
  return () => {
    encounter.setTurnState(combatant.name, next)
  }
}

/**
 * encounter_attack: one attack on the attacker's turn (or as its reaction), counted against its
 * action economy; dmOverride skips the turn check and logs the reason as a DM ruling instead.
 */
export function attackOnTurn(
  encounter: Encounter,
  input: EncounterAttackInput & { asReaction?: boolean; dmOverride?: string },
): EncounterAttackOutcome {
  const attacker = encounter.combatantNamed(input.attacker)
  const action = namedMonsterAction(attacker, input.action)
  const recharge = action?.usage && /^recharge (\d)/.exec(action.usage)
  // "N/day" allows N uses a fight; "recharge after rest" one.
  const perFight = action?.usage ? Number(/^(\d+)\/day/.exec(action.usage)?.[1] ?? (action.usage === "recharge after rest" ? 1 : 0)) : 0
  // A breath weapon used this turn may still hit its other targets; otherwise it must recharge first.
  const sameAction = attacker.turnState?.actionName === action?.name
  if (recharge && attacker.recharging?.includes(action.name) && !sameAction && !input.dmOverride) {
    throw new Error(`${attacker.name}'s ${action.name} hasn't recharged (${action.usage}): it rolls to recharge at the start of each of its turns.`)
  }
  const used = attacker.uses?.[action!.name] ?? 0
  if (perFight && used >= perFight && !sameAction && !input.dmOverride) {
    throw new Error(`${attacker.name} has used ${action!.name} ${used} time${used === 1 ? "" : "s"} this fight (${action!.usage}): none left.`)
  }
  const commit = input.dmOverride ? undefined : checkTurnCost(encounter, input.attacker, ...turnCostOf(encounter, input))
  const outcome = encounterAttack(encounter, input)
  if (commit) commit()
  else logRuling(`${input.attacker} attacked ${input.target} outside the turn rules: ${input.dmOverride}`)
  if (recharge && !attacker.recharging?.includes(action.name)) encounter.setRecharging(attacker.name, [...(attacker.recharging ?? []), action.name])
  if (perFight && !sameAction) encounter.setUses(attacker.name, { ...attacker.uses, [action!.name]: used + 1 })
  return outcome
}

/** A monster's stat-block action (using the same fuzzy match as encounterAttack so typos can't bypass recharge/1-per-day/action costs). */
function namedMonsterAction(attacker: Combatant, name: string | undefined): MonsterAction | undefined {
  const block = !attacker.isPersistedCharacter && name ? statBlockFor(attacker) : undefined
  if (!block || !name) return undefined
  try {
    return monsterAction(block, name)
  } catch {
    return undefined
  }
}

/** Start of a monster's turn: each used recharge action comes back on a d6 at or above its number. Returns what was rolled. */
export function rollRecharges(encounter: Encounter, combatant: Combatant): string[] {
  if (!combatant.recharging?.length || combatant.hp <= 0 || isCombatantDead(combatant)) return []
  const actions = statBlockFor(combatant)?.actions ?? []
  const waiting: string[] = []
  const lines = combatant.recharging.map(name => {
    const min = Number(/^recharge (\d)/.exec(actions.find(a => a.name === name)?.usage ?? "")?.[1] ?? 7)
    const d6 = rollNotation("1d6").total
    if (d6 < min) waiting.push(name)
    return `${combatant.name}'s ${name} recharge: d6 ${d6} → ${d6 >= min ? "recharged" : "not yet"}`
  })
  encounter.setRecharging(combatant.name, waiting)
  return lines
}

/** A monster's save action (a breath weapon) is one action across all its targets; anything else is one attack. */
function turnCostOf(encounter: Encounter, input: EncounterAttackInput & { asReaction?: boolean }): [TurnCost, string?] {
  if (input.asReaction) return ["reaction"]
  const action = namedMonsterAction(encounter.combatantNamed(input.attacker), input.action)
  return action && action.toHit === undefined && action.dc ? ["action", action.name] : ["attack"]
}

export interface CastSpellAoeInput {
  shape?: AoeShape
  x: number
  y: number
  sizeFt?: number
  angleDeg?: number
  widthFt?: number
  excludeCaster?: boolean
  excludeAllies?: boolean
}

export interface CastSpellInput {
  caster: string
  spell: string
  slotLevel?: number
  /** The damage type picked for a spell that offers a choice (Spirit Guardians). */
  damageType?: string
  targets?: string[]
  /** Optional Battle Map AoE placement: auto-places the spell template on the map and resolves every living creature inside it (excluding targets behind Total Cover / walls). */
  aoe?: CastSpellAoeInput
  asReaction?: boolean
  dmOverride?: string
  /** Spend the spell's free-cast resource (a species or feat grant) instead of a slot; cast at the spell's own level. */
  freeCast?: boolean
  /** Optional opt-in soloRules single-hit damage cap (% of maxHP) applied to party members. */
  damageCapPercent?: number
  /** Optional campaign partyMembers roster so saved-sheet villains aren't misclassified as party. */
  partyMembers?: string[]
}

/**
 * cast_spell: checks the spell is on the caster's list, spends the turn cost its casting time names
 * and a slot of the chosen level, starts concentration (ending any other), then resolves each target
 * in the fight -- a spell attack or save through encounterAttack, auto-hit damage or healing directly.
 * Everything is checked before anything is spent; dmOverride waives the list and turn checks and logs why.
 */
export function castSpell(
  encounter: Encounter | null,
  input: CastSpellInput,
): {
  line: string
  playerLine: string
  lines: string[]
  slotsLeft?: number
  concentration?: string
  aoeTargets?: string[]
  aoeBlockedByCover?: string[]
} {
  const caster = loadOrThrow(input.caster)
  if (caster.isDead() || caster.hp === 0 || caster.isIncapacitated()) throw new Error(`${caster.name} can't cast: dead, at 0 HP, or incapacitated.`)
  syncSpellSlots(caster)
  // Pact Magic casts every spell with the pact slot's level.
  const { slots, recharge } = spellSlotsFor(caster)
  const pactLevel = recharge === "both" ? [...slots.keys()][0] : undefined
  if (pactLevel && input.slotLevel && input.slotLevel !== pactLevel) throw new Error(`${caster.name}'s Pact Magic slots are level ${pactLevel}; they can't cast with a level ${input.slotLevel} slot.`)
  if (input.freeCast && input.slotLevel) throw new Error("A free cast uses the spell's own level: leave out slotLevel.")
  const spell = prepareSpell(caster, input.spell, input.freeCast ? undefined : (input.slotLevel ?? pactLevel), input.damageType)
  const free = input.freeCast && spell.level > 0
  if (free && !spell.sheet?.free) throw new Error(`${caster.name} has no free casts of ${spell.name}: add them with character_spell freeUses.`)
  if (spell.offList && !input.dmOverride) {
    throw new Error(`${spell.name} isn't on the ${caster.characterClass} spell list. Pass dmOverride with the reason if a feature grants it (e.g. "Life Domain spell").`)
  }
  const inFight = encounter?.combatants.some(c => c.name === caster.name) ?? false
  const startVersion = inFight && encounter ? encounter.version : 0
  const matchedEffect = findKnownCombatEffect(spell.name)
  const setupSpellEffect = !spell.healing && matchedEffect?.setupEffect ? matchedEffect : undefined
  const saveDebuffEffect = !spell.healing && matchedEffect?.saveEffect && spell.action.dc && spell.action.damage.length === 0 ? matchedEffect : undefined
  const aoeCoverByTarget = new Map<string, "half" | "three-quarters">()
  let aoeTargets: string[] | undefined
  let aoeBlockedByCover: string[] | undefined
  let resolvedAoeTemplate: AoeTemplate | undefined
  let targets = [...(input.targets ?? [])]

  if (input.aoe) {
    if (!inFight || !encounter?.battleMap) {
      throw new Error(`cast_spell with aoe requires an active encounter with a battle map containing ${caster.name}.`)
    }
    if (!Number.isFinite(input.aoe.x) || !Number.isFinite(input.aoe.y)) {
      throw new Error(`Invalid AoE origin coordinates: (${input.aoe.x}, ${input.aoe.y}).`)
    }
    const map = encounter.battleMap
    const shape: AoeShape = input.aoe.shape ?? spell.aoeShape ?? "circle"
    const sizeFt = input.aoe.sizeFt ?? spell.aoeSizeFt ?? 15
    if (!Number.isFinite(sizeFt) || sizeFt <= 0) {
      throw new Error(`AoE sizeFt must be positive, got ${sizeFt}.`)
    }
    if (input.aoe.widthFt !== undefined && (!Number.isFinite(input.aoe.widthFt) || input.aoe.widthFt <= 0)) {
      throw new Error(`AoE widthFt must be positive, got ${input.aoe.widthFt}.`)
    }
    const angleDeg = input.aoe.angleDeg ?? 0
    if (!Number.isFinite(angleDeg)) {
      throw new Error(`AoE angleDeg must be finite, got ${angleDeg}.`)
    }
    const gridScale = map.config.gridScale
    const grid = generateBattleMap(map.config).grid
    const casterCombatant = encounter.combatantNamed(caster.name)
    const casterTeam = casterCombatant.team?.trim().toLowerCase()
    const aoeParty = isPartySide(encounter, input.partyMembers)
    const casterIsParty = aoeParty(casterCombatant)
    const excludeCaster = input.aoe.excludeCaster ?? (shape === "cone" || shape === "line")
    const excludeAllies = input.aoe.excludeAllies ?? false
    const previewTemplate: AoeTemplate = {
      id: `spell-${srdSlugify(spell.name)}`,
      shape,
      label: spell.name,
      x: Math.max(0, Math.min(map.config.widthCells, input.aoe.x)),
      y: Math.max(0, Math.min(map.config.heightCells, input.aoe.y)),
      sizeFt,
      angleDeg,
      ...(input.aoe.widthFt !== undefined ? { widthFt: input.aoe.widthFt } : {}),
    }
    resolvedAoeTemplate = previewTemplate
    // When a cone/line originates inside the caster's own cell (e.g. standing in a doorway), exclude caster cells from blocking origin LOS.
    const casterCells =
      casterCombatant.position && (shape === "cone" || shape === "line")
        ? occupiedCells(casterCombatant.position, casterCombatant.sizeCategory)
        : []
    const originInCaster = casterCells.some(
      cell => Math.floor(previewTemplate.x) === cell.x && Math.floor(previewTemplate.y) === cell.y,
    )
    const candidates = combatantsInAoe(
      encounter.combatants.filter(c => !isCombatantDead(c) && c.hp > 0),
      previewTemplate,
      gridScale,
    )
    aoeTargets = []
    aoeBlockedByCover = []
    for (const c of candidates) {
      if (excludeCaster && c.name === caster.name) continue
      if (excludeAllies && ((casterTeam && c.team?.trim().toLowerCase() === casterTeam) || (casterIsParty && aoeParty(c)))) continue
      const los = lineOfSightAndCover(
        grid,
        map.objects,
        { x: previewTemplate.x, y: previewTemplate.y },
        tokenCenter(c.position!, c.sizeCategory),
        {
          ...(originInCaster ? { excludeCells: casterCells } : {}),
          toPos: c.position,
          toSize: c.sizeCategory,
        },
      )
      if (los.blocked) {
        aoeBlockedByCover.push(c.name)
        continue
      }
      aoeTargets.push(c.name)
      if (los.cover === "half" || los.cover === "three-quarters") {
        aoeCoverByTarget.set(c.name, los.cover)
      }
    }
    for (const name of aoeTargets) {
      if (!targets.includes(name)) targets.push(name)
    }
  }

  const resolvesAgainstTargets =
    !setupSpellEffect &&
    (spell.action.toHit !== undefined || spell.action.dc !== undefined || spell.action.damage.length > 0)
  if (targets.length > 0 && resolvesAgainstTargets && !inFight) {
    throw new Error(`${spell.name} resolves against combatants: cast it in an encounter that includes ${caster.name}, or roll its dice with roll and apply them yourself.`)
  }
  for (const t of targets) {
    const saved = inFight ? encounter!.combatantNamed(t).isPersistedCharacter && loadOrThrow(encounter!.combatantNamed(t).name) : loadOrThrow(t)
    if (spell.healing && saved && saved.isDead()) throw new Error(`${saved.name} is dead: ${spell.name} can't heal them.`)
  }

  // Turn cost: checked now, spent only once the cast is known to go through.
  let commitTurn: (() => void) | undefined
  if (inFight && !input.dmOverride) {
    if (spell.castingTime === "long") throw new Error(`${spell.name} takes longer than an action to cast; it can't be cast in combat.`)
    const cost = input.asReaction ? "reaction" : spell.castingTime
    if (cost !== "reaction" && spell.level > 0 && !free && encounter!.combatantNamed(caster.name).turnState?.slotUsed) {
      throw new Error(`${caster.name} has already spent a spell slot this turn: only one per turn (a cantrip is still fine).`)
    }
    // No actionName: every target resolves in this one call, so a repeat cast is a new action.
    commitTurn = checkTurnCost(encounter!, caster.name, cost)
  }
  if (free && !caster.useResource(freeCastResource(spell.name))) {
    throw new Error(`${caster.name} has no free casts of ${spell.name} left; cast it with a slot or wait for the rest that restores it.`)
  }
  if (spell.level > 0 && !free && !caster.useResource(slotResourceName(spell.slotLevel))) {
    const left = caster.resources.filter(r => r.name.startsWith("Spell slots")).map(r => `${r.name.replace("Spell slots ", "")}: ${r.current}/${r.max}`)
    throw new Error(`${caster.name} has no level ${spell.slotLevel} spell slots left (${left.join(", ") || "no spell slots"}).`)
  }

  const lines: string[] = []
  const playerLines: string[] = []
  const slotText = free ? " (free cast)" : spell.level > 0 ? ` with a level ${spell.slotLevel} slot` : ""
  lines.push(`${caster.name} casts ${spell.name}${slotText}`)
  playerLines.push(`${caster.name} casts ${spell.name}${slotText}`)
  // Warn, never block: a sheet that records some spells but not this one is likely missing a pick.
  if (caster.spells.length && !spell.sheet && spell.level > 0) lines.push(`(${spell.name} isn't on ${caster.name}'s recorded spells)`)
  let replacedConc: string | undefined
  if (spell.concentration) {
    if (caster.concentration) {
      replacedConc = caster.concentration
      if (caster.concentration !== spell.name) {
        const msg = `${caster.name} stops concentrating on ${caster.concentration}`
        lines.push(msg)
        playerLines.push(msg)
      }
    }
    caster.concentration = spell.name
  }
  save(caster)
  if (inFight && encounter) syncEncounterCombatant(encounter, caster)
  if (replacedConc) {
    clearSustainedSpellEffect(caster.name, replacedConc, {
      encounter: inFight ? encounter : null,
      ...(input.partyMembers ? { partyMembers: input.partyMembers } : {}),
    })
  }
  if (commitTurn) {
    commitTurn()
    if (spell.level > 0 && !free && !input.asReaction && spell.castingTime !== "reaction") {
      const combatant = encounter!.combatantNamed(caster.name)
      encounter!.setTurnState(caster.name, { ...combatant.turnState, slotUsed: true })
    }
  } else if (input.dmOverride) {
    logRuling(`${caster.name} cast ${spell.name} outside the rules: ${input.dmOverride}`)
  }

  if (resolvedAoeTemplate && inFight && encounter) {
    encounter.upsertAoe(resolvedAoeTemplate)
    if (aoeBlockedByCover && aoeBlockedByCover.length > 0) {
      const blockMsg = `Blocked by total cover: ${aoeBlockedByCover.join(", ")}`
      lines.push(blockMsg)
      playerLines.push(blockMsg)
    }
  }

  const knownSpellEffect =
    setupSpellEffect ??
    (!spell.healing && spell.action.toHit === undefined && !spell.action.dc && spell.action.damage.length === 0
      ? matchedEffect
      : undefined)
  const isParty = inFight && encounter ? isPartySide(encounter, input.partyMembers) : () => true

  if (knownSpellEffect) {
    const effectTargets = targets.length > 0 ? targets : (knownSpellEffect.selfDefault ? [caster.name] : [])
    for (const target of effectTargets) {
      changeCondition(inFight ? encounter : null, target, knownSpellEffect.name, {
        add: true,
        ...(inFight && knownSpellEffect.durationMinutes === 0 ? { roundsRemaining: 1 } : {}),
        ...(spell.concentration ? { sourceCaster: caster.name } : {}),
      })
      const acTag = knownSpellEffect.acBonus
        ? ` (${knownSpellEffect.acBonus > 0 ? "+" : ""}${knownSpellEffect.acBonus} AC)`
        : ""
      const msg = `${target} gains ${knownSpellEffect.kind === "buff" ? "▲" : "▼"} ${knownSpellEffect.name}${acTag}`
      lines.push(msg)
      playerLines.push(msg)
    }
  } else {
    for (const target of targets) {
      if (spell.healing) {
        const full = spell.healing === "all"
        const amount = full ? (inFight ? encounter!.combatantNamed(target).maxHp : loadOrThrow(target).maxHP) : rollDamage(spell.healing).total
        const after = inFight ? healInEncounter(encounter!, target, amount) : healSaved(target, amount)
        lines.push(`${target} regains ${full ? "all its HP" : `${amount} (${spell.healing})`} → ${hpText(after.name, after.hp, after.maxHp)}`)
        const targetIsParty = inFight
          ? isParty(after as Combatant)
          : !input.partyMembers?.length || input.partyMembers.some(m => slugify(m) === slugify(after.name))
        playerLines.push(
          targetIsParty
            ? `${target} regains ${full ? "all its HP" : `${amount} (${spell.healing})`} → ${hpText(after.name, after.hp, after.maxHp)}`
            : `${target} regains vitality → ${after.name} (${combatantWoundState(after)})`,
        )
      } else if (spell.action.toHit !== undefined || spell.action.dc) {
        const res = encounterAttack(encounter!, {
          attacker: caster.name,
          target,
          spellAction: spell.action,
          spellRangeFt: spell.rangeFt,
          ...(aoeCoverByTarget.has(target) ? { cover: aoeCoverByTarget.get(target) } : {}),
          ...(input.damageCapPercent !== undefined ? { damageCapPercent: input.damageCapPercent } : {}),
          ...(input.partyMembers ? { partyMembers: input.partyMembers } : {}),
        })
        lines.push(res.line)
        playerLines.push(res.playerLine)
        if (saveDebuffEffect && res.save && !res.save.success) {
          changeCondition(encounter!, target, saveDebuffEffect.name, {
            add: true,
            ...(spell.concentration ? { sourceCaster: caster.name } : {}),
          })
          const acTag = saveDebuffEffect.acBonus
            ? ` (${saveDebuffEffect.acBonus > 0 ? "+" : ""}${saveDebuffEffect.acBonus} AC)`
            : ""
          const msg = `${target} gains ▼ ${saveDebuffEffect.name}${acTag}`
          lines.push(msg)
          playerLines.push(msg)
        }
      } else if (spell.action.damage.length) {
        const targetComb = encounter!.combatantNamed(target)
        const targetIsParty = isParty(targetComb)
        const targetRes = targetComb.isPersistedCharacter ? loadOrThrow(targetComb.name).resistances() : []
        const parts = spell.action.damage.map(part => {
          const [dice, ...typeParts] = part.split(" ")
          const dmgType = typeParts.join(" ")
          const own = dmgType ? defenseAgainst(targetComb, dmgType, targetRes) : NO_DEFENSE
          const rolled = rollDamage(dice, false, own.vulnerable, own.resistant)
          if (own.immune) makeImmune(rolled)
          if (!targetIsParty && dmgType) recordObservedDefense(targetComb, dmgType, own)
          return { rolled, dmgType }
        })
        const totalDamage = parts.reduce((sum, p) => sum + p.rolled.total, 0)
        const after: Combatant & { concentrationCheck?: string; damageCappedFrom?: number; damageCappedTo?: number } =
          totalDamage > 0
            ? applyEncounterDamage(encounter!, target, totalDamage, {
                ...(input.damageCapPercent !== undefined ? { damageCapPercent: input.damageCapPercent } : {}),
                ...(input.partyMembers ? { partyMembers: input.partyMembers } : {}),
              })
            : targetComb
        const dmgSummary = parts.map(p => `${damageText(p.rolled)}${p.dmgType ? ` ${p.dmgType}` : ""}`).join(" + ")
        const capNote = after.damageCappedFrom !== undefined ? ` (capped to ${after.damageCappedTo} from ${after.damageCappedFrom})` : ""
        lines.push(`${target} takes ${dmgSummary}${capNote} → ${hpText(after.name, after.hp, after.maxHp)}${concentrationText(after)}`)
        playerLines.push(
          targetIsParty
            ? `${target} takes ${dmgSummary}${capNote} → ${hpText(after.name, after.hp, after.maxHp)}${concentrationText(after)}`
            : `${target} takes ${dmgSummary} → ${after.name} (${combatantWoundState(after)})`,
        )
      }
    }
  }
  if (targets.length === 0 && !knownSpellEffect && (spell.action.damage.length || spell.healing)) {
    const noTargetMsg = `(no targets: ${spell.healing ? `heals ${spell.healing}` : spell.action.damage.join(" + ")}${spell.action.dc ? `, DC ${spell.saveDC} ${spell.action.dc.ability} save` : ""}${spell.action.toHit !== undefined ? `, +${spell.attackBonus} to hit` : ""})`
    lines.push(noTargetMsg)
    playerLines.push(noTargetMsg)
  }
  if (inFight && encounter) {
    encounter.recordEvent({
      actor: caster.name,
      ...(targets.length === 1 ? { target: targets[0] } : {}),
      kind: "spell",
      summary: `cast ${spell.name}${targets.length ? ` on ${targets.join(", ")}` : ""}`,
    })
    if (encounter.version === startVersion) {
      encounter.version++
    }
  }
  const slotsLeft = spell.level > 0 && !free ? loadOrThrow(caster.name).getResource(slotResourceName(spell.slotLevel))?.current : undefined
  if (slotsLeft !== undefined) {
    const msg = `${slotsLeft} level ${spell.slotLevel} slot${slotsLeft === 1 ? "" : "s"} left`
    lines.push(msg)
    playerLines.push(msg)
  }
  const freeLeft = free ? loadOrThrow(caster.name).getResource(freeCastResource(spell.name))?.current : undefined
  if (freeLeft !== undefined) {
    const msg = `${freeLeft} free cast${freeLeft === 1 ? "" : "s"} of ${spell.name} left`
    lines.push(msg)
    playerLines.push(msg)
  }
  return {
    line: lines.join("; "),
    playerLine: playerLines.join("; "),
    lines,
    slotsLeft,
    concentration: spell.concentration ? spell.name : undefined,
    ...(aoeTargets ? { aoeTargets } : {}),
    ...(aoeBlockedByCover && aoeBlockedByCover.length ? { aoeBlockedByCover } : {}),
  }
}

/** Heals a saved character outside a fight. */
function healSaved(name: string, amount: number): { name: string; hp: number; maxHp: number } {
  const character = loadOrThrow(name)
  character.heal(amount)
  save(character)
  return { name: character.name, hp: character.hp, maxHp: character.maxHP }
}

/** A downed character rolls death saves at the start of its own turn, not at any time. */
export function assertOwnTurn(encounter: Encounter, name: string, what: string): void {
  const current = encounter.getCurrentTurn().name
  if (encounter.combatantNamed(name).name !== current) throw new Error(`${what} happens on ${name}'s own turn; it's ${current}'s turn.`)
}

/**
 * The snapshot file for a campaign's fight: one per campaign, since two sessions sharing data/ may
 * run different campaigns (campaignStore keeps the active campaign per process). With no active
 * campaign it is the old shared data/active-encounter.json.
 */
export function encounterSnapshotFile(campaignName: string | null = activeCampaignOrNull(), root = dataDir): string {
  const legacy = path.join(root, "active-encounter.json")
  if (!campaignName) return legacy
  const file = campaignEncounterFile(campaignName, root)
  // shortcut: a fight in the old shared file goes to the first campaign that looks for one, even if
  // another session with no campaign is mid-fight in it; move this to start/switch_campaign if that bites.
  if (!fs.existsSync(file) && fs.existsSync(legacy)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      fs.renameSync(legacy, file)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
    }
  }
  return file
}

/** The active campaign, or null when the campaign store is in a state that throws (a legacy-file conflict), so non-campaign tools keep working. */
function activeCampaignOrNull(): string | null {
  try {
    return getActiveName()
  } catch {
    return null
  }
}

/** Frozen post-battle snapshot kept on disk after end_encounter so the Battle Map stays visible for reviewing the final round. */
export interface EndedEncounterRecap {
  endedAt: string
  totalXPEarned: number
  xpPerSurvivor: number
  partyDefeated: boolean
  defeatedEnemies: string[]
  snapshot: EncounterSnapshot
}

export function lastEncounterRecapFile(campaignName: string | null = activeCampaignOrNull(), root = dataDir): string {
  if (!campaignName) return path.join(root, "last-encounter.json")
  return campaignEncounterFile(campaignName, root).replace(/\.json$/i, ".last.json")
}

export function saveLastEncounterRecap(
  encounter: Encounter,
  meta: Omit<EndedEncounterRecap, "endedAt" | "snapshot">,
  file = lastEncounterRecapFile(),
): EndedEncounterRecap {
  const recap: EndedEncounterRecap = {
    endedAt: new Date().toISOString(),
    ...meta,
    snapshot: encounter.toJSON(),
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  atomicWriteFileSync(file, JSON.stringify(recap))
  return recap
}

export function loadLastEncounterRecap(file = lastEncounterRecapFile()): EndedEncounterRecap | null {
  if (!fs.existsSync(file)) return null
  try {
    const parsed = readJson<EndedEncounterRecap>(file)
    if (!parsed || !parsed.snapshot || !Array.isArray(parsed.snapshot.combatants)) return null
    return parsed
  } catch {
    return null
  }
}

export function clearLastEncounterRecap(file = lastEncounterRecapFile()): void {
  fs.rmSync(file, { force: true })
}

/** Writes the active encounter to disk (or removes the file when there is none), so a restart mid-fight resumes it. */
export function saveEncounterSnapshot(encounter: Encounter | null, file = encounterSnapshotFile()): void {
  if (!encounter) {
    fs.rmSync(file, { force: true })
    return
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  atomicWriteFileSync(file, JSON.stringify(encounter))
}

/** The saved encounter, or null if none -- an unreadable snapshot is moved aside (so the next save can't overwrite it) and reported on stderr rather than blocking startup. */
export function loadEncounterSnapshot(file = encounterSnapshotFile()): Encounter | null {
  if (!fs.existsSync(file)) return null
  try {
    return Encounter.fromJSON(readJson<EncounterSnapshot>(file))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null // another session deleted it after the exists check
    const aside = `${file}.corrupt-${Date.now()}`
    try {
      fs.renameSync(file, aside)
      console.error(`Moved unreadable encounter snapshot ${file} to ${aside}: ${(error as Error).message}`)
    } catch (renameErr) {
      if ((renameErr as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`Failed to move unreadable encounter snapshot ${file}: ${(renameErr as Error).message}`)
      }
    }
    return null
  }
}

/**
 * One tool call against the saved fight: loads it (another session sharing data/ may have changed it),
 * hands it over with `set`, runs the call, then saves whatever `get` returns if it was replaced, ended
 * or changed -- even when the call threw part-way, so a partial change isn't lost on restart.
 */
let encounterQueue: Promise<unknown> = Promise.resolve()

/** Runs one call after the previous one finished: two calls started together would otherwise both load the old fight, and the later save would drop the earlier change. */
export function withSavedEncounter<T>(
  set: (encounter: Encounter | null) => void,
  get: () => Encounter | null,
  run: () => T | Promise<T>,
  file?: string,
): Promise<T> {
  const result = encounterQueue.then(() => runWithSavedEncounter(set, get, run, file))
  encounterQueue = result.catch(() => {})
  return result
}

async function runWithSavedEncounter<T>(
  set: (encounter: Encounter | null) => void,
  get: () => Encounter | null,
  run: () => T | Promise<T>,
  file?: string,
): Promise<T> {
  const loaded = loadEncounterSnapshot(file)
  const loadedVersion = loaded?.version ?? 0
  set(loaded)
  try {
    return await run()
  } finally {
    const current = get()
    if (current !== loaded || (current?.version ?? 0) !== loadedVersion) saveEncounterSnapshot(current, file)
  }
}

/**
 * The encounter view's HP buttons: a negative delta is damage, a positive one healing, so a saved
 * character goes through their sheet's rules (temp HP, death saves) like any other damage. A change,
 * not a target value, so two quick clicks count twice.
 */
export function adjustHpInEncounter(
  encounter: Encounter,
  name: string,
  delta: number,
  options?: { partyMembers?: string[] },
): Combatant {
  const { maxHp } = encounter.combatantNamed(name)
  if (!Number.isInteger(delta) || Math.abs(delta) > maxHp) {
    throw new Error(`An HP adjustment for ${name} must be a whole number of at most ${maxHp} either way, got ${delta}.`)
  }
  if (delta < 0) return applyEncounterDamage(encounter, name, -delta, options)
  if (delta > 0) return healInEncounter(encounter, name, delta)
  return encounter.combatantNamed(name)
}

/** Common 5e spell buffs, tactical stances, and combat debuffs recognized alongside the 15 SRD conditions. */
const KNOWN_COMBAT_EFFECTS: readonly {
  name: string
  /** Optional SRD spell name when distinct from the condition label (e.g. Slow -> Slowed, Silence -> Silenced). */
  spellName?: string
  kind: "buff" | "debuff"
  note: string
  acBonus?: number
  selfDefault?: boolean
  /** True for non-damaging setup/buff spells that apply their condition directly on cast (even when Open5e JSON erroneously tags attack_roll/saving_throw). */
  setupEffect?: boolean
  /** True for save-based debuff spells that roll a save per target and apply this condition on a failed save. */
  saveEffect?: boolean
  /** 5e duration in minutes (0 = combat-turn only, 1 = 1 min, 10 = 10 min, 60 = 1 hr, 480 = 8 hr). */
  durationMinutes?: number
  concentration?: boolean
}[] = [
  { name: "Bless", kind: "buff", note: "+1d4 to attack rolls and saving throws.", setupEffect: true, durationMinutes: 1, concentration: true },
  { name: "Shield of Faith", kind: "buff", note: "+2 bonus to AC.", acBonus: 2, setupEffect: true, durationMinutes: 10, concentration: true },
  { name: "Mage Armor", kind: "buff", note: "Base AC becomes 13 + DEX modifier.", selfDefault: true, setupEffect: true, durationMinutes: 480 },
  { name: "Haste", kind: "buff", note: "+2 AC, doubled speed, Adv on DEX saves, extra action.", acBonus: 2, setupEffect: true, durationMinutes: 1, concentration: true },
  { name: "Guidance", kind: "buff", note: "+1d4 to one ability check.", setupEffect: true, durationMinutes: 1, concentration: true },
  { name: "Dodging", kind: "buff", note: "Attacks against you have Disadvantage; Adv on DEX saves.", durationMinutes: 0 },
  { name: "Disengaging", kind: "buff", note: "Movement does not provoke Opportunity Attacks until end of turn.", durationMinutes: 0 },
  { name: "Rage", kind: "buff", note: "Resistance to B/P/S damage, bonus melee damage, Adv on STR checks/saves.", durationMinutes: 1 },
  { name: "Heroism", kind: "buff", note: "Immune to Frightened; gain temporary HP at the start of each turn.", setupEffect: true, durationMinutes: 1, concentration: true },
  { name: "Sanctuary", kind: "buff", note: "Attackers must succeed on a WIS save to target you.", setupEffect: true, durationMinutes: 1 },
  { name: "Barkskin", kind: "buff", note: "AC cannot be less than 17.", setupEffect: true, durationMinutes: 60 },
  { name: "Aid", kind: "buff", note: "Hit point maximum and current HP increased.", setupEffect: true, durationMinutes: 480 },
  { name: "Bardic Inspiration", kind: "buff", note: "Add inspiration die to one d20 Test.", durationMinutes: 10 },
  { name: "Blur", kind: "buff", note: "Attacks against you have Disadvantage.", selfDefault: true, setupEffect: true, durationMinutes: 1, concentration: true },
  { name: "Mirror Image", kind: "buff", note: "Illusory duplicates may intercept incoming attacks.", selfDefault: true, setupEffect: true, durationMinutes: 1 },
  { name: "Protection from Evil and Good", kind: "buff", note: "Aberrations, celestials, elementals, fey, fiends, undead have Disadvantage on attacks.", setupEffect: true, durationMinutes: 10, concentration: true },
  { name: "Warding Bond", kind: "buff", note: "+1 AC & saves, resistance to all damage (bonded ally shares damage).", acBonus: 1, setupEffect: true, durationMinutes: 60 },
  { name: "Spirit Guardians", kind: "buff", note: "Enemies starting turn nearby take radiant/necrotic damage and halved speed.", selfDefault: true, durationMinutes: 10, concentration: true },
  { name: "Shield", kind: "buff", note: "+5 AC until start of next turn (including triggering attack).", acBonus: 5, selfDefault: true, setupEffect: true, durationMinutes: 0 },
  { name: "Bane", kind: "debuff", note: "-1d4 to attack rolls and saving throws.", saveEffect: true, durationMinutes: 1, concentration: true },
  { name: "Hex", kind: "debuff", note: "+1d6 necrotic damage on caster's hits; Disadvantage on chosen ability checks.", setupEffect: true, durationMinutes: 60, concentration: true },
  { name: "Hunter's Mark", kind: "debuff", note: "+1d6 weapon damage on caster's hits; Adv on checks to track.", setupEffect: true, durationMinutes: 60, concentration: true },
  { name: "Faerie Fire", kind: "debuff", note: "Attacks against target have Advantage; cannot benefit from Invisible.", saveEffect: true, durationMinutes: 1, concentration: true },
  { name: "Slowed", spellName: "Slow", kind: "debuff", note: "Halved speed, -2 AC and DEX saves, no reactions, limited action.", acBonus: -2, saveEffect: true, durationMinutes: 1, concentration: true },
  { name: "Vexed", kind: "debuff", note: "Next attack against target by the attacker has Advantage (2024 Mastery).", durationMinutes: 0 },
  { name: "Sapped", kind: "debuff", note: "Disadvantage on next attack roll before attacker's next turn (2024 Mastery).", durationMinutes: 0 },
  { name: "Cursed", kind: "debuff", note: "Afflicted by an ongoing curse." },
  { name: "Marked", kind: "debuff", note: "Marked by a hostile ability or spell.", durationMinutes: 1 },
  { name: "Silenced", spellName: "Silence", kind: "debuff", note: "Cannot cast Verbal spells or speak audibly.", setupEffect: true, durationMinutes: 10, concentration: true },
  { name: "Burning", kind: "debuff", note: "Takes ongoing fire damage at the start of turn until extinguished.", durationMinutes: 1 },
]

function findKnownCombatEffect(name: string) {
  const lower = name.trim().toLowerCase()
  return KNOWN_COMBAT_EFFECTS.find(e => e.name.toLowerCase() === lower || e.spellName?.toLowerCase() === lower)
}

function parseSpellDurationMinutes(duration: string | undefined): number | undefined {
  if (!duration) return undefined
  const m = /^(\d+)\s*(round|minute|hour|day)s?$/i.exec(duration.trim())
  if (!m) return undefined
  const n = Number(m[1])
  const unit = m[2].toLowerCase()
  if (unit === "round") return Math.max(0, (n * 6) / 60)
  if (unit === "minute") return n
  if (unit === "hour") return n * 60
  if (unit === "day") return n * 1440
  return undefined
}

/** Default duration in minutes for a spell/effect name (checks KNOWN_COMBAT_EFFECTS, then exact 2024 SRD spell duration, falling back to 10 min for unlisted concentration spells). */
function effectDurationMinutes(name: string, isConcentrationSpell = false): number | undefined {
  const known = findKnownCombatEffect(name)
  if (known?.durationMinutes !== undefined) return known.durationMinutes
  if (isConcentrationSpell) {
    try {
      const sp = exactName(findSpell2024(name) as { name: string; duration?: string }, name, "SRD 2024 spell")
      const parsed = parseSpellDurationMinutes(sp.duration)
      if (parsed !== undefined) return parsed
    } catch {
      // unlisted or custom concentration spell
    }
    return 10
  }
  return undefined
}

function resolveCleanupPartyNames(explicit?: string[], encounter?: Encounter | null): string[] {
  const names = new Set<string>()
  for (const n of explicit ?? []) names.add(n)
  if (!explicit && campaignExists()) {
    try {
      for (const n of loadCampaign().partyMembers) names.add(n)
    } catch {
      // ignore
    }
  }
  if (encounter) {
    for (const c of encounter.combatants) {
      if (c.isPersistedCharacter) names.add(c.name)
    }
  }
  return [...names]
}

/**
 * Cascades a caster losing/ending concentration on `spellName`: removes matching buff/debuff conditions
 * from all encounter combatants and party characters (honoring `sourceCaster` when stamped).
 */
export function clearSustainedSpellEffect(
  casterName: string,
  spellName: string,
  options: { encounter?: Encounter | null; partyMembers?: string[] } = {},
): string[] {
  const targetLower = spellName.trim().toLowerCase()
  const casterLower = casterName.trim().toLowerCase()
  if (!targetLower) return []
  const mappedEffect = findKnownCombatEffect(spellName)
  const targetNames = new Set<string>([targetLower])
  if (mappedEffect) {
    targetNames.add(mappedEffect.name.toLowerCase())
    if (mappedEffect.spellName) targetNames.add(mappedEffect.spellName.toLowerCase())
  }
  const cleared: string[] = []
  const enc = options.encounter ?? null

  const matchesEffect = (c: { name: string; sourceCaster?: string }) => {
    if (!targetNames.has(c.name.trim().toLowerCase())) return false
    return !c.sourceCaster || c.sourceCaster.trim().toLowerCase() === casterLower
  }

  if (enc) {
    for (const comb of enc.combatants) {
      if (comb.isPersistedCharacter) continue
      const hits = (comb.conditions ?? []).filter(matchesEffect)
      for (const hit of hits) {
        enc.removeCondition(comb.name, hit.name)
        cleared.push(`${comb.name} (-${hit.name})`)
      }
    }
  }

  const savedNames = resolveCleanupPartyNames(options.partyMembers, enc)
  for (const name of savedNames) {
    if (!exists(name)) continue
    try {
      const char = loadOrThrow(name)
      const hits = char.conditions.filter(matchesEffect)
      if (hits.length === 0) continue
      for (const hit of hits) {
        char.removeCondition(hit.name)
        cleared.push(`${char.name} (-${hit.name})`)
      }
      save(char)
      syncEncounterCombatant(enc, char)
    } catch {
      // ignore missing/corrupt entry
    }
  }
  return cleared
}

/**
 * Expires short-duration combat buffs/debuffs and elapsed concentration spells across the party
 * (on end_encounter, short/long rests, advance_time, and travel_to).
 */
export function expireTemporaryEffects(options: {
  maxDurationMinutes: number
  endCombat?: boolean
  partyMembers?: string[]
  encounter?: Encounter | null
}): string[] {
  const { maxDurationMinutes, endCombat = false, encounter = null } = options
  const names = resolveCleanupPartyNames(options.partyMembers, encounter)
  const expired: string[] = []
  const expiredConc: Array<{ caster: string; spell: string }> = []

  for (const name of names) {
    if (!exists(name)) continue
    try {
      const char = loadOrThrow(name)
      let changed = false

      if (char.concentration) {
        const dur = effectDurationMinutes(char.concentration, true)
        if (dur !== undefined && dur <= maxDurationMinutes) {
          const oldSpell = char.concentration
          char.concentration = undefined
          changed = true
          expired.push(`${char.name} (concentration ended: ${oldSpell})`)
          expiredConc.push({ caster: char.name, spell: oldSpell })
        }
      }

      const toRemove: string[] = []
      for (const cond of char.conditions) {
        const dur = effectDurationMinutes(cond.name, false)
        if (dur !== undefined && dur <= maxDurationMinutes) {
          toRemove.push(cond.name)
        } else if (endCombat && cond.roundsRemaining !== undefined) {
          toRemove.push(cond.name)
        }
      }
      for (const condName of toRemove) {
        char.removeCondition(condName)
        changed = true
        expired.push(`${char.name} (-${condName})`)
      }

      if (changed) {
        save(char)
        syncEncounterCombatant(encounter, char)
      }
    } catch {
      // ignore missing/corrupt entry
    }
  }

  for (const { caster, spell } of expiredConc) {
    for (const c of clearSustainedSpellEffect(caster, spell, { encounter, partyMembers: names })) {
      if (!expired.includes(c)) expired.push(c)
    }
  }

  return expired
}

/**
 * Resolves an SRD condition (canonicalized via findCondition), a known 5e buff/debuff, or a custom
 * named combat effect (e.g. "Hag's Tether"). Returns canonical name plus inferred kind/note/acBonus for non-SRD effects.
 */
export function resolveConditionOrEffect(
  input: string,
  explicitKind?: "buff" | "debuff",
  explicitNote?: string,
): { name: string; kind?: "buff" | "debuff"; note?: string; acBonus?: number } {
  const trimmed = input.trim()
  if (!trimmed) throw new Error("Condition or effect name cannot be empty.")
  if (trimmed.length > 48) throw new Error(`Condition/effect name must be 48 characters or fewer, got "${trimmed}".`)
  const known = findKnownCombatEffect(trimmed)
  if (known) {
    return {
      name: known.name,
      kind: explicitKind ?? known.kind,
      note: explicitNote?.trim() || known.note,
      ...(known.acBonus !== undefined ? { acBonus: known.acBonus } : {}),
    }
  }
  try {
    const srd = findCondition(trimmed) as { name: string }
    return {
      name: srd.name,
      ...(explicitKind ? { kind: explicitKind } : {}),
      ...(explicitNote?.trim() ? { note: explicitNote.trim() } : {}),
    }
  } catch {
    return {
      name: trimmed,
      ...(explicitKind ? { kind: explicitKind } : {}),
      ...(explicitNote?.trim() ? { note: explicitNote.trim() } : {}),
    }
  }
}

/** The encounter view's condition/effect toggle: removes it if present, adds it otherwise, on the sheet for a saved character. */
export function toggleConditionInEncounter(
  encounter: Encounter,
  name: string,
  condition: string,
  options?: { kind?: "buff" | "debuff"; note?: string; roundsRemaining?: number; partyMembers?: string[] },
): Combatant {
  const combatant = encounter.combatantNamed(name)
  const resolved = resolveConditionOrEffect(condition, options?.kind, options?.note)
  const has = (combatant.conditions ?? []).some(c => c.name.toLowerCase() === resolved.name.toLowerCase())
  if (!combatant.isPersistedCharacter) {
    return has
      ? encounter.removeCondition(name, resolved.name)
      : encounter.addCondition(name, resolved.name, {
          roundsRemaining: options?.roundsRemaining,
          kind: resolved.kind,
          note: resolved.note,
          acBonus: resolved.acBonus,
        })
  }
  const character = loadOrThrow(name)
  const prevConc = character.concentration
  if (has) character.removeCondition(resolved.name)
  else
    character.addCondition(resolved.name, {
      roundsRemaining: options?.roundsRemaining,
      kind: resolved.kind,
      note: resolved.note,
      acBonus: resolved.acBonus,
    })
  save(character)
  syncEncounterCombatant(encounter, character)
  if (prevConc && !character.concentration) {
    clearSustainedSpellEffect(character.name, prevConc, {
      encounter,
      ...(options?.partyMembers ? { partyMembers: options.partyMembers } : {}),
    })
  }
  return encounter.combatantNamed(name)
}

/**
 * Where apply_damage/heal/add_condition/remove_condition send a name: true for a combatant of the
 * active fight (exact name), false for a saved character outside it (or with no fight). A name that
 * is neither throws the fight's "did you mean" error.
 */
function inFight(encounter: Encounter | null, name: string): encounter is Encounter {
  if (!encounter) return false
  if (encounter.combatants.some(c => c.name === name)) return true
  if (!exists(name)) encounter.combatantNamed(name)
  return false
}

/** A routed tool's result: the line to show the player, then the JSON. */
export interface RoutedResult {
  line: string
  /** Player-safe summary (masks enemy exact HP and DM-only conditional defense notes). */
  playerLine?: string
  data: Record<string, unknown>
}

/** apply_damage: a combatant of the active fight (persisted or ad-hoc), else a saved character's sheet (synced into the fight). */
export function applyDamage(
  encounter: Encounter | null,
  name: string,
  amount: number,
  options: { critical?: boolean; damageType?: string; damageCapPercent?: number; partyMembers?: string[] } = {},
): RoutedResult {
  if (inFight(encounter, name)) {
    const targetBefore = encounter.combatantNamed(name)
    const beforeHp = targetBefore.hp
    const beforeTempHp = targetBefore.tempHp ?? 0
    const savedRes = targetBefore.isPersistedCharacter ? loadOrThrow(targetBefore.name).resistances() : []
    const own = options.damageType ? defenseAgainst(targetBefore, options.damageType, savedRes) : NO_DEFENSE
    const conditional = own.conditional
    const updated = applyEncounterDamage(encounter, name, amount, options)
    const note = conditional ? ` (not applied, DM's call: ${updated.name} has "${conditional}")` : ""
    const capNote = updated.damageCappedFrom !== undefined ? ` (capped from ${updated.damageCappedFrom})` : ""
    const isParty = isPartySide(encounter, options.partyMembers)
    const dealt = Math.max(0, beforeHp + beforeTempHp - (updated.hp + (updated.tempHp ?? 0)))
    const dmgTypeTag = options.damageType ? ` ${options.damageType}` : ""
    const scalingTag = own.immune ? " (immune)" : own.resistant ? " (resisted)" : own.vulnerable ? " (vulnerable)" : ""
    encounter.recordEvent({
      actor: updated.name,
      target: updated.name,
      kind: "damage",
      summary: `took ${dealt}${dmgTypeTag} damage${scalingTag}${capNote} (${updated.hp}/${updated.maxHp})`,
    })
    const playerLine = isParty(updated)
      ? hpText(updated.name, updated.hp, updated.maxHp) + capNote + concentrationText(updated)
      : `${updated.name} takes ${dealt}${dmgTypeTag} damage${scalingTag} → ${updated.name} (${combatantWoundState(updated)})`
    return {
      line: hpText(updated.name, updated.hp, updated.maxHp) + capNote + note + concentrationText(updated),
      playerLine,
      data: { ...(conditional ? { conditionalDefense: conditional } : {}), ...updated, combatOver: encounter.isCombatOver(), version: encounter.version },
    }
  }
  const character = loadOrThrow(name)
  const prevConc = character.concentration
  const beforeHp = character.hp
  const beforeTempHp = character.tempHP
  const resistedBy = options.damageType ? character.resistanceSource(options.damageType) : undefined
  const isPartyRoster =
    !options.partyMembers?.length || options.partyMembers.some(m => slugify(m) === slugify(character.name))
  const newHP = character.takeDamage(amount, {
    critical: options.critical,
    damageType: options.damageType,
    ...(isPartyRoster && options.damageCapPercent !== undefined ? { damageCapPercent: options.damageCapPercent } : {}),
  })
  const damageCappedFrom = character.lastDamageCappedFrom
  save(character)
  syncEncounterCombatant(encounter, character)
  if (prevConc && !character.concentration) {
    clearSustainedSpellEffect(character.name, prevConc, {
      encounter,
      ...(options.partyMembers ? { partyMembers: options.partyMembers } : {}),
    })
  }
  const dealt = Math.max(0, beforeHp + beforeTempHp - (newHP + character.tempHP))
  const dmgTypeTag = options.damageType ? ` ${options.damageType}` : ""
  const line =
    hpText(character.name, newHP, character.maxHP) +
    (resistedBy ? ` (${options.damageType} resisted: ${resistedBy})` : "") +
    (damageCappedFrom !== undefined ? ` (capped from ${damageCappedFrom})` : "") +
    concentrationText(character)
  return {
    line,
    ...(!isPartyRoster
      ? {
          playerLine: `${character.name} takes ${dealt}${dmgTypeTag} damage → ${character.name} (${woundStateFromNumbers(newHP, character.maxHP, character.isDead())})`,
        }
      : {}),
    data: {
      name: character.name,
      ...(resistedBy ? { resistedBy } : {}),
      ...(damageCappedFrom !== undefined ? { damageCappedFrom } : {}),
      hp: newHP,
      maxHP: character.maxHP,
      tempHP: character.tempHP,
      deathSaveFailures: character.deathSaveFailures,
      isDead: character.isDead(),
    },
  }
}

/** heal: same routing as applyDamage. */
export function healTarget(
  encounter: Encounter | null,
  name: string,
  amount: number,
  options: { partyMembers?: string[] } = {},
): RoutedResult {
  if (inFight(encounter, name)) {
    const beforeHp = encounter.combatantNamed(name).hp
    const updated = healInEncounter(encounter, name, amount)
    const gained = Math.max(0, updated.hp - beforeHp)
    const isParty = isPartySide(encounter, options.partyMembers)
    encounter.recordEvent({
      actor: updated.name,
      target: updated.name,
      kind: "heal",
      summary: `healed ${gained} (${updated.hp}/${updated.maxHp})`,
    })
    const line = hpText(updated.name, updated.hp, updated.maxHp)
    const playerLine = isParty(updated)
      ? line
      : `${updated.name} regains vitality → ${updated.name} (${combatantWoundState(updated)})`
    return { line, playerLine, data: { ...updated, combatOver: encounter.isCombatOver(), version: encounter.version } }
  }
  const character = loadOrThrow(name)
  const newHP = character.heal(amount)
  save(character)
  syncEncounterCombatant(encounter, character)
  const isPartyRoster =
    !options.partyMembers?.length || options.partyMembers.some(m => slugify(m) === slugify(character.name))
  return {
    line: hpText(character.name, newHP, character.maxHP),
    ...(!isPartyRoster
      ? {
          playerLine: `${character.name} regains vitality → ${character.name} (${woundStateFromNumbers(newHP, character.maxHP, character.isDead())})`,
        }
      : {}),
    data: { name: character.name, hp: newHP, maxHP: character.maxHP, tempHP: character.tempHP, deathSaveFailures: character.deathSaveFailures, isDead: character.isDead() },
  }
}

/**
 * add_condition/remove_condition: an ad-hoc combatant of the active fight keeps the condition on
 * itself; a saved character (in a fight or not) gets it on the sheet, synced into the fight.
 */
export function changeCondition(
  encounter: Encounter | null,
  name: string,
  condition: string,
  change:
    | { add: true; level?: number; roundsRemaining?: number; kind?: "buff" | "debuff"; note?: string; sourceCaster?: string; partyMembers?: string[] }
    | { add: false; levels?: number; partyMembers?: string[] },
): RoutedResult {
  const resolved = change.add
    ? resolveConditionOrEffect(condition, change.kind, change.note)
    : resolveConditionOrEffect(condition)
  if (inFight(encounter, name) && !encounter.combatantNamed(name).isPersistedCharacter) {
    const combatant = change.add
      ? encounter.addCondition(name, resolved.name, {
          level: change.level,
          roundsRemaining: change.roundsRemaining,
          kind: resolved.kind,
          note: resolved.note,
          acBonus: resolved.acBonus,
          sourceCaster: change.sourceCaster,
        })
      : encounter.removeCondition(name, resolved.name, { levels: change.levels })
    encounter.recordEvent({
      actor: combatant.name,
      kind: "condition",
      summary: change.add
        ? `+${resolved.kind === "buff" ? "▲" : "▼"} ${resolved.name}${change.roundsRemaining ? ` (${change.roundsRemaining}r)` : ""}`
        : `-${resolved.name}`,
    })
    return { line: conditionsText(combatant.name, combatant.conditions), data: { name: combatant.name, conditions: combatant.conditions } }
  }
  const character = loadOrThrow(name)
  const prevConc = character.concentration
  if (change.add) {
    character.addCondition(resolved.name, {
      level: change.level,
      roundsRemaining: change.roundsRemaining,
      kind: resolved.kind,
      note: resolved.note,
      acBonus: resolved.acBonus,
      sourceCaster: change.sourceCaster,
    })
  } else {
    character.removeCondition(resolved.name, { levels: change.levels })
  }
  save(character)
  syncEncounterCombatant(encounter, character)
  if (prevConc && !character.concentration) {
    clearSustainedSpellEffect(character.name, prevConc, {
      encounter,
      ...(change.partyMembers ? { partyMembers: change.partyMembers } : {}),
    })
  }
  if (inFight(encounter, name)) {
    encounter.recordEvent({
      actor: character.name,
      kind: "condition",
      summary: change.add
        ? `+${resolved.kind === "buff" ? "▲" : "▼"} ${resolved.name}${change.roundsRemaining ? ` (${change.roundsRemaining}r)` : ""}`
        : `-${resolved.name}`,
    })
  }
  return { line: conditionsText(character.name, character.conditions), data: { name: character.name, conditions: character.conditions } }
}

/** loot_creature target "all": searches every downed, unsearched non-character combatant, in turn order. Throws when there is none. */
export function lootAllCombatants(encounter: Encounter, lootedBy?: string, recentTrinkets: string[] = []): (CreatureLoot & { note?: string })[] {
  if (lootedBy) loadOrThrow(lootedBy)
  const bodies = encounter.combatants.filter(c => !c.isPersistedCharacter && (c.hp <= 0 || isCombatantDead(c)) && !c.looted)
  if (bodies.length === 0) throw new Error("No downed, unsearched creature is left in this fight.")
  return bodies.map(c => lootCombatant(encounter, c.name, lootedBy, recentTrinkets))
}

/**
 * start_encounter fromCheck: the last encounter_check fight group as combatants ("Goblin 1", "Goblin 2", ...).
 * Throws when the clock holds none (no fight rolled since, or already started).
 */
export function checkFightCombatants(lastFight: { monster: string; count: number } | undefined): CombatantInput[] {
  if (!lastFight) throw new Error("No encounter_check fight is waiting: roll one with encounter_check, or list the combatants.")
  const { monster, count } = lastFight
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw new Error(`Invalid encounter_check group count: ${count}.`)
  }
  return Array.from({ length: count }, (_, i) => ({ name: count === 1 ? monster : `${monster} ${i + 1}`, modifier: 0, monster, team: "enemies" }))
}

/** end_encounter's optional chaosDelta (kept within 1-9) and logText, applied to the campaign. */
export function endEncounterNotes(campaign: Campaign, options: { chaosDelta?: number; logText?: string }): { chaos?: number; previousChaos?: number } {
  if (options.logText) campaign.addLogEntry(options.logText)
  if (options.chaosDelta === undefined) return {}
  const previousChaos = campaign.chaos ?? DEFAULT_CHAOS
  const chaos = Math.min(9, Math.max(1, previousChaos + options.chaosDelta))
  campaign.setChaos(chaos)
  return { chaos, previousChaos }
}

/**
 * loot_creature in a fight: marks the downed combatant searched (once only), rolls what it carried
 * from its SRD monster, and with lootedBy puts the items and coins on that character's sheet.
 */
export function lootCombatant(encounter: Encounter, name: string, lootedBy?: string, recentTrinkets: string[] = []): CreatureLoot & { note?: string } {
  // Load the looter before marking the body searched, so a misspelled name doesn't lose the loot.
  const looter = lootedBy ? loadOrThrow(lootedBy) : undefined
  const combatant = encounter.markLooted(name)
  const loot: CreatureLoot & { note?: string } = combatant.monsterName
    ? { ...lootCreature(findMonsterExact(combatant.monsterName), recentTrinkets), creature: combatant.name }
    : { creature: combatant.name, items: [], gp: 0, note: "Not an SRD monster: hand out whatever it carried with character_item." }
  if (looter) depositLoot(loot, looter, encounter)
  return loot
}

/** Puts a hoard's coins, valuables and items on a saved character's sheet. */
export function depositHoard(hoard: Hoard, character: Character, encounter: Encounter | null): void {
  depositLoot({ items: [...hoard.items, ...hoard.valuables.map(v => ({ name: v.name }))], gp: hoard.gp }, character, encounter)
}

/** Puts looted items and coins on a saved character's sheet (and the fight, if they're in it). An item without a ruleset (a hoard's gem) goes on as a plain item. */
export function depositLoot(loot: { items: (Omit<LootItem, "ruleset"> & { ruleset?: LootItem["ruleset"] })[]; gp: number }, character: Character, encounter: Encounter | null): void {
  for (const item of loot.items) addItemFromCatalog(character, { name: inventoryName(item), ruleset: item.ruleset })
  if (loot.gp > 0) character.addGold(loot.gp)
  save(character)
  syncEncounterCombatant(encounter, character)
}

// ---------- battle-map orchestration (no MCP/transport imports) ----------

function shortId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`
}

/** Sync every placed combatant's abstract Zone ("melee"/"near"/"far") relative to the active turn's placed combatant. */
export function syncZonesFromBattleMap(encounter: Encounter): void {
  const actor = encounter.getCurrentTurn()
  if (!actor.position) return
  const gridScale = encounter.battleMap?.config.gridScale ?? 5
  for (const c of encounter.combatants) {
    if (!c.position) continue
    if (c.name === actor.name) {
      c.zone = "melee"
      continue
    }
    const dist = tokenDistanceFeet(actor.position, actor.sizeCategory, c.position, c.sizeCategory, gridScale)
    c.zone = zoneFromDistanceFeet(dist)
  }
}

export interface GenerateEncounterMapOptions extends GenerateMapInput {
  autoPlace?: boolean
  fogEnabled?: boolean
  revealPartyRadiusFt?: number
  /** Optional count (0-6) of biome-matched interactive tactical terrain features to place as MapObjects. */
  terrainFeatures?: number
  /** Optional campaign partyMembers roster so saved-sheet villains aren't placed with the party or given party LOS. */
  partyMembers?: string[]
  /** Optional active campaign name used to validate custom `backgroundImage` under `campaigns/<slug>/maps/`. */
  campaignName?: string
}

/** Generate and attach a procedural (or custom-image-backed) battle map to the active encounter, optionally auto-placing tokens and initial fog. */
export function generateEncounterMap(encounter: Encounter, options: GenerateEncounterMapOptions = {}) {
  const seed = options.seed?.trim() || crypto.randomBytes(4).toString("hex")
  const rawBg = typeof options.backgroundImage === "string" ? options.backgroundImage.trim() : ""
  let backgroundImage: string | undefined
  if (rawBg) {
    if (!options.campaignName) {
      throw new Error("Custom battle map backgroundImage requires an active campaign.")
    }
    const resolved = resolveCampaignMapImageFile(options.campaignName, rawBg)
    if (!resolved) {
      const available = listAvailableMapImages(options.campaignName)
      throw new Error(
        `Custom battle map image "${rawBg}" not found in this campaign's maps folder.` +
          (available.length ? ` Available images: ${available.join(", ")}.` : " No map images are present yet."),
      )
    }
    backgroundImage = rawBg
  }
  const generated = generateBattleMap({
    kind: options.kind,
    size: options.size,
    seed,
    complexity: options.complexity,
    theme: options.theme,
    gridScale: options.gridScale,
    widthCells: options.widthCells,
    heightCells: options.heightCells,
    backgroundImage,
  })

  const state: BattleMapState = {
    config: generated.config,
    aoes: [],
    objects: [],
    fog: {
      enabled: Boolean(options.fogEnabled),
      revealed: [],
      explored: [],
      visionRadiusFt: options.revealPartyRadiusFt ?? 30,
    },
  }
  encounter.setBattleMap(state)

  const autoPlace = options.autoPlace ?? true
  const placed: Record<string, { x: number; y: number }> = {}
  if (autoPlace) {
    const isParty = isPartySide(encounter, options.partyMembers)
    const placements = autoPlaceCombatants(
      generated.grid,
      generated.rooms,
      encounter.combatants.map(c => ({ name: c.name, isParty: isParty(c), sizeCategory: c.sizeCategory })),
    )
    for (const [name, pos] of placements) {
      encounter.setTokenPosition(name, pos.x, pos.y)
      placed[name] = pos
    }
    syncZonesFromBattleMap(encounter)
  } else {
    // Clamp any already-placed tokens inside the new map dimensions.
    for (const c of encounter.combatants) {
      if (c.position) {
        const updated = encounter.setTokenPosition(c.name, c.position.x, c.position.y)
        placed[c.name] = updated.position!
      }
    }
  }

  const featureCount = options.terrainFeatures ?? 0
  const occupied = encounter.combatants
    .filter((c): c is Combatant & { position: { x: number; y: number } } => Boolean(c.position))
    .map(c => ({ x: c.position.x, y: c.position.y, sizeCategory: c.sizeCategory }))
  const seeded = featureCount > 0
    ? seedBattlefieldFeatures(generated.grid, generated.rooms, generated.config.theme, featureCount, seed, occupied)
    : { objects: [], features: [] }
  for (const obj of seeded.objects) {
    encounter.upsertMapObject(obj)
  }

  // Reveal initial LOS fog AFTER terrain features are inserted so blocking walls/doors clip vision immediately.
  if (state.fog.enabled) {
    const radiusFt = options.revealPartyRadiusFt ?? 30
    revealFogAroundParty(encounter, radiusFt, options.partyMembers)
  }

  const line =
    (generated.config.backgroundImage
      ? `Battle map loaded: custom art "${generated.config.backgroundImage}" (${generated.config.widthCells}×${generated.config.heightCells} @ ${generated.config.gridScale} ft)`
      : `Battle map generated: ${generated.config.kind} (${generated.config.theme}, ${generated.config.widthCells}×${generated.config.heightCells} @ ${generated.config.gridScale} ft, seed "${seed}")`) +
    (Object.keys(placed).length ? ` — placed ${Object.keys(placed).length} token(s)` : "") +
    (seeded.features.length ? ` · ${seeded.features.length} terrain feature(s)` : "") +
    (state.fog.enabled ? " [fog on]" : "")

  return {
    line,
    config: generated.config,
    rooms: generated.rooms,
    placed,
    ...(seeded.features.length ? { terrainFeatures: seeded.features } : {}),
    ...(options.campaignName ? { availableMapImages: listAvailableMapImages(options.campaignName) } : {}),
    fog: state.fog,
    version: encounter.version,
  }
}

/** Loads the active battle map's custom background image from `campaigns/<campaign-slug>/maps/` as a data URI. */
export function loadEncounterMapBackgroundImage(encounter: Encounter, campaignName: string) {
  const filename = encounter.battleMap?.config.backgroundImage
  if (!filename) {
    throw new Error("The active battle map does not have a custom backgroundImage set.")
  }
  return loadCampaignMapImageData(campaignName, filename)
}

/**
 * Compute live party Line-of-Sight visibility (`activeCells` / `activeRects`) and cumulative
 * explored terrain memory (`exploredCells` / `exploredRects`), respecting map walls and placed
 * `wall`/`door` objects while honoring explicit DM manual `fog.revealed` regions.
 */
function computePartyFogVisibility(encounter: Encounter, radiusOverrideFt?: number, partyMembers?: string[]) {
  const map = encounter.battleMap
  if (!map) throw new Error("No battle map is active for this encounter. Call encounter_generate_map first.")
  const grid = generateBattleMap(map.config).grid
  const w = map.config.widthCells
  const h = map.config.heightCells
  const radiusFt = radiusOverrideFt ?? map.fog.visionRadiusFt ?? 30
  const radiusCells = Math.max(1, Math.ceil(radiusFt / map.config.gridScale))
  const isParty = isPartySide(encounter, partyMembers)

  const placedParty = encounter.combatants.filter(c => c.position && isParty(c))
  const consciousParty = placedParty.filter(c => c.hp > 0 && !isCombatantDead(c))
  let anchors = consciousParty.length > 0 ? consciousParty : placedParty
  if (anchors.length === 0) {
    const active = encounter.getCurrentTurn()
    const fallback = active.position ? active : encounter.combatants.find(c => c.position)
    if (fallback) anchors = [fallback]
  }

  const losCells = computeVisibleCells(
    grid,
    map.objects,
    anchors.map(c => ({ position: c.position!, sizeCategory: c.sizeCategory, radiusCells })),
  )
  // Ensure even downed party members' own cells remain visible so no party token sits under black fog.
  for (const c of placedParty) {
    const span = tokenOccupiedSpan(normalizeTokenSize(c.sizeCategory))
    for (let dy = 0; dy < span; dy++) {
      for (let dx = 0; dx < span; dx++) {
        const cx = c.position!.x + dx
        const cy = c.position!.y + dy
        if (cx >= 0 && cx < w && cy >= 0 && cy < h) losCells.add(`${cx},${cy}`)
      }
    }
  }

  const manualCells = expandRectsToCellSet(map.fog.revealed, w, h)
  const activeCells = new Set<string>(losCells)
  for (const k of manualCells) activeCells.add(k)

  const exploredMemCells = expandRectsToCellSet(map.fog.explored, w, h)
  const exploredCells = new Set<string>(activeCells)
  for (const k of exploredMemCells) exploredCells.add(k)

  return {
    losCells,
    activeCells,
    exploredCells,
    activeRects: packCellsToRects(activeCells, w, h, "vis"),
    exploredRects: packCellsToRects(exploredCells, w, h, "exp"),
    radiusFt,
    anchorCount: anchors.length,
  }
}

/** Reveal LOS-clipped fog regions around every placed party member (default 30 ft radius), persisting them in explored terrain memory. */
export function revealFogAroundParty(encounter: Encounter, radiusFt = 30, partyMembers?: string[]): FogRect[] {
  const map = encounter.battleMap
  if (!map) throw new Error("No battle map is active for this encounter. Call encounter_generate_map first.")
  if (!Number.isFinite(radiusFt) || radiusFt <= 0) {
    throw new Error(`revealPartyRadiusFt must be positive, got ${radiusFt}.`)
  }
  map.fog.visionRadiusFt = radiusFt
  const { losCells, exploredCells } = computePartyFogVisibility(encounter, radiusFt, partyMembers)
  map.fog.explored = packCellsToRects(exploredCells, map.config.widthCells, map.config.heightCells, "exp")
  encounter.version++
  return packCellsToRects(losCells, map.config.widthCells, map.config.heightCells, "fog")
}

/** Max melee reach in feet for a combatant (reads SRD monster melee actions or equipped reach weapons; defaults to 5 ft). */
function combatantMeleeReachFt(c: Combatant): number {
  let reach = 5
  if (c.monsterName) {
    try {
      const blk = statBlockFor(c)
      for (const act of blk?.actions ?? []) {
        if (!/\bmelee\b/i.test(act.desc)) continue
        const m = /reach\s+(\d+)\s*ft/i.exec(act.desc)
        if (m) reach = Math.max(reach, Number(m[1]))
      }
    } catch {
      // ignore
    }
  } else if (c.isPersistedCharacter) {
    try {
      const char = loadOrThrow(c.name)
      for (const item of char.inventory) {
        if (!item.equipped) continue
        try {
          const wp = weaponProfile(item.name, { baseWeapon: item.baseWeapon })
          if (!wp.ranged && wp.reachFt) reach = Math.max(reach, wp.reachFt)
        } catch {
          // non-weapon item
        }
      }
    } catch {
      // ignore
    }
  }
  return reach
}

/** Place or move a combatant on the active battle map, reporting feet moved, Difficult Terrain cost, Opportunity Attack triggers, distances, overlapping AoEs, and non-blocking terrain/overlap warnings. */
export function moveTokenInEncounter(
  encounter: Encounter,
  name: string,
  x: number,
  y: number,
  options?: { partyMembers?: string[] },
) {
  const map = encounter.battleMap
  if (!map) throw new Error("No battle map is active for this encounter. Call encounter_generate_map first.")
  const before = encounter.combatantNamed(name).position
  const combatant = encounter.setTokenPosition(name, x, y)
  const isParty = isPartySide(encounter, options?.partyMembers)
  const moverIsParty = isParty(combatant)
  const gridScale = map.config.gridScale
  const pathCost = before ? pathMovementCostFt(map.objects, before, combatant.position!, gridScale, "5e", combatant.sizeCategory) : undefined
  const movedFt = pathCost?.baseFt
  const effectiveCostFt = pathCost?.effectiveFt
  const difficultCells = pathCost?.difficultCells ?? 0
  let movementUsedFt: number | undefined
  if (before && effectiveCostFt && effectiveCostFt > 0) {
    encounter.recordMovement(combatant.name, before, combatant.position!, effectiveCostFt)
    if (encounter.getCurrentTurn().name === combatant.name) {
      movementUsedFt = (combatant.turnState?.movementUsedFt ?? 0) + effectiveCostFt
      combatant.turnState = { ...combatant.turnState, movementUsedFt }
      if (!moverIsParty) recordObservedMovement(combatant, movementUsedFt)
    } else if (!moverIsParty) {
      recordObservedMovement(combatant, effectiveCostFt)
    }
    encounter.recordEvent({
      actor: combatant.name,
      kind: "move",
      summary: `moved ${effectiveCostFt} ft${difficultCells > 0 ? " (difficult terrain)" : ""} → (${combatant.position!.x},${combatant.position!.y})`,
    })
  }
  syncZonesFromBattleMap(encounter)

  // Auto-update party Line-of-Sight fog memory whenever a party token moves or is placed.
  if (map.fog.enabled) {
    if (moverIsParty || !encounter.combatants.some(c => isParty(c))) {
      revealFogAroundParty(encounter, map.fog.visionRadiusFt ?? 30, options?.partyMembers)
    }
  }

  const warnings: string[] = []
  const speed = combatant.speed
  const remainingSpeedFt = speed !== undefined && movementUsedFt !== undefined ? Math.max(0, speed - movementUsedFt) : undefined
  if (movementUsedFt !== undefined && speed !== undefined && movementUsedFt > speed) {
    warnings.push(`exceeded speed (${movementUsedFt}/${speed} ft — Dash?)`)
  }
  if (difficultCells > 0) {
    warnings.push(`crossed ${difficultCells} difficult terrain cell${difficultCells === 1 ? "" : "s"} (${effectiveCostFt} ft cost)`)
  }
  const reachByName = new Map<string, number>()
  if (before) {
    for (const other of encounter.combatants) {
      if (other.name !== combatant.name && other.position && !isCombatantDead(other) && other.hp > 0) {
        reachByName.set(other.name, combatantMeleeReachFt(other))
      }
    }
  }
  const hasPartySide = encounter.combatants.some(isParty)
  const opportunityAttacks = before
    ? opportunityAttackThreats(combatant, before, combatant.position!, encounter.combatants, gridScale, {
        reachByName,
        isHostile: (m, o) => {
          const mTeam = m.team?.trim().toLowerCase()
          const oTeam = o.team?.trim().toLowerCase()
          if (mTeam && oTeam) return mTeam !== oTeam
          return hasPartySide ? isParty(m) !== isParty(o) : false
        },
      })
    : []
  if (opportunityAttacks.length > 0) {
    warnings.push(`provokes Opportunity Attack from ${opportunityAttacks.join(", ")}`)
  }
  const grid = generateBattleMap(map.config).grid
  const span = tokenOccupiedSpan(normalizeTokenSize(combatant.sizeCategory))
  let onWall = false
  let onFeature = false
  for (let dy = 0; dy < span; dy++) {
    for (let dx = 0; dx < span; dx++) {
      const cell = getMapCell(grid, combatant.position!.x + dx, combatant.position!.y + dy)
      if (cell === 0) onWall = true
      else if (cell === 2) onFeature = true
    }
  }
  if (onWall) warnings.push("on wall/rock")
  else if (onFeature) warnings.push("on blocking terrain")

  const distancesFt: Record<string, number> = {}
  for (const other of encounter.combatants) {
    if (other.name === combatant.name || !other.position) continue
    const dist = tokenDistanceFeet(
      combatant.position!,
      combatant.sizeCategory,
      other.position,
      other.sizeCategory,
      gridScale,
    )
    distancesFt[other.name] = dist
    if (dist === 0 && !isCombatantDead(other) && other.hp > 0) warnings.push(`overlapping ${other.name}`)
  }

  const insideAoes = map.aoes
    .filter(aoe => combatantsInAoe([combatant], aoe, gridScale).length > 0)
    .map(aoe => aoe.label ? `${aoe.label} (${aoe.id})` : aoe.id)

  const moveLabel =
    effectiveCostFt !== undefined
      ? difficultCells > 0
        ? ` [${movedFt} ft / ${effectiveCostFt} ft cost]`
        : ` [${effectiveCostFt} ft]`
      : " [placed]"

  const line =
    `${combatant.name} → (${combatant.position!.x}, ${combatant.position!.y})` +
    moveLabel +
    (insideAoes.length ? ` — inside AoE: ${insideAoes.join(", ")}` : "") +
    (warnings.length ? ` (warning: ${warnings.join("; ")})` : "")

  return {
    line,
    combatant,
    movedFt: movedFt ?? null,
    ...(effectiveCostFt !== undefined ? { effectiveCostFt } : {}),
    ...(difficultCells > 0 ? { difficultCells } : {}),
    ...(movementUsedFt !== undefined ? { movementUsedFt } : {}),
    ...(remainingSpeedFt !== undefined ? { remainingSpeedFt } : {}),
    ...(speed !== undefined ? { speed } : {}),
    ...(opportunityAttacks.length > 0 ? { opportunityAttacks } : {}),
    distancesFt,
    insideAoes,
    ...(warnings.length ? { warnings } : {}),
    version: encounter.version,
  }
}

export interface AoeInput {
  id?: string
  remove?: boolean
  clear?: boolean
  shape?: AoeShape
  label?: string
  x?: number
  y?: number
  sizeFt?: number
  angleDeg?: number
  widthFt?: number
  color?: string
}

/** Add, update, remove, or clear AoE templates and report every combatant whose footprint overlaps. */
export function updateEncounterAoe(encounter: Encounter, input: AoeInput) {
  const map = encounter.battleMap
  if (!map) throw new Error("No battle map is active for this encounter. Call encounter_generate_map first.")

  if (input.clear) {
    encounter.clearAoes()
    return { line: "Cleared all AoE templates.", aoes: map.aoes, affected: [] as string[], version: encounter.version }
  }
  if (input.remove) {
    if (!input.id) throw new Error("Pass `id` to remove an AoE template (or `clear: true` to remove all).")
    const removed = encounter.removeAoe(input.id)
    if (!removed) throw new Error(`AoE template "${input.id}" not found.`)
    return { line: `Removed AoE template ${input.id}.`, removed: input.id, aoes: map.aoes, affected: [] as string[], version: encounter.version }
  }
  if (!input.shape || input.x === undefined || input.y === undefined || input.sizeFt === undefined) {
    throw new Error("Placing an AoE requires `shape`, `x`, `y`, and `sizeFt`.")
  }
  if (!Number.isFinite(input.x) || !Number.isFinite(input.y)) {
    throw new Error(`Invalid AoE coordinates: (${input.x}, ${input.y}).`)
  }
  if (!Number.isFinite(input.sizeFt) || input.sizeFt <= 0) {
    throw new Error(`AoE sizeFt must be positive, got ${input.sizeFt}.`)
  }
  if (input.widthFt !== undefined && (!Number.isFinite(input.widthFt) || input.widthFt <= 0)) {
    throw new Error(`AoE widthFt must be positive, got ${input.widthFt}.`)
  }
  const angleDeg = input.angleDeg ?? 0
  if (!Number.isFinite(angleDeg)) {
    throw new Error(`AoE angleDeg must be finite, got ${angleDeg}.`)
  }
  const aoe: AoeTemplate = {
    id: input.id?.trim() || shortId("aoe"),
    shape: input.shape,
    ...(input.label ? { label: input.label } : {}),
    x: Math.max(0, Math.min(map.config.widthCells, input.x)),
    y: Math.max(0, Math.min(map.config.heightCells, input.y)),
    sizeFt: input.sizeFt,
    angleDeg,
    ...(input.widthFt !== undefined ? { widthFt: input.widthFt } : {}),
    ...(input.color ? { color: input.color } : {}),
  }
  encounter.upsertAoe(aoe)
  const affected = combatantsInAoe(encounter.combatants, aoe, map.config.gridScale).map(c => c.name)
  const title = aoe.label ? `${aoe.label} (${aoe.shape} ${aoe.sizeFt} ft)` : `${aoe.shape} ${aoe.sizeFt} ft`
  const line =
    `AoE ${title} at (${aoe.x}, ${aoe.y})` +
    (affected.length ? ` — hits: ${affected.join(", ")}` : " — no placed combatants in area")
  return { line, aoe, affected, aoes: map.aoes, version: encounter.version }
}

export interface MapObjectInput {
  id?: string
  remove?: boolean
  kind?: MapObjectKind
  label?: string
  effect?: string
  hidden?: boolean
  x?: number
  y?: number
  widthCells?: number
  heightCells?: number
  color?: string
}

/** Place, update, or remove a tactical object/terrain marker on the active battle map. */
export function updateEncounterMapObject(
  encounter: Encounter,
  input: MapObjectInput,
  options?: { partyMembers?: string[] },
) {
  const map = encounter.battleMap
  if (!map) throw new Error("No battle map is active for this encounter. Call encounter_generate_map first.")
  if (input.remove) {
    if (!input.id) throw new Error("Pass `id` to remove a map object.")
    const prev = map.objects.find(o => o.id === input.id)
    const removed = encounter.removeMapObject(input.id)
    if (!removed) throw new Error(`Map object "${input.id}" not found.`)
    if (map.fog.enabled && (prev?.kind === "wall" || prev?.kind === "door")) {
      revealFogAroundParty(encounter, map.fog.visionRadiusFt ?? 30, options?.partyMembers)
    }
    return { line: `Removed map object ${input.id}.`, removed: input.id, objects: map.objects, version: encounter.version }
  }
  const existing = input.id?.trim() ? map.objects.find(o => o.id === input.id!.trim()) : undefined
  const kind = input.kind ?? existing?.kind
  const rawX = input.x ?? existing?.x
  const rawY = input.y ?? existing?.y
  if (!kind || rawX === undefined || rawY === undefined) {
    throw new Error("Placing a map object requires `kind`, `x`, and `y` (or an existing `id` to update).")
  }
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
    throw new Error(`Invalid map object coordinates: (${rawX}, ${rawY}).`)
  }
  const rawW = input.widthCells ?? existing?.widthCells ?? 1
  const rawH = input.heightCells ?? existing?.heightCells ?? 1
  if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW < 1 || rawH < 1) {
    throw new Error(`Map object dimensions must be at least 1x1, got ${rawW}x${rawH}.`)
  }
  const ox = Math.max(0, Math.min(map.config.widthCells - 1, Math.round(rawX)))
  const oy = Math.max(0, Math.min(map.config.heightCells - 1, Math.round(rawY)))
  const hidden = input.hidden !== undefined ? input.hidden : existing?.hidden
  const label = input.label !== undefined ? input.label : existing?.label
  const effect = input.effect !== undefined ? input.effect : existing?.effect
  const color = input.color !== undefined ? input.color : existing?.color
  const obj: MapObject = {
    id: existing?.id ?? (input.id?.trim() || shortId("obj")),
    kind,
    ...(label ? { label } : {}),
    ...(effect ? { effect } : {}),
    ...(hidden !== undefined ? { hidden } : {}),
    x: ox,
    y: oy,
    widthCells: Math.max(1, Math.min(map.config.widthCells - ox, Math.round(rawW))),
    heightCells: Math.max(1, Math.min(map.config.heightCells - oy, Math.round(rawH))),
    ...(color ? { color } : {}),
  }
  encounter.upsertMapObject(obj)
  if (map.fog.enabled && (obj.kind === "wall" || obj.kind === "door" || existing?.kind === "wall" || existing?.kind === "door")) {
    revealFogAroundParty(encounter, map.fog.visionRadiusFt ?? 30, options?.partyMembers)
  }
  const verb = existing ? (input.hidden === false && existing.hidden ? "Revealed" : "Updated") : "Placed"
  const line = `${verb} ${obj.label ? `${obj.label} (${obj.kind})` : obj.kind} at (${obj.x}, ${obj.y}) [${obj.widthCells}×${obj.heightCells}]`
  return { line, object: obj, objects: map.objects, version: encounter.version }
}

export interface FogUpdateInput {
  enabled?: boolean
  reveal?: { id?: string; x: number; y: number; w: number; h: number }
  revealPartyRadiusFt?: number
  removeId?: string
  clear?: boolean
  partyMembers?: string[]
}

/** Update fog-of-war state on the active battle map. */
export function updateEncounterFog(encounter: Encounter, input: FogUpdateInput) {
  const map = encounter.battleMap
  if (!map) throw new Error("No battle map is active for this encounter. Call encounter_generate_map first.")
  const actions: string[] = []
  if (input.clear) {
    encounter.clearFogReveals()
    actions.push("cleared reveals")
  }
  if (input.enabled !== undefined) {
    encounter.setFogEnabled(input.enabled)
    actions.push(input.enabled ? "fog enabled" : "fog disabled")
  }
  if (input.removeId) {
    if (!encounter.removeFogRect(input.removeId)) {
      throw new Error(`Fog region "${input.removeId}" not found.`)
    }
    actions.push(`hid region ${input.removeId}`)
  }
  if (input.reveal) {
    const rect = encounter.revealFogRect({
      id: input.reveal.id?.trim() || shortId("fog"),
      x: input.reveal.x,
      y: input.reveal.y,
      w: input.reveal.w,
      h: input.reveal.h,
    })
    actions.push(`revealed (${rect.x},${rect.y}) ${rect.w}×${rect.h}`)
  }
  if (input.revealPartyRadiusFt !== undefined) {
    const { anchorCount } = computePartyFogVisibility(encounter, input.revealPartyRadiusFt, input.partyMembers)
    revealFogAroundParty(encounter, input.revealPartyRadiusFt, input.partyMembers)
    actions.push(`revealed ${input.revealPartyRadiusFt} ft around ${anchorCount} party token(s)`)
  }
  const line = `Fog of war: ${actions.length ? actions.join("; ") : map.fog.enabled ? "enabled" : "disabled"}`
  return { line, fog: map.fog, version: encounter.version }
}

/* -- Tabletop-faithful enemy intel & player-facing Battle Map masking -- */

export type WoundState = "Healthy" | "Wounded" | "Bloodied" | "Critical" | "Down" | "Dead"

export function woundStateFromNumbers(hp: number, maxHp: number, isDead = false): WoundState {
  if (isDead) return "Dead"
  if (hp <= 0) return "Down"
  if (hp >= maxHp) return "Healthy"
  const ratio = maxHp > 0 ? hp / maxHp : 0
  if (ratio <= 0.25) return "Critical"
  if (ratio <= 0.5) return "Bloodied"
  return "Wounded"
}

export function combatantWoundState(c: Pick<Combatant, "hp" | "maxHp" | "isDead" | "conditions">): WoundState {
  return woundStateFromNumbers(c.hp, c.maxHp, isCombatantDead(c))
}

function pushUniqueCI(list: string[], value: string): boolean {
  const clean = value.trim()
  if (!clean) return false
  if (list.some(v => v.toLowerCase() === clean.toLowerCase())) return false
  list.push(clean)
  return true
}

function ensureIntel(c: Combatant): CombatantIntel {
  if (!c.intel) c.intel = {}
  return c.intel
}

function recordObservedAction(c: Combatant, actionName: string): boolean {
  const intel = ensureIntel(c)
  if (!intel.observedActions) intel.observedActions = []
  return pushUniqueCI(intel.observedActions, actionName)
}

function recordObservedDefense(c: Combatant, damageType: string, def: Defense): boolean {
  const clean = damageType.trim().toLowerCase()
  if (!clean) return false
  let changed = false
  if (def.immune) {
    const intel = ensureIntel(c)
    if (!intel.observedImmunities) intel.observedImmunities = []
    if (pushUniqueCI(intel.observedImmunities, clean)) changed = true
  } else if (def.resistant) {
    const intel = ensureIntel(c)
    if (!intel.observedResistances) intel.observedResistances = []
    if (pushUniqueCI(intel.observedResistances, clean)) changed = true
  } else if (def.vulnerable) {
    const intel = ensureIntel(c)
    if (!intel.observedVulnerabilities) intel.observedVulnerabilities = []
    if (pushUniqueCI(intel.observedVulnerabilities, clean)) changed = true
  }
  return changed
}

function recordObservedAcRoll(c: Combatant, effectiveTotal: number, hit: boolean): boolean {
  const intel = ensureIntel(c)
  let changed = false
  if (hit) {
    // A hit proves AC <= effectiveTotal (clamped to never dip below real AC due to transient cover/buff shifts)
    const upper = Math.max(c.ac, effectiveTotal)
    if (intel.knownAcMax === undefined || upper < intel.knownAcMax) {
      intel.knownAcMax = upper
      changed = true
    }
    if (intel.knownAcMin !== undefined && intel.knownAcMin > intel.knownAcMax) {
      intel.knownAcMin = undefined
      changed = true
    }
  } else {
    // A miss proves AC >= effectiveTotal + 1
    const lower = Math.min(c.ac, effectiveTotal + 1)
    if (intel.knownAcMin === undefined || lower > intel.knownAcMin) {
      intel.knownAcMin = lower
      changed = true
    }
    if (intel.knownAcMax !== undefined && intel.knownAcMin > intel.knownAcMax) {
      intel.knownAcMax = undefined
      changed = true
    }
  }
  return changed
}

function recordObservedMovement(c: Combatant, movementUsedFt: number): boolean {
  if (movementUsedFt <= 0) return false
  const intel = ensureIntel(c)
  if (intel.observedMaxMoveFt === undefined || movementUsedFt > intel.observedMaxMoveFt) {
    intel.observedMaxMoveFt = movementUsedFt
    return true
  }
  return false
}

export function formatKnownAc(c: Combatant): { acDisplay: string; exactAcKnown: boolean } {
  const intel = c.intel
  if (intel?.exactAcKnown) return { acDisplay: String(c.ac), exactAcKnown: true }
  const min = intel?.knownAcMin
  const max = intel?.knownAcMax
  if (min !== undefined && max !== undefined) {
    if (min >= max) return { acDisplay: String(c.ac), exactAcKnown: true }
    return { acDisplay: `${min}–${max}`, exactAcKnown: false }
  }
  if (min !== undefined) return { acDisplay: `${min}+`, exactAcKnown: false }
  if (max !== undefined) return { acDisplay: `≤${max}`, exactAcKnown: false }
  return { acDisplay: "?", exactAcKnown: false }
}

const MANUFACTURED_WEAPON_RE =
  /\b(club|greatclub|dagger|handaxe|javelin|hammer|mace|quarterstaff|staff|sickle|spear|crossbow|dart|shortbow|longbow|bow|sling|battleaxe|greataxe|axe|flail|glaive|greatsword|longsword|shortsword|sword|halberd|lance|maul|morningstar|pike|rapier|scimitar|trident|war\s*pick|pick|warhammer|whip|blowgun|net|knife|blade|pitchfork|scythe|harpoon|musket|pistol|rock|boulder|torch|cutlass|saber|sabre|falchion|katana|cudgel|rod)\b/i

function capitalizeWords(text: string): string {
  return text.trim().replace(/\b[a-z]/g, ch => ch.toUpperCase())
}

interface ObservableMonsterInfo {
  creatureType?: string
  visibleArmor: string[]
  visibleWeapons: string[]
  speedText?: string
}

function extractObservableMonsterInfo(monsterName?: string): ObservableMonsterInfo {
  if (!monsterName) return { visibleArmor: [], visibleWeapons: [] }
  try {
    const raw = findMonsterExact(monsterName) as {
      type?: string
      armor_class?: Array<{ type?: string; value?: number; desc?: string; armor?: Array<{ name: string }> }>
      speed?: Record<string, string | number>
      actions?: Array<{ name: string; desc?: string }>
    }
    const creatureType = raw.type ? capitalizeWords(raw.type) : undefined
    const visibleArmor: string[] = []
    const acEntry = raw.armor_class?.[0]
    if (acEntry) {
      if (acEntry.type === "armor") {
        if (Array.isArray(acEntry.armor) && acEntry.armor.length > 0) {
          for (const a of acEntry.armor) pushUniqueCI(visibleArmor, a.name)
        } else if (acEntry.desc) {
          pushUniqueCI(visibleArmor, capitalizeWords(acEntry.desc))
        }
      } else if (acEntry.type === "natural") {
        visibleArmor.push("Natural armor")
      } else if (acEntry.type === "dex" || acEntry.type === "spell") {
        // Do not spoil hidden Mage Armor unless it is visibly tracked as an active buff
        visibleArmor.push("Unarmored")
      }
    }
    const visibleWeapons: string[] = []
    for (const act of raw.actions ?? []) {
      if (typeof act.desc === "string" && /\bweapon attack:/i.test(act.desc) && MANUFACTURED_WEAPON_RE.test(act.name)) {
        pushUniqueCI(visibleWeapons, act.name)
      }
    }
    const speedText = raw.speed
      ? Object.entries(raw.speed)
          .map(([mode, val]) => `${mode} ${val}`)
          .join(", ")
      : undefined
    return { creatureType, visibleArmor, visibleWeapons, speedText }
  } catch {
    return { visibleArmor: [], visibleWeapons: [] }
  }
}

function extractPartyVisibleGear(name: string): { visibleArmor: string[]; visibleWeapons: string[] } {
  try {
    const char = loadOrThrow(name)
    const visibleArmor: string[] = []
    const visibleWeapons: string[] = []
    for (const item of char.inventory) {
      if (!item.equipped) continue
      if (item.slot === "armor" || item.slot === "shield") pushUniqueCI(visibleArmor, item.name)
      else if (item.slot === "weapon" || MANUFACTURED_WEAPON_RE.test(item.name)) pushUniqueCI(visibleWeapons, item.name)
    }
    return { visibleArmor, visibleWeapons }
  } catch {
    return { visibleArmor: [], visibleWeapons: [] }
  }
}

export interface RevealIntelInput {
  name: string
  exactAc?: boolean
  exactSpeed?: boolean
  defenses?: boolean
  traits?: boolean
  actions?: boolean
  visibleGear?: string[]
  note?: string
}

/** DM Study-action / lore-reveal helper: unlocks hidden enemy intel onto the player's Battle Map inspect tooltip. */
export function revealCombatantIntel(encounter: Encounter, input: RevealIntelInput) {
  const combatant = encounter.combatantNamed(input.name)
  const intel = ensureIntel(combatant)
  const block = statBlockFor(combatant)
  const savedSheet = !block && combatant.isPersistedCharacter ? (() => { try { return loadOrThrow(combatant.name) } catch { return undefined } })() : undefined
  const revealed: string[] = []

  if (input.exactAc) {
    intel.exactAcKnown = true
    revealed.push(`AC ${effectiveCombatantAC(combatant)}`)
  }
  if (input.exactSpeed) {
    intel.exactSpeedKnown = true
    revealed.push(`Speed ${block?.speed ?? `${combatant.speed ?? 30} ft.`}`)
  }
  if (input.defenses) {
    intel.defensesStudied = true
    if (block) {
      if (block.resistances.length) {
        intel.observedResistances ??= []
        for (const r of block.resistances) pushUniqueCI(intel.observedResistances, r)
      }
      if (block.immunities.length) {
        intel.observedImmunities ??= []
        for (const i of block.immunities) pushUniqueCI(intel.observedImmunities, i)
      }
      if (block.vulnerabilities.length) {
        intel.observedVulnerabilities ??= []
        for (const v of block.vulnerabilities) pushUniqueCI(intel.observedVulnerabilities, v)
      }
    } else if (savedSheet) {
      const sheetRes = savedSheet.resistances()
      if (sheetRes.length) {
        intel.observedResistances ??= []
        for (const r of sheetRes) pushUniqueCI(intel.observedResistances, r)
      }
    }
    const parts = [
      intel.observedVulnerabilities?.length ? `Vuln: ${intel.observedVulnerabilities.join(", ")}` : "",
      intel.observedResistances?.length ? `Res: ${intel.observedResistances.join(", ")}` : "",
      intel.observedImmunities?.length ? `Imm: ${intel.observedImmunities.join(", ")}` : "",
    ].filter(Boolean)
    revealed.push(parts.length ? parts.join("; ") : "No damage resistances/immunities")
  }
  if (input.traits) {
    intel.revealedTraits ??= []
    const allTraits = block
      ? [...block.specialAbilities, ...block.reactions]
      : savedSheet
        ? savedSheet.traits.map(t => t.name)
        : []
    for (const t of allTraits) pushUniqueCI(intel.revealedTraits, t)
    revealed.push(allTraits.length ? `Traits: ${allTraits.join(", ")}` : "No special traits")
  }
  if (input.actions) {
    if (block) {
      intel.observedActions ??= []
      for (const a of block.actions) pushUniqueCI(intel.observedActions, a.name)
      revealed.push(`Actions: ${block.actions.map(a => a.name).join(", ")}`)
    } else if (savedSheet) {
      const gear = extractPartyVisibleGear(savedSheet.name)
      const acts = [...gear.visibleWeapons, ...savedSheet.spells.map(s => s.name)]
      if (acts.length) {
        intel.observedActions ??= []
        for (const a of acts) pushUniqueCI(intel.observedActions, a)
        revealed.push(`Actions: ${acts.join(", ")}`)
      }
    }
  }
  if (input.visibleGear?.length) {
    intel.visibleGear ??= []
    for (const g of input.visibleGear) pushUniqueCI(intel.visibleGear, g)
    revealed.push(`Gear: ${input.visibleGear.join(", ")}`)
  }
  if (input.note?.trim()) {
    intel.notes ??= []
    pushUniqueCI(intel.notes, input.note.trim())
    revealed.push(`Note added`)
  }

  if (revealed.length > 0) encounter.version++
  return {
    line: `Intel revealed for ${combatant.name}: ${revealed.length ? revealed.join(" · ") : "no changes"}`,
    intel,
    version: encounter.version,
  }
}

export interface PlayerCombatantIntel {
  creatureType?: string
  visibleArmor: string[]
  visibleWeapons: string[]
  visibleGear: string[]
  acDisplay: string
  exactAcKnown: boolean
  observedMaxMoveFt?: number
  knownSpeed?: string
  observedActions: string[]
  observedResistances: string[]
  observedImmunities: string[]
  observedVulnerabilities: string[]
  revealedTraits: string[]
  defensesStudied?: boolean
  notes: string[]
}

/** Build the full UI payload for the MCP App (immersive tabletop enemy masking, observable gear & discovered intel, deterministic SVG, optional custom battle map image metadata, AoE hit lists, and fog-filtered trails & recent combat events). */
export function buildBattleMapAppPayload(
  encounter: Encounter,
  options: { recap?: Omit<EndedEncounterRecap, "snapshot">; partyMembers?: string[]; campaignName?: string } = {},
) {
  const map = encounter.battleMap
  const mapSvg = map ? renderBattleMapSvg(map.config) : null
  const bgFilename = map?.config.backgroundImage
  const bgHash = bgFilename && options.campaignName ? computeCampaignMapImageHash(options.campaignName, bgFilename) : null
  const backgroundImage = bgFilename
    ? {
        hasBackgroundImage: bgHash !== null,
        filename: bgFilename,
        imageHash: bgHash,
      }
    : { hasBackgroundImage: false, imageHash: null as string | null }
  const isParty = isPartySide(encounter, options.partyMembers)
  const fogActive = Boolean(map?.fog.enabled)
  const computedFog = fogActive && map ? computePartyFogVisibility(encounter, undefined, options.partyMembers) : null
  const isCellRevealed = (x: number, y: number): boolean => {
    if (!fogActive || !computedFog) return true
    return computedFog.activeCells.has(`${x},${y}`)
  }
  const isCellExplored = (x: number, y: number): boolean => {
    if (!fogActive || !computedFog) return true
    return computedFog.exploredCells.has(`${x},${y}`)
  }
  const isVisible = (c: Combatant | undefined): boolean => {
    if (!c) return false
    if (!fogActive || isParty(c) || !c.position) return true
    const span = tokenOccupiedSpan(normalizeTokenSize(c.sizeCategory))
    for (let dy = 0; dy < span; dy++) {
      for (let dx = 0; dx < span; dx++) {
        if (isCellRevealed(c.position.x + dx, c.position.y + dy)) return true
      }
    }
    return false
  }
  const visibleByName = new Map(encounter.combatants.map(c => [c.name, isVisible(c)]))
  const partyByName = new Map(encounter.combatants.map(c => [c.name, isParty(c)]))
  const aoeHits: Record<string, string[]> = {}
  if (map) {
    for (const aoe of map.aoes) {
      aoeHits[aoe.id] = combatantsInAoe(encounter.combatants, aoe, map.config.gridScale)
        .filter(c => visibleByName.get(c.name) ?? true)
        .map(c => c.name)
    }
  }

  // Build tabletop-faithful player-facing combatant objects:
  // - Party members retain exact HP, AC, speed, and full turn economy.
  // - Enemies mask exact HP to qualitative wound states and mask AC until deduced/studied,
  //   while surfacing observable sight-line info (size, type, worn armor, carried weapons)
  //   and combat-discovered intel (witnessed attacks, observed resistances, Study notes).
  const playerCombatants = encounter.combatants.map(c => {
    const party = partyByName.get(c.name) ?? false
    const vis = visibleByName.get(c.name) ?? true
    const woundState = combatantWoundState(c)
    if (party) {
      const gear = c.isPersistedCharacter ? extractPartyVisibleGear(c.name) : { visibleArmor: [], visibleWeapons: [] }
      const effectivePartyAc = effectiveCombatantAC(c)
      const playerIntel: PlayerCombatantIntel = {
        visibleArmor: gear.visibleArmor,
        visibleWeapons: gear.visibleWeapons,
        visibleGear: c.intel?.visibleGear ?? [],
        acDisplay: String(effectivePartyAc),
        exactAcKnown: true,
        knownSpeed: c.speed !== undefined ? `${c.speed} ft.` : undefined,
        observedActions: [],
        observedResistances: [],
        observedImmunities: [],
        observedVulnerabilities: [],
        revealedTraits: [],
        notes: [],
      }
      return {
        ...c,
        ac: effectivePartyAc,
        isParty: true,
        isDown: c.hp <= 0 || isCombatantDead(c),
        woundState,
        acDisplay: String(effectivePartyAc),
        exactAcKnown: true,
        playerIntel,
      }
    }

    const obs: ObservableMonsterInfo = !vis
      ? { visibleArmor: [], visibleWeapons: [] }
      : c.monsterName
        ? extractObservableMonsterInfo(c.monsterName)
        : c.isPersistedCharacter
          ? { creatureType: "Humanoid", ...extractPartyVisibleGear(c.name) }
          : { visibleArmor: [], visibleWeapons: [] }
    const { acDisplay, exactAcKnown } = formatKnownAc(c)
    const effectiveAc = effectiveCombatantAC(c)
    const intel = c.intel ?? {}
    const safeTurnState: TurnState | undefined = c.turnState
      ? {
          actionUsed: c.turnState.actionUsed,
          bonusUsed: c.turnState.bonusUsed,
          reactionUsed: c.turnState.reactionUsed,
          slotUsed: c.turnState.slotUsed,
          movementUsedFt: c.turnState.movementUsedFt,
          actionName: c.turnState.actionName,
        }
      : undefined

    const playerIntel: PlayerCombatantIntel = {
      ...(vis && obs.creatureType ? { creatureType: obs.creatureType } : {}),
      visibleArmor: obs.visibleArmor,
      visibleWeapons: obs.visibleWeapons,
      visibleGear: vis ? (intel.visibleGear ?? []) : [],
      acDisplay: exactAcKnown ? String(effectiveAc) : acDisplay,
      exactAcKnown,
      ...(intel.observedMaxMoveFt !== undefined ? { observedMaxMoveFt: intel.observedMaxMoveFt } : {}),
      ...(intel.exactSpeedKnown ? { knownSpeed: obs.speedText ?? `${c.speed ?? 30} ft.` } : {}),
      observedActions: intel.observedActions ?? [],
      observedResistances: intel.observedResistances ?? [],
      observedImmunities: intel.observedImmunities ?? [],
      observedVulnerabilities: intel.observedVulnerabilities ?? [],
      revealedTraits: intel.revealedTraits ?? [],
      ...(intel.defensesStudied ? { defensesStudied: true } : {}),
      notes: intel.notes ?? [],
    }

    const safeEnemyConditions = vis
      ? (c.conditions ?? []).map(cond =>
          cond.note
            ? { ...cond, note: cond.note.replace(/\b\d+\s*\/\s*\d+\s*hp\b/gi, "HP hidden") }
            : cond,
        )
      : []

    return {
      name: c.name,
      initiative: c.initiative,
      isPersistedCharacter: false,
      isParty: false,
      team: c.team,
      conditions: safeEnemyConditions,
      ...(vis ? { zone: c.zone } : {}),
      sizeCategory: vis ? c.sizeCategory : undefined,
      isDead: vis ? isCombatantDead(c) : false,
      isDown: vis ? c.hp <= 0 || isCombatantDead(c) : false,
      woundState: vis ? woundState : "Unseen",
      acDisplay: exactAcKnown ? String(effectiveAc) : acDisplay,
      exactAcKnown,
      ...(exactAcKnown ? { ac: effectiveAc } : {}),
      ...(intel.exactSpeedKnown && c.speed !== undefined ? { speed: c.speed } : {}),
      ...(vis && c.tempHp ? { tempHp: c.tempHp, ...(c.tempHpSource ? { tempHpSource: c.tempHpSource } : {}) } : {}),
      ...(vis && c.concentratingOn ? { concentratingOn: c.concentratingOn } : {}),
      ...(c.looted ? { looted: true } : {}),
      ...(vis && safeTurnState ? { turnState: safeTurnState } : {}),
      ...(vis && c.position ? { position: c.position } : {}),
      ...(!vis && fogActive ? { hiddenInFog: true } : {}),
      playerIntel,
    }
  })

  const playerByName = new Map(playerCombatants.map(c => [c.name, c]))

  // Fog-safe movement trails: omit hidden foes and trim unrevealed leading cells
  const lastMoves: Record<string, MovementTrail> = {}
  for (const [name, trail] of Object.entries(encounter.lastMoves ?? {})) {
    if (!visibleByName.get(name)) continue
    const c = encounter.combatants.find(x => x.name === name)
    if (!c) continue
    const pts = fogActive && !isParty(c)
      ? trail.points.filter(pt => isCellRevealed(pt.x, pt.y))
      : trail.points
    if (pts.length >= 2) {
      lastMoves[name] = { ...trail, points: pts }
    }
  }

  const hiddenEnemySet = new Set(
    fogActive ? encounter.combatants.filter(c => !(visibleByName.get(c.name) ?? true)).map(c => c.name) : [],
  )
  const allNamesLongestFirst = encounter.combatants.map(c => c.name).sort((a, b) => b.length - a.length)
  const scrubHiddenNamesInText = (text: string, onlyNames?: ReadonlySet<string>): string => {
    const targets = onlyNames ?? hiddenEnemySet
    if (targets.size === 0 || allNamesLongestFirst.length === 0) return text
    const pattern = allNamesLongestFirst.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
    return text.replace(new RegExp(`(?<!\\w)(?:${pattern})(?!\\w)`, "g"), match => (targets.has(match) ? "unseen foe" : match))
  }

  // Mask enemy exact HP fractions like "(6/11)" or "→ 0/7" -> "(Wounded)"/"→ Down" and scrub hidden fog-enemy names in recent event summaries
  const maskEnemyEventSummary = (ev: CombatEvent): string => {
    let summary = ev.summary
    if (hiddenEnemySet.size > 0 && ev.kind === "spell") {
      summary = scrubHiddenNamesInText(summary)
    }
    const targetIsEnemy = ev.target ? !(partyByName.get(ev.target) ?? false) : !(partyByName.get(ev.actor) ?? false)
    if (!targetIsEnemy) return summary
    return summary
      .replace(/\((\d+)\/(\d+)\)/g, (_match, cur, max) => `(${woundStateFromNumbers(Number(cur), Number(max))})`)
      .replace(/→\s*(\d+)\/(\d+)/g, (_match, cur, max) => `→ ${woundStateFromNumbers(Number(cur), Number(max))}`)
  }

  // Fog-safe recent events: hide hidden-enemy moves, mask unseen attackers targeting visible/party heroes, mask enemy exact HP
  const recentEvents: CombatEvent[] = []
  for (const ev of encounter.recentEvents ?? []) {
    const actorVis = visibleByName.get(ev.actor) ?? true
    const targetVis = ev.target ? (visibleByName.get(ev.target) ?? true) : false
    if (ev.kind === "move") {
      if (actorVis) recentEvents.push(ev)
      continue
    }
    if (actorVis) {
      if (ev.target && !targetVis && fogActive) {
        const scrubbed = scrubHiddenNamesInText(maskEnemyEventSummary(ev), new Set([ev.target]))
        recentEvents.push({ ...ev, target: "Unseen foe", summary: scrubbed })
      } else {
        recentEvents.push({ ...ev, summary: maskEnemyEventSummary(ev) })
      }
    } else if (targetVis) {
      const scrubbed = fogActive
        ? scrubHiddenNamesInText(maskEnemyEventSummary(ev), new Set([ev.actor]))
        : maskEnemyEventSummary(ev)
      recentEvents.push({ ...ev, actor: "Unseen foe", summary: scrubbed })
    }
  }

  const baseView = encounterView(encounter)
  const { menacePoints: _mp, menaceStep: _ms, battleMap: rawBattleMap, ...safeBaseView } = baseView
  const isObjectFogVisible = (o: MapObject): boolean => {
    if (!fogActive || !computedFog) return true
    const w = o.widthCells || 1
    const h = o.heightCells || 1
    const check = o.kind === "trap" ? isCellRevealed : isCellExplored
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) {
        if (check(o.x + dx, o.y + dy)) return true
      }
    }
    return false
  }
  // Scrub hidden map objects (e.g. undiscovered traps) and unexplored fog features server-side so they never reach the player UI payload.
  const safeBattleMap = rawBattleMap
    ? {
        ...rawBattleMap,
        objects: rawBattleMap.objects
          .filter(o => !o.hidden && isObjectFogVisible(o))
          .map(o => (o.kind === "trap" && o.hidden !== false ? { ...o, effect: undefined } : o)),
      }
    : undefined
  const sanitizedCurrent =
    playerByName.get(baseView.currentTurn.name) ?? playerCombatants[encounter.turnIndex % playerCombatants.length]
  const sanitizedUpcoming = baseView.upcoming.map(u => {
    const entry = playerByName.get(u.combatant.name)
    return {
      ...u,
      combatant: entry ? { ...entry, turnState: undefined } : u.combatant,
    }
  })

  const fogView =
    fogActive && computedFog
      ? {
          enabled: true,
          active: computedFog.activeRects,
          explored: computedFog.exploredRects,
          visionRadiusFt: computedFog.radiusFt,
        }
      : { enabled: false, active: [] as FogRect[], explored: [] as FogRect[] }

  return {
    encounter: {
      ...safeBaseView,
      ...(safeBattleMap ? { battleMap: safeBattleMap } : {}),
      combatants: playerCombatants,
      currentTurn: sanitizedCurrent,
      upcoming: sanitizedUpcoming,
      lastMoves,
      recentEvents,
      ...(options.recap ? { isRecap: true, recapMeta: options.recap } : { isRecap: false }),
    },
    mapSvg,
    backgroundImage,
    aoeHits,
    fogView,
  }
}
