/** A stateful record of a single, ongoing campaign's narrative state. No MCP/transport imports. */

import { DEFAULT_CHAOS } from "./dice.js"
import { CAMPAIGN_TONES, type CampaignTone } from "./campaignTone.js"
import {
  advanceWorldClock as advanceCalendarClock,
  normalizeWorldClock,
  setWorldClock as setCalendarClock,
  worldClockView,
  type AdvanceWorldClockInput,
  type AdvanceWorldClockResult,
  type SetWorldClockInput,
  type WorldClock,
} from "./calendar.js"
import { normalizeAtlas, type CampaignAtlas } from "./atlas.js"
import { expireCampaignEffectsOnRest, normalizeCampaignEffects, type CampaignEffect } from "./boonsBanesFate.js"
import { normalizeFactions, renownRank, type FactionStanding } from "./downtime.js"
import { type EncounterClock, type Tempo, encounterClockView, newClock, normalizeClock } from "./encounterClock.js"
import { fuzzyMatch } from "./fuzzyMatch.js"
import { normalizeDiscoveredClues, type DiscoveredClue } from "./investigation.js"
import { normalizeSettlementProfile, type SettlementProfile } from "./settlements.js"
import { normalizeSkillChallenge, type SkillChallengeState } from "./skillChallenge.js"
import { slugifyName } from "./slug.js"
import { splitTopics } from "./topics.js"

export interface Quest {
  name: string
  status: "active" | "completed" | "failed"
  notes: string
  /**
   * Ordered stages describing how this quest's threat escalates if left unchecked -- for a
   * BBEG-driven quest, the same list `loadCampaignSeed` already bakes into `notes` as static text
   * (see campaignSeed.ts), carried here too so live progress through it can actually be tracked.
   * Optional -- most quests have no escalation arc.
   */
  escalationStages?: string[]
  /** Who drives this threat (a villain, or the lieutenant who inherited the plan), so what follows their fall can name them. */
  villain?: string
  /** 1-indexed position in `escalationStages` the campaign has actually reached. Meaningless without `escalationStages`; `updateQuest` rejects a value outside that array's range. */
  escalationStage?: number
  /** Something about this quest draws trouble (a MacGuffin's pull): while it's active, encounter_check fights come more often. */
  pull?: string
  /** A progress track (Ironsworn-style): the quest can end decisively (completed or failed) only once `marked` reaches `needed`. */
  progress?: { marked: number; needed: number }
  /** What kind of threat this is: whose fall (or win) decides what follows it. Older saves infer it from `progress`/`villain`. */
  kind?: "villain" | "mcguffin" | "aftermath"
  /** The party levels the threat is written for (the seed's, or from the villain's CR); nothing waits on it. */
  levelRange?: [number, number]
  /** The threat has had its climax: later story threads pass it by. */
  climaxed?: boolean
  /** When a story thread last moved it (a counter across the campaign's quests), so threats take turns. */
  lastAdvanced?: number
  /** Signs results given for the current stage (threats.ts stops foreshadowing after two); reset when the stage moves. */
  signsShown?: number
  /** A parent threat quest's name: the two share one turn in the thread rotation. */
  partOf?: string
  /** The encounter check (the clock's `checks`) at which a story thread last moved it, for threats.ts's spacing. */
  movedAtCheck?: number
  /** A story thread moved it this session (cleared by close_session): one stage per session. */
  movedThisSession?: boolean
  /** The server paid the party XP for completing it (party.ts's questXP), so it never pays twice. */
  xpPaid?: boolean
  /** The lowest escalation stage the party was paid for pushing it back to: only a new low pays again. */
  lowestStagePaid?: number
}

export interface NPC {
  name: string
  description: string
  disposition: string
  lastSeen?: string
  /** An SRD monster index (see srd.ts), carried over if this NPC came from lore.ts. */
  statBlock?: string
  /**
   * Present if this NPC is a vendor. Stock is infinite/always-available -- buying via buy_item
   * never decrements this list, matching how NPCs elsewhere in this codebase are reusable
   * templates rather than tracking a depleting resource.
   */
  shop?: { itemName: string; price: number }[]
  /** What this NPC wants, so they can push back on the party instead of agreeing to everything. */
  motive?: string
  /** Optional DM-only notes (social DCs, persuasion levers, secret traits/mechanics). Stripped from all player-facing views and atlas payloads. */
  dmNotes?: string
  /** Whether the party has learned this NPC's proper name in play. Omitted/true = known; false = DM-only until introduced. */
  nameKnown?: boolean
  /** Observable handle shown in briefs and player-facing UI before `nameKnown` is true (e.g. "Young woman with a birch broom"). */
  alias?: string
  /** Whether the party has encountered this NPC yet. Omitted/true = visible on player atlas when lastSeen matches; false = DM-only until met. */
  met?: boolean
}

export interface Location {
  name: string
  description: string
  notes?: string
  /** What wanders here, for encounter_check/roll_encounter without a type: SRD monster types, or "monster:<exact SRD name>" for a story creature. */
  wanderers?: string[]
  /** Optional procedural settlement metadata (size, lawfulness, disorderMod, districts). */
  settlement?: SettlementProfile
}

export interface LogEntry {
  /** Set by addLogEntry itself -- never caller-supplied, so log ordering stays trustworthy. */
  timestamp: string
  text: string
}

/** A truth the DM has decided but the party hasn't discovered -- revealed once they do. */
export interface Secret {
  text: string
  revealed: boolean
}

/** Session-zero answers: how dark and lethal the game runs, plus hard limits. */
export interface LinesAndVeils {
  /** Content that never appears, in the player's words (anything not on the topic list). */
  lines: string[]
  /** Content that can happen, but off-screen, in the player's words. */
  veils: string[]
  /** Lines from lore/content-topics.json: rows tagged with one are never rolled (topics.ts). */
  lineTopics?: string[]
  /** Veils from the topic list: rows tagged with one are rolled offscreen. */
  veilTopics?: string[]
}

/** Narrative continuity notes preserved across sessions/conversations so voice, relationships, and micro-scene details stay crisp. */
export interface CampaignContinuity {
  /** Exact immediate scene anchor: spot, time of day, hidden gear, active constraints. */
  sceneAnchor?: string
  /** Character/NPC speech & voice quirks keyed by name (merged across checkpoints; empty string deletes). */
  voiceNotes?: Record<string, string>
  /** Party & NPC relationship dynamics keyed by pair/label, e.g. "Kai <-> Milo" (merged across checkpoints; empty string deletes). */
  relationships?: Record<string, string>
  /** Informal promises, debts, standing orders, and running threads not tracked as formal quests. */
  openPromises?: string[]
}

export interface CloseSessionOptions {
  sceneAnchor?: string
  voiceNotes?: Record<string, string>
  relationships?: Record<string, string>
  openPromises?: string[]
  chaosDelta?: -1 | 1
}

