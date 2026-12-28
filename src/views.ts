/**
 * Read-only projections of saved state, shared by the read tools (get_character, get_encounter,
 * get_campaign) and the dnd:// resources so both always return the same shape. No MCP imports.
 */
import { campaignBrief, type Campaign } from "./campaign.js"
import { alignmentSummary, characterSummary, type Character } from "./character.js"
import type { Encounter } from "./encounter.js"
import { resolvePartyCharacters } from "./party.js"

/** A character's stored sheet plus the status computed from it. Set `withPrivatePersona: false` for player-facing resources. */
export function characterView(character: Character, options: { withPrivatePersona?: boolean } = {}) {
  const { withPrivatePersona = true } = options
  const raw = character.toJSON()
  const base: ReturnType<Character["toJSON"]> = !withPrivatePersona && raw.persona
    ? (() => {
        const { journal: _journal, bonds: _bonds, ...publicPersona } = raw.persona
        const hasPublic = Object.values(publicPersona).some(v => v !== undefined)
        const copy = { ...raw }
        if (hasPublic) copy.persona = publicPersona
        else delete copy.persona
        return copy
      })()
    : raw
  return {
    ...base,
    ...(character.alignment ? { alignmentSummary: alignmentSummary(character.alignment) } : {}),
    isDead: character.isDead(),
    isUnconscious: character.isUnconscious(),
    isIncapacitated: character.isIncapacitated(),
    exhaustionLevel: character.exhaustionLevel(),
    effectiveSpeed: character.effectiveSpeed(),
    effectiveAC: character.effectiveAC(),
  }
}

/** The whole fight: turn order, every combatant, whose turn it is and the next few turns. */
export function encounterView(encounter: Encounter) {
  return {
    ...encounter,
    currentTurn: encounter.getCurrentTurn(),
    upcoming: encounter.upcomingTurns(),
    combatOver: encounter.isCombatOver(),
  }
}

/** The party's live status, plus any partyMembers name that didn't resolve to a saved character. */
export function partyView(campaign: Campaign) {
  const { resolved, skipped } = resolvePartyCharacters(campaign.partyMembers)
  return { roster: resolved.map(({ character }) => characterSummary(character)), skipped }
}

function scrubNpcForPlayer<
  T extends { name: string; disposition: string; motive?: string; dmNotes?: string; statBlock?: string; nameKnown?: boolean; alias?: string; met?: boolean },
>(
  npc: T,
): Omit<T, "motive" | "dmNotes" | "statBlock"> {
  const { motive: _motive, dmNotes: _dmNotes, statBlock: _statBlock, ...rest } = npc
  const safeDisposition = /\(hidden\)/i.test(rest.disposition) ? "unknown" : rest.disposition
  const safeName = rest.nameKnown === false ? (rest.alias?.trim() || "Unnamed stranger") : rest.name
  return { ...rest, name: safeName, disposition: safeDisposition }
}

/**
 * get_campaign's views. brief is what a session needs; full is the whole record with the log cut
 * to its last `limit` entries unless `fullLog`. `withSecrets: false` drops unrevealed secrets, for
 * a view a player might see (a resource attached in the client).
 */
export function campaignView(
  campaign: Campaign,
  options: { detail?: "brief" | "full"; limit?: number; fullLog?: boolean; withSecrets?: boolean } = {},
) {
  const { detail = "brief", limit = 20, fullLog = false, withSecrets = true } = options
  const { roster, skipped } = partyView(campaign)
  const partySkipped = skipped.length > 0 ? { partySkipped: skipped } : {}
  if (detail === "brief") {
    const brief = { ...campaignBrief(campaign, roster, 5, { excludeUnmet: !withSecrets }), ...partySkipped }
    if (withSecrets) return brief
    const { unrevealedSecrets: _hidden, module: _module, npcs, activeQuests, ...rest } = brief
    return {
      ...rest,
      activeQuests: activeQuests.map(({ escalation: _escalation, ...q }) => q),
      npcs: npcs.map(scrubNpcForPlayer),
    }
  }
  const fullJSON = campaign.toJSON()
  const slicedLog = fullLog ? fullJSON.log : limit <= 0 ? [] : fullJSON.log?.slice(-limit)
  if (withSecrets) {
    return {
      ...fullJSON,
      log: slicedLog,
      logTotalCount: campaign.log.length,
      partyRoster: roster,
      ...partySkipped,
    }
  }
  const { secrets: _hidden, module: _module, npcs: rawNpcs, locations: rawLocations, quests: rawQuests, atlas: rawAtlas, ...restFull } = fullJSON
  const scrubbedNpcs = rawNpcs?.filter(n => n.met !== false).map(scrubNpcForPlayer)
  const scrubbedLocations = rawLocations?.map(({ notes: _notes, ...loc }) => loc)
  const scrubbedQuests = rawQuests?.map(({ escalationStages: _stages, escalationStage: _stage, villain: _villain, ...q }) => q)
  const scrubbedAtlas = rawAtlas
    ? (() => {
        const visibleRawMaps = rawAtlas.maps.filter(
          m => rawAtlas.partyLocation?.mapId === m.id || m.pins.length === 0 || m.pins.some(p => p.status !== "hidden"),
        )
        const visibleMapIds = new Set(visibleRawMaps.map(m => m.id))
        const maps = visibleRawMaps.map(m => {
          const visiblePins = m.pins
            .filter(p => p.status !== "hidden")
            .map(p => {
              if (p.childMapId && !visibleMapIds.has(p.childMapId)) {
                const { childMapId: _drop, ...pinRest } = p
                return pinRest
              }
              return p
            })
          const visiblePinIds = new Set(visiblePins.map(p => p.id))
          const routes = m.routes.filter(r => r.discovered !== false && visiblePinIds.has(r.from) && visiblePinIds.has(r.to))
          const baseMap = m.parentMapId && !visibleMapIds.has(m.parentMapId)
            ? (({ parentMapId: _drop, ...mapRest }) => mapRest)(m)
            : m
          return { ...baseMap, pins: visiblePins, routes }
        })
        const activeMapId =
          rawAtlas.activeMapId && visibleMapIds.has(rawAtlas.activeMapId)
            ? rawAtlas.activeMapId
            : maps[0]?.id
        const { activeMapId: _oldActive, ...atlasRest } = rawAtlas
        return {
          ...atlasRest,
          ...(activeMapId ? { activeMapId } : {}),
          maps,
        }
      })()
    : undefined
  return {
    ...restFull,
    ...(scrubbedQuests ? { quests: scrubbedQuests } : {}),
    ...(scrubbedNpcs ? { npcs: scrubbedNpcs } : {}),
    ...(scrubbedLocations ? { locations: scrubbedLocations } : {}),
    ...(scrubbedAtlas ? { atlas: scrubbedAtlas } : {}),
    log: slicedLog,
    logTotalCount: campaign.log.length,
    partyRoster: roster,
    ...partySkipped,
  }
}