/** DM-only pointer to a converted published adventure module (stripped from player-facing views and UIs). */
export interface CampaignModule {
  /** Absolute or workspace path to the adventure Markdown/module file. */
  sourcePath?: string
  /** Current chapter, part, or room key in the adventure. */
  currentScene?: string
  /** Intended level range for this adventure module, e.g. [1, 2]. */
  recommendedLevels?: [number, number]
  /** Optional DM-only conversion, scaling, or bridge notes. */
  notes?: string
}

/** Optional solo / small-party house rules (all opt-in, off by default; supports 1-PC, PC+1, PC+2, or full parties). */
export interface SoloRules {
  /** Take maximum hit die value on level-up instead of average/rolled. */
  maxHpPerLevel?: boolean
  /** Allow spending up to half hit dice as an action once per short/long rest (DMG Healing Surges). */
  healingSurges?: boolean
  /** Heroic reroll/nudge tokens granted per session (0 or omitted = disabled). */
  benniesPerSession?: number
  /** Cap single-hit damage against PCs to this percent of maxHP (e.g. 50 = at most 50% maxHP per blow). */
  damageCapPercent?: number
}

export interface CampaignOptions {
  name: string
  /** Defaults to "". The one thing worth reading first when picking a session back up. */
  currentSummary?: string
  quests?: Quest[]
  npcs?: NPC[]
  locations?: Location[]
  log?: LogEntry[]
  /** Names of Characters (see character.ts) traveling as the party -- companions get a `persona` set. Defaults to []. */
  partyMembers?: string[]
  /** The player's session-zero answer on darkness and lethality, verbatim. Unset until asked. */
  stakes?: string
  linesAndVeils?: LinesAndVeils
  /** The DM's recap of the last session, written by close_session -- the "previously on" for the next. */
  lastSessionRecap?: string
  /** Defaults to []. */
  secrets?: Secret[]
  /** Oracle chaos, 1-9: the percent chance an oracle roll also triggers a random event. Unset means DEFAULT_CHAOS. */
  chaos?: number
  /** encounter_check's memory: tempo, danger counter, lull, recent monster types. Unset until first used. */
  encounterClock?: EncounterClock
  /** The seed's tone, so a successor threat fits the campaign. Older saves read it from the premise log line. */
  tone?: CampaignTone
  /** What wanders the campaign's lands when neither a type nor the location says otherwise (see Location.wanderers). */
  wanderers?: string[]
  /** The chance (0-1) a new arc gets a MacGuffin (mcguffin.ts's rollArcMcGuffin). Unset means DEFAULT_MCGUFFIN_CHANCE. */
  mcguffinChance?: number
  /** Narrative continuity memory (scene anchor, voice notes, relationships, open promises) shown in campaignBrief. */
  continuity?: CampaignContinuity
  /** Campaign setting / region, e.g. "Forgotten Realms — Sword Coast". Shown in campaignBrief when set. */
  setting?: string
  /** In-game Forgotten Realms Calendar of Harptos clock (year, dayOfYear, hour, minute, weather). */
  worldClock?: WorldClock
  /** Exploration pointcrawl atlas: nested maps, pins, routes, custom map art refs, and party position. */
  atlas?: CampaignAtlas
  /** Opt-in daily background Fate Rolls & Life Events (default false). */
  fateRollsEnabled?: boolean
  /** Opt-in solo / small-party survival house rules (off by default). */
  soloRules?: SoloRules
  /** Investigation Clue Points earned from real discoveries and spent on leads or enemy tells. */
  cluePoints?: number
  /** Recorded investigation clues linked to active mysteries/quests. */
  discoveredClues?: DiscoveredClue[]
  /** Active or recently completed extended group skill challenge. */
  activeSkillChallenge?: SkillChallengeState
  /** Active temporary/charged/quest-long Boons and Banes affecting the party or a hero. */
  activeEffects?: CampaignEffect[]
  /** Tracked faction and settlement renown standings. */
  factions?: FactionStanding[]
  /** Optional DM-only pointer to a pre-written adventure module (source file, current scene, level range, notes). */
  module?: CampaignModule
}

/** A threat's pieces as they join a campaign: its villain and allies, places, quest (with escalation stages) and secrets. */
export interface CampaignArc {
  npcs: NPC[]
  locations: Location[]
  quest: Quest
  secrets: string[]
}

/** Index of the record named `name`: exact first, else ignoring case and spacing ("grash  ironjaw" finds "Grash Ironjaw"). */
function indexNamed(list: { name: string }[], name: string): number {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ")
  const exact = list.findIndex(r => r.name === name)
  return exact !== -1 ? exact : list.findIndex(r => norm(r.name) === norm(name))
}

/** An upsert's "not found, and too little to create it" error, naming the closest existing entry. */
function missing(kind: string, name: string, names: string[], needs: string): Error {
  const near = fuzzyMatch(name, names)
  return new Error(`${kind} "${name}" not found${near ? ` (did you mean "${near}"?)` : ""}. Creating it needs ${needs}.`)
}

const definedOnly = <T extends object>(fields: T): Partial<T> =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<T>

export class Campaign {
  name: string
  currentSummary: string
  quests: Quest[]
  npcs: NPC[]
  locations: Location[]
  log: LogEntry[]
  partyMembers: string[]
  stakes?: string
  linesAndVeils?: LinesAndVeils
  lastSessionRecap?: string
  secrets: Secret[]
  chaos?: number
  encounterClock?: EncounterClock
  tone?: CampaignTone
  wanderers?: string[]
  mcguffinChance?: number
  continuity?: CampaignContinuity
  setting?: string
  worldClock?: WorldClock
  atlas?: CampaignAtlas
  fateRollsEnabled?: boolean
  soloRules?: SoloRules
  cluePoints: number
  discoveredClues: DiscoveredClue[]
  activeSkillChallenge?: SkillChallengeState
  activeEffects: CampaignEffect[]
  factions: FactionStanding[]
  module?: CampaignModule

  constructor(options: CampaignOptions) {
    if (options.name.trim() === "") {
      throw new Error("Campaign name can't be empty.")
    }

    this.name = options.name
    this.currentSummary = options.currentSummary ?? ""
    // Saves from before Quest.kind: a progress track is a MacGuffin's, a named villain drives a villain's quest.
    this.quests = (options.quests ?? []).map(q => {
      let next = q.kind || !(q.progress || q.villain) ? q : { ...q, kind: q.progress ? ("mcguffin" as const) : ("villain" as const) }
      if (next.escalationStage !== undefined) {
        const count = next.escalationStages?.length ?? 0
        if (count === 0 || !Number.isFinite(next.escalationStage)) {
          const { escalationStage: _drop, ...rest } = next
          next = rest
        } else {
          const clamped = Math.min(count, Math.max(1, Math.round(next.escalationStage)))
          if (clamped !== next.escalationStage) next = { ...next, escalationStage: clamped }
        }
      }
      return next
    })
    this.npcs = options.npcs ?? []
    this.locations = (options.locations ?? []).map(l => {
      const settlement = normalizeSettlementProfile(l.settlement)
      return {
        ...l,
        ...(l.wanderers !== undefined ? { wanderers: wandererList(l.wanderers) } : {}),
        ...(settlement ? { settlement } : {}),
      }
    })
    this.log = options.log ?? []
    this.partyMembers = options.partyMembers ?? []
    this.stakes = options.stakes
    this.linesAndVeils = normalizeLinesAndVeils(options.linesAndVeils)
    this.lastSessionRecap = options.lastSessionRecap
    this.secrets = options.secrets ?? []
    // Clamp rather than throw, so a hand-edited save still loads.
    this.chaos = typeof options.chaos === "number" && Number.isFinite(options.chaos) ? Math.min(9, Math.max(1, Math.round(options.chaos))) : undefined
    this.encounterClock = normalizeClock(options.encounterClock)
    this.tone = options.tone ?? toneFromPremise(this.log)
    if (options.wanderers !== undefined) this.wanderers = wandererList(options.wanderers)
    // Clamp rather than throw, so a hand-edited save still loads.
    if (typeof options.mcguffinChance === "number" && Number.isFinite(options.mcguffinChance)) this.mcguffinChance = Math.min(1, Math.max(0, options.mcguffinChance))
    this.continuity = normalizeContinuity(options.continuity)
    if (typeof options.setting === "string" && options.setting.trim()) this.setting = options.setting.trim()
    this.worldClock = normalizeWorldClock(options.worldClock)
    this.atlas = normalizeAtlas(options.atlas)
    if (options.fateRollsEnabled === true) this.fateRollsEnabled = true
    this.soloRules = normalizeSoloRules(options.soloRules)
    this.module = normalizeModule(options.module)
    this.cluePoints =
      typeof options.cluePoints === "number" && Number.isFinite(options.cluePoints) && options.cluePoints > 0
        ? Math.round(options.cluePoints)
        : 0
    this.discoveredClues = normalizeDiscoveredClues(options.discoveredClues) ?? []
    this.activeSkillChallenge = normalizeSkillChallenge(options.activeSkillChallenge)
    this.activeEffects = normalizeCampaignEffects(options.activeEffects) ?? []
    this.factions = normalizeFactions(options.factions) ?? []
  }

  /** Creates or updates a faction's renown standing (accepts either relative delta or absolute renown). */
  upsertFaction(name: string, options: { delta?: number; renown?: number; notes?: string } = {}): FactionStanding {
    const clean = name.trim()
    if (!clean) throw new Error("Faction name can't be empty.")
    if (options.renown !== undefined && !Number.isFinite(options.renown)) {
      throw new Error(`Faction renown must be a finite number, got ${options.renown}.`)
    }
    if (options.delta !== undefined && !Number.isFinite(options.delta)) {
      throw new Error(`Faction renown delta must be a finite number, got ${options.delta}.`)
    }
    const idx = indexNamed(this.factions, clean)
    const existing = idx >= 0 ? this.factions[idx] : undefined
    const nextRenown =
      options.renown !== undefined
        ? Math.round(options.renown)
        : (existing?.renown ?? 0) + Math.round(options.delta ?? 0)
    const updated: FactionStanding = {
      name: existing?.name ?? clean,
      renown: nextRenown,
      rank: renownRank(nextRenown),
      ...(options.notes !== undefined
        ? (options.notes.trim() ? { notes: options.notes.trim() } : {})
        : existing?.notes
          ? { notes: existing.notes }
          : {}),
    }
    if (idx >= 0) this.factions[idx] = updated
    else this.factions.push(updated)
    return updated
  }

  /** Records a discovered clue and awards Clue Points (default +1). */
  awardClue(text: string, quest?: string, points = 1): DiscoveredClue {
    const clean = text.trim()
    if (!clean) throw new Error("Clue text can't be empty.")
    if (!Number.isFinite(points) || points < 0) {
      throw new Error(`Clue points must be a non-negative finite number, got ${points}.`)
    }
    const delta = Math.max(0, Math.round(points))
    this.cluePoints += delta
    let maxNum = this.discoveredClues.length
    for (const c of this.discoveredClues) {
      const m = /^clue_(\d+)$/.exec(c.id)
      if (m) maxNum = Math.max(maxNum, Number(m[1]))
    }
    const clue: DiscoveredClue = {
      id: `clue_${maxNum + 1}`,
      text: clean,
      ...(quest?.trim() ? { quest: quest.trim() } : {}),
      addedAt: new Date().toISOString(),
    }
    this.discoveredClues.push(clue)
    return clue
  }

  /** Spends Clue Points (throws if insufficient). */
  spendCluePoints(cost: number): number {
    if (!Number.isFinite(cost) || cost < 1) {
      throw new Error(`Clue point cost must be a finite number >= 1, got ${cost}.`)
    }
    const spend = Math.max(1, Math.round(cost))
    if (this.cluePoints < spend) {
      throw new Error(`Not enough Clue Points: need ${spend}, have ${this.cluePoints}.`)
    }
    this.cluePoints -= spend
    return this.cluePoints
  }

  /** Attaches an active Boon or Bane to the campaign. */
  addEffect(effect: CampaignEffect): CampaignEffect {
    this.activeEffects.push(effect)
    return effect
  }

  /** Spends one charge (removing when 0) or removes a tracked Boon/Bane by id or name. */
  clearOrSpendEffect(idOrName: string, spendCharge = false): { removed: boolean; effect: CampaignEffect } {
    const key = idOrName.trim().toLowerCase()
    let idx = this.activeEffects.findIndex(e => e.id.toLowerCase() === key)
    if (idx === -1) idx = this.activeEffects.findIndex(e => e.name.toLowerCase() === key)
    if (idx === -1) {
      throw new Error(`Active Boon/Bane "${idOrName}" not found.`)
    }
    const target = this.activeEffects[idx]
    if (spendCharge && target.duration === "charges" && (target.chargesLeft ?? 1) > 1) {
      target.chargesLeft = (target.chargesLeft ?? 1) - 1
      return { removed: false, effect: target }
    }
    this.activeEffects.splice(idx, 1)
    return { removed: true, effect: target }
  }

  /** Expires short_rest / long_rest Boons & Banes when the party or a hero rests. */
  expireEffectsOnRest(
    rest: "short" | "long",
    options?: { targets?: string[]; includeParty?: boolean },
  ): CampaignEffect[] {
    const { remaining, expired } = expireCampaignEffectsOnRest(this.activeEffects, rest, options)
    this.activeEffects = remaining
    return expired
  }

  /** Enables or disables opt-in daily Fate Rolls & Life Events. */
  setFateRollsEnabled(enabled: boolean): void {
    this.fateRollsEnabled = enabled ? true : undefined
  }

  /** Updates opt-in solo / small-party house rules (omitted keys keep their value; pass all false/0 to clear). */
  setSoloRules(updates: SoloRules): void {
    const merged: SoloRules = { ...(this.soloRules ?? {}), ...definedOnly(updates) }
    this.soloRules = normalizeSoloRules(merged)
  }

  /** Sets or clears the campaign's setting/region label (e.g. "Forgotten Realms — Sword Coast"). */
  setSetting(setting: string): void {
    const trimmed = setting.trim()
    this.setting = trimmed || undefined
  }

  /** Sets, merges, or clears DM-only published adventure module metadata (empty string clears a field; null clears all). */
  setModule(updates: Partial<CampaignModule> | null): void {
    if (updates === null) {
      this.module = undefined
      return
    }
    const merged: CampaignModule = { ...(this.module ?? {}) }
    if (updates.sourcePath !== undefined) {
      const s = updates.sourcePath.trim()
      if (s) merged.sourcePath = s
      else delete merged.sourcePath
    }
    if (updates.currentScene !== undefined) {
      const s = updates.currentScene.trim()
      if (s) merged.currentScene = s
      else delete merged.currentScene
    }
    if (updates.recommendedLevels !== undefined) {
      merged.recommendedLevels = updates.recommendedLevels
    }
    if (updates.notes !== undefined) {
      const s = updates.notes.trim()
      if (s) merged.notes = s
      else delete merged.notes
    }
    this.module = normalizeModule(merged)
  }

  /** Initializes or updates the campaign's Calendar of Harptos world clock. */
  setWorldClock(input: SetWorldClockInput): WorldClock {
    this.worldClock = setCalendarClock(this.worldClock, input)
    return this.worldClock
  }

  /** Advances the campaign's Calendar of Harptos world clock; throws if not initialized yet. */
  advanceWorldClock(input: AdvanceWorldClockInput): AdvanceWorldClockResult {
    if (!this.worldClock) {
      throw new Error("Campaign time isn't set yet. Initialize it with set_time (Calendar of Harptos) first.")
    }
    const result = advanceCalendarClock(this.worldClock, input)
    this.worldClock = result.clock
    return result
  }

  /** Sets the chance a new arc gets a MacGuffin, 0 to 1. */
  setMcGuffinChance(chance: number): void {
    if (!Number.isFinite(chance) || chance < 0 || chance > 1) throw new Error(`mcguffinChance must be from 0 to 1, got ${chance}.`)
    this.mcguffinChance = chance
  }

  /** Adds a new threat mid-campaign; an NPC or location already in the record is kept as it is. */
  addArc(arc: CampaignArc): void {
    // Add the quest first so a duplicate quest name throws before mutating NPCs, locations, or secrets.
    this.addQuest(arc.quest)
    for (const npc of arc.npcs) if (indexNamed(this.npcs, npc.name) === -1) this.npcs.push(npc)
    for (const location of arc.locations) if (indexNamed(this.locations, location.name) === -1) this.locations.push(location)
    for (const text of arc.secrets) this.addSecret(text)
  }

  /** Changes the encounter tempo, keeping the danger counter, and logs it. Returns the previous tempo. */
  setTempo(tempo: Tempo): Tempo {
    const clock = this.encounterClock ?? newClock()
    const previous = clock.tempo
    this.encounterClock = { ...clock, tempo }
    if (previous !== tempo) this.addLogEntry(`Encounter tempo: ${previous} → ${tempo}`)
    return previous
  }

  /** Sets oracle chaos: 1 (calm, rare random events) to 9 (spiralling, frequent ones). */
  setChaos(chaos: number): void {
    if (!Number.isInteger(chaos) || chaos < 1 || chaos > 9) {
      throw new Error(`Chaos must be a whole number from 1 to 9, got ${chaos}.`)
    }
    this.chaos = chaos
  }

  /** Records session-zero answers; omitted parts keep their current value. Entries naming a content topic (id or label) are kept as topics. */
  setStakes(updates: { stakes?: string; lines?: string[]; veils?: string[] }): void {
    if (updates.stakes !== undefined) this.stakes = updates.stakes
    if (updates.lines === undefined && updates.veils === undefined) return
    const current = this.linesAndVeils ?? { lines: [], veils: [] }
    const lines = updates.lines ? splitTopics(updates.lines) : { free: current.lines, topics: current.lineTopics ?? [] }
    const veils = updates.veils ? splitTopics(updates.veils) : { free: current.veils, topics: current.veilTopics ?? [] }
    this.linesAndVeils = {
      lines: lines.free,
      veils: veils.free,
      ...(lines.topics.length ? { lineTopics: lines.topics } : {}),
      ...(veils.topics.length ? { veilTopics: veils.topics } : {}),
    }
  }

  /** Ends a session: stores the recap for next time, optionally replaces the summary, merges continuity notes (scene anchor, voice notes, relationships, open promises), nudges chaos if requested, opens every threat to move again, and logs it. */
  closeSession(recap: string, summary?: string, options?: CloseSessionOptions): LogEntry {
    this.lastSessionRecap = recap
    if (summary !== undefined) this.currentSummary = summary
    if (options) {
      const next: CampaignContinuity = {
        ...(this.continuity ?? {}),
        ...(this.continuity?.voiceNotes ? { voiceNotes: { ...this.continuity.voiceNotes } } : {}),
        ...(this.continuity?.relationships ? { relationships: { ...this.continuity.relationships } } : {}),
        ...(this.continuity?.openPromises ? { openPromises: [...this.continuity.openPromises] } : {}),
      }
      if (options.sceneAnchor !== undefined) {
        const trimmed = options.sceneAnchor.trim()
        if (trimmed) next.sceneAnchor = trimmed
        else delete next.sceneAnchor
      }
      if (options.voiceNotes !== undefined) {
        next.voiceNotes = mergeNotesMap(next.voiceNotes, options.voiceNotes)
      }
      if (options.relationships !== undefined) {
        next.relationships = mergeNotesMap(next.relationships, options.relationships)
      }
      if (options.openPromises !== undefined) {
        const cleaned = options.openPromises.map(p => p.trim()).filter(Boolean)
        if (cleaned.length) next.openPromises = cleaned
        else delete next.openPromises
      }
      this.continuity = normalizeContinuity(next)
      if (options.chaosDelta !== undefined) {
        const prev = this.chaos ?? DEFAULT_CHAOS
        this.setChaos(Math.min(9, Math.max(1, prev + options.chaosDelta)))
      }
    }
    for (const quest of this.quests) delete quest.movedThisSession
    return this.addLogEntry(`Session recap: ${recap}`)
  }

  /** XP awards (award_xp's and the server's quest pay) logged since the last session recap. */
  xpAwardsThisSession(): number {
    let count = 0
    for (let i = this.log.length - 1; i >= 0 && !this.log[i].text.startsWith("Session recap: "); i--) {
      if (this.log[i].text.startsWith(XP_AWARD_PREFIX)) count++
    }
    return count
  }

  addSecret(text: string): Secret {
    const clean = text.trim()
    if (!clean) throw new Error("Secret text can't be empty.")
    const secret = { text: clean, revealed: false }
    this.secrets.push(secret)
    return secret
  }

  /** Marks the unrevealed secret best matching `text` as revealed. */
  revealSecret(text: string): Secret {
    const hidden = this.secrets.filter(s => !s.revealed)
    const trimmed = text.trim()
    if (!trimmed) {
      throw new Error(`No unrevealed secret matches "${text}". Unrevealed: ${hidden.map(s => `"${s.text}"`).join(", ") || "none"}.`)
    }
    const exact = hidden.find(s => s.text === text)
    // fuzzyMatch would pick the shortest of several containing secrets; a reveal has no undo, so ask instead.
    const containing = hidden.filter(s => s.text.toLowerCase().includes(trimmed.toLowerCase()))
    if (!exact && containing.length > 1) {
      throw new Error(`"${text}" matches ${containing.length} unrevealed secrets: ${containing.map(s => `"${s.text}"`).join(", ")}. Give more of the text.`)
    }
    const match = exact ?? hidden.find(s => s.text === fuzzyMatch(text, hidden.map(h => h.text)))
    if (!match) {
      throw new Error(`No unrevealed secret matches "${text}". Unrevealed: ${hidden.map(s => `"${s.text}"`).join(", ") || "none"}.`)
    }
    match.revealed = true
    return match
  }

  /** Overwrites the current "where we are" summary -- not accumulated, replaced each time. */
  setSummary(text: string): void {
    this.currentSummary = text
  }

  /** Appends a timestamped entry to the campaign's history. */
  addLogEntry(text: string): LogEntry {
    const entry: LogEntry = { timestamp: new Date().toISOString(), text }
    this.log.push(entry)
    return entry
  }

  addQuest(quest: Quest): void {
    if (this.quests.some(q => q.name === quest.name)) {
      throw new Error(`Quest "${quest.name}" already exists. Use updateQuest instead.`)
    }
    if (quest.escalationStages?.length === 0) {
      // An empty arc is no arc: a stage into zero stages would make every updateQuest throw.
      const { escalationStages: _stages, escalationStage: _stage, ...rest } = quest
      quest = rest
    }
    this.quests.push(quest)
  }

  /** Names already in play (NPCs, places, party), which a rolled NPC name shouldn't echo. */
  namesInPlay(): string[] {
    return [...this.npcs.map(n => n.name), ...this.locations.map(l => l.name), ...this.partyMembers]
  }

  /** The quest named `name`, exactly or by fuzzy match, for get_campaign's quest: view. */
  findQuest(name: string): Quest {
    const quest = this.quests.find(q => q.name === name) ?? this.quests.find(q => q.name === fuzzyMatch(name, this.quests.map(q => q.name)))
    if (!quest) throw new Error(`No quest matches "${name}". Quests: ${this.quests.map(q => `"${q.name}"`).join(", ") || "none"}.`)
    return quest
  }

  updateQuest(name: string, updates: Partial<Omit<Quest, "name">>): Quest {
    const quest = this.quests.find(q => q.name === name)
    if (!quest) {
      throw new Error(`Quest "${name}" not found.`)
    }
    const defined = Object.fromEntries(
      Object.entries(updates).filter(([, value]) => value !== undefined),
    )
    const merged = { ...quest, ...defined } as Quest
    const progress = merged.progress
    if (progress && merged.status !== "active" && quest.status === "active" && progress.marked < progress.needed) {
      throw new Error(
        `"${name}" can't end decisively yet: ${progress.marked} of ${progress.needed} milestones marked. Mark one with upsert_quest milestone: true when the party makes real headway.`,
      )
    }
    if (merged.escalationStage !== undefined) {
      const stageCount = merged.escalationStages?.length ?? 0
      if (
        stageCount === 0 ||
        !Number.isInteger(merged.escalationStage) ||
        merged.escalationStage < 1 ||
        merged.escalationStage > stageCount
      ) {
        throw new Error(
          `escalationStage ${merged.escalationStage} is out of range for "${name}"'s ${stageCount} escalation stages.`,
        )
      }
    }
    if (quest.signsShown && defined.escalationStage !== undefined && defined.escalationStage !== quest.escalationStage) defined.signsShown = 0
    Object.assign(quest, defined)
    return quest
  }

  /** Marks one milestone on a quest's progress track (never past `needed`). */
  markMilestone(name: string): Quest {
    const quest = this.quests.find(q => q.name === name)
    if (!quest) throw new Error(`Quest "${name}" not found.`)
    if (!quest.progress) throw new Error(`Quest "${name}" has no progress track.`)
    quest.progress = { ...quest.progress, marked: Math.min(quest.progress.needed, quest.progress.marked + 1) }
    return quest
  }

  removeQuest(name: string): void {
    const index = indexNamed(this.quests, name)
    if (index === -1) {
      throw new Error(`Quest "${name}" not found.`)
    }
    this.quests.splice(index, 1)
  }

  addNPC(npc: NPC): void {
    if (this.npcs.some(n => n.name === npc.name)) {
      throw new Error(`NPC "${npc.name}" already exists. Use updateNPC instead.`)
    }
    this.npcs.push(npc)
  }

  updateNPC(name: string, updates: Partial<Omit<NPC, "name">>): NPC {
    const npc = this.npcs.find(n => n.name === name)
    if (!npc) {
      throw new Error(`NPC "${name}" not found.`)
    }
    // Only apply keys with defined values -- an explicit `undefined` (e.g. an
    // untouched optional field from a tool call) must not blank out an existing value.
    const defined = Object.fromEntries(
      Object.entries(updates).filter(([, value]) => value !== undefined),
    ) as Partial<Omit<NPC, "name">>
    if (defined.dmNotes !== undefined) {
      const trimmed = defined.dmNotes.trim()
      if (trimmed) defined.dmNotes = trimmed
      else {
        delete defined.dmNotes
        delete npc.dmNotes
      }
    }
    Object.assign(npc, defined)
    return npc
  }

  removeNPC(name: string): void {
    const index = indexNamed(this.npcs, name)
    if (index === -1) {
      throw new Error(`NPC "${name}" not found.`)
    }
    this.npcs.splice(index, 1)
  }

  addLocation(location: Location): void {
    if (this.locations.some(l => l.name === location.name)) {
      throw new Error(`Location "${location.name}" already exists. Use updateLocation instead.`)
    }
    this.locations.push(location)
  }

  updateLocation(name: string, updates: Partial<Omit<Location, "name">>): Location {
    const location = this.locations.find(l => l.name === name)
    if (!location) {
      throw new Error(`Location "${name}" not found.`)
    }
    const defined = Object.fromEntries(
      Object.entries(updates).filter(([, value]) => value !== undefined),
    ) as Partial<Omit<Location, "name">>
    if (defined.wanderers !== undefined) defined.wanderers = wandererList(defined.wanderers)
    if (defined.settlement !== undefined) {
      const normSettlement = normalizeSettlementProfile(defined.settlement)
      if (normSettlement) defined.settlement = normSettlement
      else delete defined.settlement
    }
    Object.assign(location, defined)
    return location
  }

  /**
   * upsert_quest: updates the quest named `name` (defined fields only; milestone marks one first),
   * or creates it when absent, which needs notes. escalationStages is for creation only.
   */
  upsertQuest(
    name: string,
    fields: { status?: Quest["status"]; notes?: string; escalationStages?: string[]; escalationStage?: number; milestone?: boolean },
  ): { created: boolean; quest: Quest } {
    if (!name.trim()) throw new Error("Quest name can't be empty.")
    const { milestone, escalationStages, ...updates } = fields
    const existing = this.quests[indexNamed(this.quests, name)]
    if (existing) {
      name = existing.name
      if (escalationStages) throw new Error(`escalationStages is set when "${name}" is created; advance it with escalationStage.`)
      if (milestone) this.markMilestone(name)
      return { created: false, quest: this.updateQuest(name, updates) }
    }
    if (fields.notes === undefined || milestone) throw missing("Quest", name, this.quests.map(q => q.name), "notes")
    const quest: Quest = { name, status: fields.status ?? "active", notes: fields.notes }
    if (escalationStages?.length) {
      quest.escalationStages = escalationStages
      quest.escalationStage = 1
    }
    this.addQuest(quest)
    // Validated against the new quest's stages; on failure, take the half-made quest back out.
    if (fields.escalationStage !== undefined) {
      try {
        this.updateQuest(name, { escalationStage: fields.escalationStage })
      } catch (error) {
        this.removeQuest(name)
        throw error
      }
    }
    return { created: true, quest }
  }

  /** upsert_npc: updates the NPC named `name` (defined fields only), or creates it when absent, which needs description and disposition. */
  upsertNPC(name: string, fields: Partial<Omit<NPC, "name">>): { created: boolean; npc: NPC } {
    if (!name.trim()) throw new Error("NPC name can't be empty.")
    const existing = this.npcs[indexNamed(this.npcs, name)]
    if (existing) return { created: false, npc: this.updateNPC(existing.name, fields) }
    if (fields.description === undefined || fields.disposition === undefined) {
      throw missing("NPC", name, this.npcs.map(n => n.name), "description and disposition")
    }
    const defined = definedOnly(fields)
    if (defined.dmNotes !== undefined) {
      const trimmed = defined.dmNotes.trim()
      if (trimmed) defined.dmNotes = trimmed
      else delete defined.dmNotes
    }
    const npc = { name, ...defined } as NPC
    this.addNPC(npc)
    return { created: true, npc }
  }

  /** upsert_location: updates the location named `name` (defined fields only), or creates it when absent, which needs a description. */
  upsertLocation(name: string, fields: Partial<Omit<Location, "name">>): { created: boolean; location: Location } {
    if (!name.trim()) throw new Error("Location name can't be empty.")
    const existing = this.locations[indexNamed(this.locations, name)]
    if (existing) return { created: false, location: this.updateLocation(existing.name, fields) }
    if (fields.description === undefined) throw missing("Location", name, this.locations.map(l => l.name), "a description")
    const defined = definedOnly(fields)
    if (defined.wanderers !== undefined) defined.wanderers = wandererList(defined.wanderers)
    if (defined.settlement !== undefined) {
      const normSettlement = normalizeSettlementProfile(defined.settlement)
      if (normSettlement) defined.settlement = normSettlement
      else delete defined.settlement
    }
    const location = { name, ...defined } as Location
    this.addLocation(location)
    return { created: true, location }
  }

  removeLocation(name: string): void {
    const index = indexNamed(this.locations, name)
    if (index === -1) {
      throw new Error(`Location "${name}" not found.`)
    }
    this.locations.splice(index, 1)
  }

  /**
   * Discards all but the most recent keepLastN log entries. Never automatic -- the AI/DM decides
   * when to call this, ideally after capturing what matters in currentSummary via setSummary, so
   * nothing important is lost silently.
   */
  trimLog(keepLastN: number): { removed: number; remaining: number } {
    if (keepLastN < 0) {
      throw new Error(`keepLastN can't be negative, got ${keepLastN}.`)
    }
    if (!Number.isInteger(keepLastN)) {
      throw new Error(`keepLastN must be a whole number, got ${keepLastN}.`)
    }
    const removed = Math.max(0, this.log.length - keepLastN)
    // slice(-0) is slice(0) (the whole array) in JS, not [] -- keepLastN: 0 needs its own case.
    this.log = keepLastN === 0 ? [] : this.log.slice(-keepLastN)
    return { removed, remaining: this.log.length }
  }

  /** Adds a character (by name) to the traveling party. Throws if already listed -- catches an accidental double-add. */
  addPartyMember(name: string): void {
    if (this.partyIndex(name) !== -1) {
      throw new Error(`"${name}" is already in the party.`)
    }
    this.partyMembers.push(name)
  }

  /** Removes a character (by name) from the traveling party. Throws if not listed. */
  removePartyMember(name: string): void {
    const index = this.partyIndex(name)
    if (index === -1) {
      throw new Error(`"${name}" is not in the party.`)
    }
    this.partyMembers.splice(index, 1)
  }

  hasPartyMember(name: string): boolean {
    return this.partyIndex(name) !== -1
  }

  /** Same identity as the character files: "Grog" and "grog" are one member. */
  private partyIndex(name: string): number {
    const slug = slugifyName(name, "Character")
    return this.partyMembers.findIndex(member => slugifyName(member, "Character") === slug)
  }

  static fromJSON(json: CampaignOptions): Campaign {
    return new Campaign(json)
  }

  toJSON(): CampaignOptions {
    return {
      name: this.name,
      currentSummary: this.currentSummary,
      quests: this.quests,
      npcs: this.npcs,
      locations: this.locations,
      log: this.log,
      partyMembers: this.partyMembers,
      stakes: this.stakes,
      linesAndVeils: this.linesAndVeils,
      lastSessionRecap: this.lastSessionRecap,
      secrets: this.secrets,
      chaos: this.chaos,
      encounterClock: this.encounterClock,
      tone: this.tone,
      wanderers: this.wanderers,
      mcguffinChance: this.mcguffinChance,
      ...(this.continuity ? { continuity: this.continuity } : {}),
      ...(this.setting ? { setting: this.setting } : {}),
      ...(this.worldClock ? { worldClock: this.worldClock } : {}),
      ...(this.atlas ? { atlas: this.atlas } : {}),
      ...(this.fateRollsEnabled ? { fateRollsEnabled: true } : {}),
      ...(this.soloRules ? { soloRules: this.soloRules } : {}),
      ...(this.cluePoints > 0 ? { cluePoints: this.cluePoints } : {}),
      ...(this.discoveredClues.length > 0 ? { discoveredClues: this.discoveredClues } : {}),
      ...(this.activeSkillChallenge ? { activeSkillChallenge: this.activeSkillChallenge } : {}),
      ...(this.activeEffects.length > 0 ? { activeEffects: this.activeEffects } : {}),
      ...(this.factions.length > 0 ? { factions: this.factions } : {}),
      ...(this.module ? { module: this.module } : {}),
    }
  }
}

/**
 * What a DM needs to pick a session back up, at a fraction of the full record's size: stakes and
 * limits, the summary and last recap, active quests, NPC/location names (with disposition and
 * motive), unrevealed secrets, the party's live status, and the last few log entries.
 */
/** Prefix of a log entry recording a DM ruling: something granted or allowed outside the rules (campaignStore's logRuling). */
export const RULING_PREFIX = "DM ruling: "

/** The campaign's lines and veils, when any are set: replies that roll content carry them, as the oracle's do. */
export function campaignConstraints(campaign: Pick<Campaign, "linesAndVeils">): LinesAndVeils | undefined {
  const l = campaign.linesAndVeils
  return l && (l.lines.length || l.veils.length || l.lineTopics?.length || l.veilTopics?.length) ? l : undefined
}

/** A new arc's chance of a MacGuffin when the campaign sets none: 1 in 2 (to revisit after a few campaigns). */
export const DEFAULT_MCGUFFIN_CHANCE = 0.5

/** Prefix of party.ts's awardXP log entries, counted by close_session. */
export const XP_AWARD_PREFIX = "XP award ("

/** Cleans a saved LinesAndVeils object so hand-edited/partial saves never miss lines/veils arrays. */
function normalizeLinesAndVeils(raw: LinesAndVeils | undefined): LinesAndVeils | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const strArr = (xs: unknown): string[] =>
    Array.isArray(xs) ? xs.filter((x): x is string => typeof x === "string") : []
  const lineTopics = strArr(raw.lineTopics)
  const veilTopics = strArr(raw.veilTopics)
  return {
    lines: strArr(raw.lines),
    veils: strArr(raw.veils),
    ...(lineTopics.length ? { lineTopics } : {}),
    ...(veilTopics.length ? { veilTopics } : {}),
  }
}

/** Cleans optional SoloRules, returning undefined when every house rule is off. */
function normalizeSoloRules(raw: SoloRules | undefined): SoloRules | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const out: SoloRules = {}
  if (raw.maxHpPerLevel === true) out.maxHpPerLevel = true
  if (raw.healingSurges === true) out.healingSurges = true
  if (typeof raw.benniesPerSession === "number" && Number.isFinite(raw.benniesPerSession) && raw.benniesPerSession >= 1) {
    out.benniesPerSession = Math.min(10, Math.round(raw.benniesPerSession))
  }
  if (typeof raw.damageCapPercent === "number" && Number.isFinite(raw.damageCapPercent) && raw.damageCapPercent >= 10 && raw.damageCapPercent <= 99) {
    out.damageCapPercent = Math.round(raw.damageCapPercent)
  }
  return Object.keys(out).length ? out : undefined
}

/** Cleans optional DM-only CampaignModule metadata, returning undefined when empty. */
function normalizeModule(raw: CampaignModule | undefined): CampaignModule | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const out: CampaignModule = {}
  if (typeof raw.sourcePath === "string" && raw.sourcePath.trim()) out.sourcePath = raw.sourcePath.trim()
  if (typeof raw.currentScene === "string" && raw.currentScene.trim()) out.currentScene = raw.currentScene.trim()
  if (
    Array.isArray(raw.recommendedLevels) &&
    raw.recommendedLevels.length === 2 &&
    raw.recommendedLevels.every(n => typeof n === "number" && Number.isFinite(n))
  ) {
    const lo = Math.min(20, Math.max(1, Math.round(raw.recommendedLevels[0])))
    const hi = Math.min(20, Math.max(lo, Math.round(raw.recommendedLevels[1])))
    out.recommendedLevels = [lo, hi]
  }
  if (typeof raw.notes === "string" && raw.notes.trim()) out.notes = raw.notes.trim()
  return Object.keys(out).length ? out : undefined
}

/** A saved wanderers list made safe: non-empty strings only. */
const wandererList = (xs: unknown): string[] => (Array.isArray(xs) ? xs.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [])

/** Case-insensitive merge for keyed note maps (voiceNotes/relationships); empty/whitespace value removes an entry. */
function mergeNotesMap(existing: Record<string, string> | undefined, updates: Record<string, string>): Record<string, string> | undefined {
  const result: Record<string, string> = existing ? { ...existing } : {}
  for (const [rawKey, rawVal] of Object.entries(updates)) {
    const key = rawKey.trim()
    if (!key || typeof rawVal !== "string") continue
    const matchKey = Object.keys(result).find(k => k.toLowerCase() === key.toLowerCase())
    const val = rawVal.trim()
    if (!val) {
      if (matchKey) delete result[matchKey]
    } else {
      result[matchKey ?? key] = val
    }
  }
  return Object.keys(result).length ? result : undefined
}

/** Clean empty fields out of a CampaignContinuity object; returns undefined when completely empty. */
function normalizeContinuity(raw: CampaignContinuity | undefined): CampaignContinuity | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const out: CampaignContinuity = {}
  if (typeof raw.sceneAnchor === "string" && raw.sceneAnchor.trim()) out.sceneAnchor = raw.sceneAnchor.trim()
  if (raw.voiceNotes && typeof raw.voiceNotes === "object") {
    const merged = mergeNotesMap(undefined, raw.voiceNotes)
    if (merged) out.voiceNotes = merged
  }
  if (raw.relationships && typeof raw.relationships === "object") {
    const merged = mergeNotesMap(undefined, raw.relationships)
    if (merged) out.relationships = merged
  }
  if (Array.isArray(raw.openPromises)) {
    const cleaned = raw.openPromises.filter((p): p is string => typeof p === "string" && p.trim() !== "").map(p => p.trim())
    if (cleaned.length) out.openPromises = cleaned
  }
  return Object.keys(out).length ? out : undefined
}

/**
 * What wanders where the party is, for a roll without a type: the named location's list, else the campaign's (undefined: anything).
 * Throws on a location name the campaign doesn't track, so a typo can't silently widen the roll.
 */
export function wanderersFor(campaign: Pick<Campaign, "locations" | "wanderers">, location?: string): string[] | undefined {
  if (location !== undefined) {
    const place = campaign.locations[indexNamed(campaign.locations, location)]
    if (!place) {
      const near = fuzzyMatch(location, campaign.locations.map(l => l.name))
      throw new Error(`Location "${location}" isn't in the campaign${near ? ` (did you mean "${near}"?)` : ""}. Add it with upsert_location, or omit location.`)
    }
    if (place.wanderers?.length) return place.wanderers
  }
  return campaign.wanderers?.length ? campaign.wanderers : undefined
}

/** How much active quests that draw trouble (a MacGuffin's pull) add to encounter_check's fight chance: 2 in 20 each. */
export function questPull(campaign: Pick<Campaign, "quests">): number {
  return 2 * campaign.quests.filter(q => q.status === "active" && q.pull).length
}

export function isActiveThreat(quest: Quest): boolean {
  return quest.status === "active" && (quest.escalationStages?.length ?? 0) > 0
}

/** The tone loadCampaignSeed wrote into the premise log line ("Campaign premise (seed x, tone y)"), for saves made before the tone field. */
function toneFromPremise(log: LogEntry[]): CampaignTone | undefined {
  const tone = log[0]?.text.match(/^Campaign premise \(seed [^,]+, tone ([a-z-]+)\)/)?.[1]
  return CAMPAIGN_TONES.includes(tone as CampaignTone) ? (tone as CampaignTone) : undefined
}

const DEAD = /\b(dead|slain|killed|destroyed|executed|deceased|defeated)\b/i
const LEADS_DEAD = /^\s*(dead|slain|killed|destroyed|executed|deceased|defeated)\b/i

/**
 * Whether an NPC is marked dead or defeated: a death word anywhere in lastSeen (where end_encounter writes one), or
 * leading the disposition ("slain by the party"). The description is backstory ("rather than killed by it"), never read.
 */
export function isDefeatedNPC(npc: NPC): boolean {
  return DEAD.test(npc.lastSeen ?? "") || LEADS_DEAD.test(npc.disposition)
}

/** Whether a disposition leads with a friendly word; "guarded ..., loyal to regulars" or "no friend of the crown" doesn't. */
export function isFriendly(disposition: string): boolean {
  return /^\s*(friend|friendly|ally|allied|loyal)\b/i.test(disposition)
}

/** The brief's NPCs: the living ones, at most BRIEF_NPCS, met NPCs prioritized ahead of pre-seeded unmet NPCs (quest-tied first, then newest); the rest only counted. */
const BRIEF_NPCS = 12
function briefNPCs(campaign: Campaign, options: { excludeUnmet?: boolean } = {}) {
  const active = campaign.quests.filter(q => q.status === "active")
  const tied = (n: NPC) => active.some(q => q.villain === n.name || [q.notes, ...(q.escalationStages ?? [])].some(t => t.includes(n.name)))
  const living = campaign.npcs.filter(n => !isDefeatedNPC(n) && (!options.excludeUnmet || n.met !== false))
  // Met NPCs always take priority over pre-seeded unmet module NPCs; within each group, quest-tied first then newest.
  const rankGroup = (group: NPC[]) => [...group.filter(tied), ...group.filter(n => !tied(n)).reverse()]
  const ranked = [...rankGroup(living.filter(n => n.met !== false)), ...rankGroup(living.filter(n => n.met === false))]
  const shown = ranked.slice(0, BRIEF_NPCS)
  return {
    npcs: shown.map(n => ({
      name: n.name,
      ...(n.nameKnown === false ? { nameKnown: false, ...(n.alias ? { alias: n.alias } : {}) } : {}),
      ...(n.met === false ? { met: false } : {}),
      disposition: n.disposition,
      ...(n.motive ? { motive: n.motive } : {}),
      ...(n.dmNotes ? { dmNotes: n.dmNotes } : {}),
      ...(n.lastSeen ? { lastSeen: n.lastSeen } : {}),
    })),
    ...(ranked.length > shown.length ? { npcsOmitted: ranked.length - shown.length } : {}),
  }
}

const escalationLine = (q: Quest) => `${q.escalationStage}/${q.escalationStages!.length}: ${q.escalationStages![q.escalationStage! - 1]}`

export function campaignBrief<R>(
  campaign: Campaign,
  partyRoster: R[],
  recentLogCount = 5,
  options: { excludeUnmet?: boolean } = {},
) {
  const partyLoc = campaign.atlas?.partyLocation
  const partyMap = partyLoc ? campaign.atlas?.maps.find(m => m.id === partyLoc.mapId) : undefined
  const partyPin = partyMap?.pins.find(p => p.id === partyLoc?.pinId)
  return {
    name: campaign.name,
    ...(campaign.setting ? { setting: campaign.setting } : {}),
    ...(campaign.module ? { module: campaign.module } : {}),
    ...(campaign.worldClock ? { worldClock: worldClockView(campaign.worldClock) } : {}),
    ...(partyMap && partyPin ? { partyLocation: { map: partyMap.name, mapId: partyMap.id, pin: partyPin.name, pinId: partyPin.id } } : {}),
    stakes: campaign.stakes ?? null,
    linesAndVeils: campaign.linesAndVeils ?? null,
    chaos: campaign.chaos ?? DEFAULT_CHAOS,
    ...(campaign.fateRollsEnabled ? { fateRollsEnabled: true } : {}),
    ...(campaign.soloRules ? { soloRules: campaign.soloRules } : {}),
    ...(campaign.cluePoints > 0 || campaign.discoveredClues.length > 0
      ? { cluePoints: campaign.cluePoints, discoveredCluesCount: campaign.discoveredClues.length }
      : {}),
    ...(campaign.activeSkillChallenge?.status === "active"
      ? {
          activeSkillChallenge: {
            name: campaign.activeSkillChallenge.name,
            successes: campaign.activeSkillChallenge.successes,
            targetSuccesses: campaign.activeSkillChallenge.targetSuccesses,
            failures: campaign.activeSkillChallenge.failures,
            maxFailures: campaign.activeSkillChallenge.maxFailures,
          },
        }
      : {}),
    ...(campaign.activeEffects.length > 0
      ? {
          activeEffects: campaign.activeEffects.map(e => ({
            id: e.id,
            kind: e.kind,
            name: e.name,
            target: e.target,
            duration: e.duration,
            ...(e.chargesLeft !== undefined ? { chargesLeft: e.chargesLeft } : {}),
          })),
        }
      : {}),
    ...(campaign.factions.length > 0
      ? { factions: campaign.factions.map(f => ({ name: f.name, renown: f.renown, rank: f.rank })) }
      : {}),
    encounterClock: encounterClockView(campaign.encounterClock ?? newClock(), questPull(campaign)),
    currentSummary: campaign.currentSummary,
    lastSessionRecap: campaign.lastSessionRecap ?? null,
    ...(campaign.continuity ? { continuity: campaign.continuity } : {}),
    // Zero means the story has no engine: encounter_check's next story-thread result rolls a successor.
    activeThreats: campaign.quests.filter(isActiveThreat).length,
    activeQuests: campaign.quests
      .filter(q => q.status === "active")
      .map(q => ({
        name: q.name,
        ...(q.escalationStages && q.escalationStage ? { escalation: escalationLine(q) } : {}),
        ...(q.progress ? { progress: q.progress } : {}),
        ...(q.partOf ? { partOf: q.partOf } : {}),
        // Only the first line: seed notes split paragraphs with blank lines, MacGuffin notes with single newlines. get_campaign quest: has the rest.
        notes: q.notes.split("\n")[0],
      })),
    ...briefNPCs(campaign, options),
    locations: campaign.locations.map(l => l.name),
    // The clue list stays in detail "full"; the brief only needs the truth itself.
    unrevealedSecrets: campaign.secrets.filter(s => !s.revealed).map(s => s.text.replace(/ Clues: .*$/s, "")),
    partyRoster,
    // Rulings are an audit trail, not story: keep them out of the session brief.
    recentLog: (() => {
      const count = Number.isFinite(recentLogCount) ? Math.max(0, Math.round(recentLogCount)) : 5
      return count === 0 ? [] : campaign.log.filter(e => !e.text.startsWith(RULING_PREFIX)).slice(-count)
    })(),
    logTotalCount: campaign.log.length,
  }
}
