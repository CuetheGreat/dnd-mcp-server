/**
 * Immutable Ready-to-Play Character Roster + Evolved Milestone Snapshots.
 *
 * Separates freshly generated, ready-to-play character blueprints (at ANY starting level 1-20,
 * stored under `<dataDir>/roster/`) from live/evolved adventuring characters (`<dataDir>/characters/`)
 * and append-only milestone checkpoints (`<dataDir>/character-snapshots/<char-slug>/`).
 *
 * Gameplay tools (combat, XP, level-up, shopping, alignment shifts, journals) ONLY ever mutate
 * `<dataDir>/characters/`; blueprints in `<dataDir>/roster/` remain untouched until explicitly
 * overwritten or deleted.
 */

import fs from "fs"
import path from "path"
import { atomicWriteFileSync, readJson } from "./atomicWrite.js"
import type { Campaign } from "./campaign.js"
import {
  exists as campaignExists,
  existsNamed as campaignExistsNamed,
  isActive as isCampaignActive,
  load as loadActiveCampaign,
  loadNamed as loadNamedCampaign,
  save as saveCampaign,
} from "./campaignStore.js"
import {
  alignmentSummary,
  Character,
  type CharacterLineage,
  type CharacterOptions,
  type Condition,
} from "./character.js"
import {
  deleteCharacter,
  exists as characterExists,
  listCharacters,
  loadOrThrow as loadCharacterOrThrow,
  save as saveCharacter,
  slugify as slugifyCharacter,
} from "./characterStore.js"
import { fuzzyMatch } from "./fuzzyMatch.js"
import { campaignsAssetsRoot, dataDir, rosterPortraitsRoot, toKebabSlug } from "./paths.js"
import { slugifyName } from "./slug.js"

export const rosterDir = path.join(dataDir, "roster")
export const snapshotsDir = path.join(dataDir, "character-snapshots")

export interface RosterBlueprint {
  kind: "roster_blueprint"
  id: string
  createdAt: string
  updatedAt: string
  /** Fresh starting level of this blueprint (any level 1-20, not limited to Level 1). */
  startingLevel: number
  /** Optional linked dnd_backstory_mcp draft ID. */
  backstoryDraftId?: string
  /** Optional build/pitch notes shown when browsing the Ready-to-Play Roster. */
  notes?: string
  /** Optional filter tags (e.g. ["paladin", "healer", "level-3"]). */
  tags?: string[]
  /** Frozen Character JSON snapshot. Never mutated by live play. */
  character: CharacterOptions
}

export interface RosterBlueprintSummary {
  id: string
  name: string
  startingLevel: number
  isPlayerCharacter: boolean
  race?: string
  characterClass?: string
  subclass?: string
  background?: string
  maxHP: number
  ac: number
  alignment?: string
  backstoryDraftId?: string
  notes?: string
  tags: string[]
  createdAt: string
  updatedAt: string
  deployedCount: number
  evolvedNames: string[]
}

export interface EvolvedCharacterSummary {
  name: string
  isPlayerCharacter: boolean
  level: number
  startingLevel: number
  levelDelta: number
  xp: number
  race?: string
  characterClass?: string
  subclass?: string
  background?: string
  hp: number
  maxHP: number
  ac: number
  alignment?: string
  conditions: Condition[]
  isDead: boolean
  isUnconscious: boolean
  originRosterId?: string
  originRosterName?: string
  backstoryDraftId?: string
  deployedAt?: string
  campaignsPlayed: string[]
  tags: string[]
  snapshotCount: number
  chronicleCount: number
  latestChapter?: {
    id: string
    title: string
    campaign?: string
    levelRange?: string
    dates?: string
  }
}

export interface CharacterSnapshot {
  kind: "character_snapshot"
  id: string
  characterSlug: string
  characterName: string
  label: string
  savedAt: string
  campaign?: string
  level: number
  xp: number
  originRosterId?: string
  character: CharacterOptions
}

export interface CharacterSnapshotSummary {
  id: string
  characterSlug: string
  characterName: string
  label: string
  savedAt: string
  campaign?: string
  level: number
  xp: number
  originRosterId?: string
}

export function slugifyRosterId(name: string): string {
  return slugifyName(name, "Roster character")
}

function rosterFilePath(idOrName: string): string {
  return path.join(rosterDir, `${slugifyRosterId(idOrName)}.json`)
}

function normalizeTags(tags?: string[]): string[] | undefined {
  if (!tags) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of tags) {
    const clean = raw.trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out.length ? out : undefined
}

function deepCloneCharacterOptions(opts: CharacterOptions): CharacterOptions {
  return JSON.parse(JSON.stringify(opts)) as CharacterOptions
}

function cleanTemplateCharacter(
  character: Character,
  meta: { backstoryDraftId?: string; tags?: string[] },
): { snapshot: CharacterOptions; startingLevel: number } {
  const cloned = deepCloneCharacterOptions(character.toJSON())
  const startingLevel = Math.max(1, Math.min(20, Math.trunc(cloned.level ?? 1)))
  cloned.level = startingLevel
  // Strip live campaign career fields from the immutable blueprint itself; keep originLevel/backstory/tags cleanly.
  const lineage: CharacterLineage = {
    originLevel: startingLevel,
    ...(meta.backstoryDraftId ? { backstoryDraftId: meta.backstoryDraftId } : {}),
    ...(meta.tags?.length ? { tags: [...meta.tags] } : {}),
  }
  cloned.lineage = lineage
  delete cloned.chronicle
  return { snapshot: cloned, startingLevel }
}

export function rosterBlueprintExists(idOrName: string): boolean {
  try {
    if (fs.existsSync(rosterFilePath(idOrName))) return true
  } catch {
    return false
  }
  const needle = idOrName.trim().toLowerCase()
  const { roster } = listRosterBlueprints()
  return roster.some(bp => bp.character.name.trim().toLowerCase() === needle)
}

export function loadRosterBlueprint(idOrName: string): RosterBlueprint {
  let directPath: string | null = null
  try {
    directPath = rosterFilePath(idOrName)
  } catch {
    directPath = null
  }
  if (directPath && fs.existsSync(directPath)) {
    const raw = readJson<RosterBlueprint>(directPath)
    // Validate the embedded character can reconstruct cleanly.
    Character.fromJSON(raw.character)
    return raw
  }

  const needle = idOrName.trim().toLowerCase()
  const { roster } = listRosterBlueprints()
  const byName = roster.find(bp => bp.character.name.trim().toLowerCase() === needle)
  if (byName) return byName

  const candidates = roster.flatMap(bp => [bp.character.name, bp.id])
  const suggestion = fuzzyMatch(idOrName, candidates)
  throw new Error(
    `Ready-to-play roster character "${idOrName}" does not exist.` +
      (suggestion ? ` Did you mean "${suggestion}"?` : ' Call character_roster with action "list" to see who is in the roster.'),
  )
}

export function saveRosterBlueprint(
  character: Character,
  options: {
    id?: string
    backstoryDraftId?: string
    notes?: string
    tags?: string[]
    overwrite?: boolean
  } = {},
): RosterBlueprint {
  const id = slugifyRosterId(options.id?.trim() || character.name)
  const filePath = path.join(rosterDir, `${id}.json`)
  const alreadyExists = fs.existsSync(filePath)
  if (alreadyExists && !options.overwrite) {
    throw new Error(
      `Ready-to-play roster character "${character.name}" (id "${id}") already exists. ` +
        "Pass overwrite: true to replace the blueprint, or choose a different id/name.",
    )
  }

  const existing = alreadyExists ? readJson<RosterBlueprint>(filePath) : null
  const backstoryDraftId = options.backstoryDraftId?.trim() || character.lineage?.backstoryDraftId || existing?.backstoryDraftId
  const notes = options.notes !== undefined ? options.notes.trim() || undefined : existing?.notes
  const tags = normalizeTags(options.tags ?? character.lineage?.tags ?? existing?.tags)
  const { snapshot, startingLevel } = cleanTemplateCharacter(character, { backstoryDraftId, tags })

  const now = new Date().toISOString()
  const blueprint: RosterBlueprint = {
    kind: "roster_blueprint",
    id,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    startingLevel,
    ...(backstoryDraftId ? { backstoryDraftId } : {}),
    ...(notes ? { notes } : {}),
    ...(tags ? { tags } : {}),
    character: snapshot,
  }

  fs.mkdirSync(rosterDir, { recursive: true })
  atomicWriteFileSync(filePath, JSON.stringify(blueprint, null, 2))
  return blueprint
}

function readAllRecords<T>(dir: string): { items: T[]; skipped: string[] } {
  if (!fs.existsSync(dir)) return { items: [], skipped: [] }
  const items: T[] = []
  const skipped: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue
    const filePath = path.join(dir, entry.name)
    try {
      items.push(readJson<T>(filePath))
    } catch (err) {
      skipped.push(err instanceof Error ? err.message : `${filePath}: ${String(err)}`)
    }
  }
  return { items, skipped }
}

export function listRosterBlueprints(options: { tag?: string } = {}): {
  roster: RosterBlueprint[]
  skipped: string[]
} {
  const { items, skipped } = readAllRecords<RosterBlueprint>(rosterDir)
  const tagNeedle = options.tag?.trim().toLowerCase()
  const roster: RosterBlueprint[] = []
  for (const raw of items) {
    try {
      if (!raw || typeof raw !== "object" || !raw.character || typeof raw.character.name !== "string") {
        skipped.push("(invalid roster blueprint)")
        continue
      }
      // Validate constructible sheet
      Character.fromJSON(raw.character)
      const normalized: RosterBlueprint = {
        ...raw,
        kind: "roster_blueprint",
        id: raw.id || slugifyRosterId(raw.character.name),
        startingLevel: Math.max(1, Math.min(20, Math.trunc(raw.startingLevel ?? raw.character.level ?? 1))),
      }
      if (tagNeedle && !(normalized.tags ?? []).some(t => t.toLowerCase() === tagNeedle)) {
        continue
      }
      roster.push(normalized)
    } catch (err) {
      const label = (raw as { id?: string; character?: { name?: string } })?.character?.name ?? (raw as { id?: string })?.id ?? "(unnamed)"
      skipped.push(`${label}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  roster.sort((a, b) => a.character.name.localeCompare(b.character.name))
  return { roster, skipped }
}

export function deleteRosterBlueprint(idOrName: string): { id: string; name: string } {
  const bp = loadRosterBlueprint(idOrName)
  const filePath = path.join(rosterDir, `${bp.id}.json`)
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  return { id: bp.id, name: bp.character.name }
}

/**
 * Records a campaign name in `character.lineage.campaignsPlayed` (case-insensitively deduped)
 * without clobbering existing roster origin fields. Returns true when the character changed.
 */
export function recordCampaignOnCharacter(character: Character, campaignName: string): boolean {
  const trimmed = campaignName.trim()
  if (!trimmed) return false
  const current: CharacterLineage = character.lineage ? { ...character.lineage } : {}
  const played = current.campaignsPlayed ? [...current.campaignsPlayed] : []
  const already = played.some(c => c.trim().toLowerCase() === trimmed.toLowerCase())
  if (already) return false
  played.push(trimmed)
  if (current.originLevel === undefined) {
    current.originLevel = Math.max(1, Math.min(20, Math.trunc(character.level ?? 1)))
  }
  current.campaignsPlayed = played
  character.lineage = current
  return true
}

function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name)
    const d = path.join(dest, entry.name)
    if (entry.isDirectory()) copyDirRecursive(s, d)
    else if (entry.isFile()) fs.copyFileSync(s, d)
  }
}

/**
 * If a starter `v1/` portrait exists under `<workspace>/roster/portraits/<source-kebab>/v1/`,
 * copies it into `<campaignsDir>/<campaign-kebab>/portraits/<target-kebab>/v1/` (plus optional
 * `reference/`) and registers `v1` in `manifest.json` — strictly append-only (never overwrites an
 * existing campaign portrait folder or version).
 */
export function copyStarterPortraitToCampaign(
  sourceNameOrSlug: string,
  targetCharacterName: string,
  campaignName: string,
): boolean {
  const srcSlug = toKebabSlug(sourceNameOrSlug)
  const dstSlug = toKebabSlug(targetCharacterName)
  const campSlug = toKebabSlug(campaignName)
  if (!srcSlug || !dstSlug || !campSlug) return false

  const srcCharDir = path.join(rosterPortraitsRoot(), srcSlug)
  const srcV1 = path.join(srcCharDir, "v1")
  if (!fs.existsSync(srcV1) || !fs.statSync(srcV1).isDirectory()) return false

  const campPortraitsDir = path.join(campaignsAssetsRoot(), campSlug, "portraits")
  const dstCharDir = path.join(campPortraitsDir, dstSlug)
  const dstV1 = path.join(dstCharDir, "v1")
  // Rule #2: NEVER overwrite an existing v1 folder in the destination campaign.
  if (fs.existsSync(dstV1)) return false

  copyDirRecursive(srcV1, dstV1)
  const srcRef = path.join(srcCharDir, "reference")
  const dstRef = path.join(dstCharDir, "reference")
  if (fs.existsSync(srcRef) && fs.statSync(srcRef).isDirectory() && !fs.existsSync(dstRef)) {
    copyDirRecursive(srcRef, dstRef)
  }

  // Register v1 in the campaign's manifest.json without overwriting existing characters.
  const manifestPath = path.join(campPortraitsDir, "manifest.json")
  let manifest: {
    campaign?: string
    characters?: Record<string, { name?: string; activeVersion?: number; versions?: Array<Record<string, unknown>> }>
  } = { campaign: campaignName, characters: {} }
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = readJson(manifestPath)
      manifest.characters ??= {}
    } catch {
      manifest = { campaign: campaignName, characters: {} }
    }
  }
  if (!manifest.characters![dstSlug]) {
    const hasUpper = fs.existsSync(path.join(dstV1, "upper.jpg"))
    const hasFull = fs.existsSync(path.join(dstV1, "fullbody.jpg"))
    let notes = "Starter portrait copied from Ready-to-Play Roster."
    let equipmentSnapshot: string[] | undefined
    const metaPath = path.join(dstV1, "meta.json")
    if (fs.existsSync(metaPath)) {
      try {
        const meta = readJson<{ notes?: string; equipmentSnapshot?: string[] }>(metaPath)
        if (meta.notes) notes = meta.notes
        if (Array.isArray(meta.equipmentSnapshot)) equipmentSnapshot = meta.equipmentSnapshot
      } catch {
        // ignore optional meta parse issues
      }
    }
    manifest.characters![dstSlug] = {
      name: targetCharacterName,
      activeVersion: 1,
      versions: [
        {
          version: 1,
          ...(hasUpper ? { upper: `${dstSlug}/v1/upper.jpg` } : {}),
          ...(hasFull ? { fullbody: `${dstSlug}/v1/fullbody.jpg` } : {}),
          ...(equipmentSnapshot ? { equipmentSnapshot } : {}),
          notes,
        },
      ],
    }
    atomicWriteFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  }
  return true
}

export interface DeployFromRosterOptions {
  name: string
  /** Optional alias for the deployed evolved instance (lets you fork a parallel/alternate run without overwriting an existing evolved hero). */
  asName?: string
  /** Explicit campaign to join (without switching the active campaign). Omit to use the active campaign when addToParty is true. */
  campaignName?: string
  /** Add the newly deployed character to the target campaign's partyMembers (default true when a campaign is named or active). */
  addToParty?: boolean
  /** Allow replacing an existing evolved character with the same target name in characters/. Default false. */
  overwrite?: boolean
  /** Optional callback to sync campaign solo-rule bennies after joining party. */
  syncBennies?: (campaign: Campaign) => void
}

export function deployFromRoster(options: DeployFromRosterOptions): {
  character: Character
  blueprint: RosterBlueprint
  addedToParty: boolean
  portraitCopied: boolean
  campaignName?: string
} {
  const blueprint = loadRosterBlueprint(options.name)
  const targetName = options.asName?.trim() || blueprint.character.name

  if (characterExists(targetName) && !options.overwrite) {
    throw new Error(
      `Evolved character "${targetName}" already exists in characters/. ` +
        `Pass asName (e.g. "${targetName} (Alt)") to branch a separate copy, snapshot first with character_snapshot, or pass overwrite: true to replace.`,
    )
  }

  // Validate target campaign before writing the character so we never leave partial state on typo.
  let targetCampaign: Campaign | null = null
  let activateOnSave = true
  if (options.campaignName?.trim()) {
    const requested = options.campaignName.trim()
    if (!campaignExistsNamed(requested)) {
      throw new Error(`No campaign named "${requested}" found. Call list_campaigns to see saved campaigns.`)
    }
    targetCampaign = loadNamedCampaign(requested)
    activateOnSave = isCampaignActive(targetCampaign.name)
  } else if (options.addToParty !== false && campaignExists()) {
    targetCampaign = loadActiveCampaign()
    activateOnSave = true
  }

  const shouldAddToParty = Boolean(targetCampaign && options.addToParty !== false)
  const clonedOpts = deepCloneCharacterOptions(blueprint.character)
  clonedOpts.name = targetName
  clonedOpts.lineage = {
    originRosterId: blueprint.id,
    originRosterName: blueprint.character.name,
    originLevel: blueprint.startingLevel,
    ...(blueprint.backstoryDraftId ? { backstoryDraftId: blueprint.backstoryDraftId } : {}),
    deployedAt: new Date().toISOString(),
    campaignsPlayed: shouldAddToParty && targetCampaign ? [targetCampaign.name] : [],
    ...(blueprint.tags?.length ? { tags: [...blueprint.tags] } : {}),
  }

  const character = Character.fromJSON(clonedOpts)
  saveCharacter(character)

  let addedToParty = false
  let portraitCopied = false
  if (shouldAddToParty && targetCampaign) {
    if (!targetCampaign.hasPartyMember(character.name)) {
      targetCampaign.addPartyMember(character.name)
    }
    if (options.syncBennies && (targetCampaign.soloRules?.benniesPerSession ?? 0) >= 1) {
      options.syncBennies(targetCampaign)
    }
    saveCampaign(targetCampaign, activateOnSave)
    addedToParty = true
    portraitCopied = copyStarterPortraitToCampaign(blueprint.id, character.name, targetCampaign.name)
    if (!portraitCopied && toKebabSlug(blueprint.character.name) !== toKebabSlug(blueprint.id)) {
      portraitCopied = copyStarterPortraitToCampaign(blueprint.character.name, character.name, targetCampaign.name)
    }
  }

  return {
    character,
    blueprint,
    addedToParty,
    portraitCopied,
    ...(targetCampaign ? { campaignName: targetCampaign.name } : {}),
  }
}

/**
 * Promotes an existing live character from `characters/` into the immutable Ready-to-Play Roster.
 * When `moveFromLive` is true (useful right after creating and polishing a fresh character with
 * spells/alignment/persona), removes the staging file from `characters/` (refusing if the character
 * is currently in the active campaign's party).
 */
export function promoteLiveCharacterToRoster(options: {
  name: string
  id?: string
  backstoryDraftId?: string
  notes?: string
  tags?: string[]
  overwrite?: boolean
  moveFromLive?: boolean
}): { blueprint: RosterBlueprint; removedFromLive: boolean } {
  const character = loadCharacterOrThrow(options.name)
  if (options.moveFromLive && campaignExists()) {
    const active = loadActiveCampaign()
    if (active.hasPartyMember(character.name)) {
      throw new Error(
        `"${character.name}" is currently in the active campaign's party ("${active.name}"). ` +
          "Omit moveFromLive (to copy into the roster while keeping them in play) or remove them from the party first.",
      )
    }
  }
  const blueprint = saveRosterBlueprint(character, {
    id: options.id,
    backstoryDraftId: options.backstoryDraftId,
    notes: options.notes,
    tags: options.tags,
    overwrite: options.overwrite,
  })
  let removedFromLive = false
  if (options.moveFromLive) {
    deleteCharacter(character.name)
    removedFromLive = true
  }
  return { blueprint, removedFromLive }
}

/* -- Append-only milestone snapshots for evolved characters -- */

function charSnapshotsDir(characterName: string): string {
  return path.join(snapshotsDir, slugifyCharacter(characterName))
}

function slugifySnapshotLabel(label: string): string {
  const clean = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
  if (!clean) throw new Error("Snapshot label must contain at least one letter or digit.")
  return clean
}

export function saveCharacterSnapshot(
  character: Character,
  options: { label: string; campaign?: string },
): CharacterSnapshot {
  const label = options.label.trim()
  if (!label) throw new Error("Snapshot label must be non-empty.")
  const charSlug = slugifyCharacter(character.name)
  const dir = path.join(snapshotsDir, charSlug)
  fs.mkdirSync(dir, { recursive: true })

  const baseId = `lv${Math.max(1, Math.trunc(character.level ?? 1))}-${slugifySnapshotLabel(label)}`
  let id = baseId
  let suffix = 2
  while (fs.existsSync(path.join(dir, `${id}.json`))) {
    id = `${baseId}-${suffix++}`
  }

  const snapshot: CharacterSnapshot = {
    kind: "character_snapshot",
    id,
    characterSlug: charSlug,
    characterName: character.name,
    label,
    savedAt: new Date().toISOString(),
    ...(options.campaign?.trim() ? { campaign: options.campaign.trim() } : {}),
    level: Math.max(1, Math.trunc(character.level ?? 1)),
    xp: character.xp,
    ...(character.lineage?.originRosterId ? { originRosterId: character.lineage.originRosterId } : {}),
    character: deepCloneCharacterOptions(character.toJSON()),
  }

  atomicWriteFileSync(path.join(dir, `${id}.json`), JSON.stringify(snapshot, null, 2))
  return snapshot
}

export function listCharacterSnapshots(characterName?: string): {
  snapshots: CharacterSnapshot[]
  skipped: string[]
} {
  const snapshots: CharacterSnapshot[] = []
  const skipped: string[] = []
  if (!fs.existsSync(snapshotsDir)) return { snapshots, skipped }

  const dirsToScan: string[] = []
  if (characterName?.trim()) {
    const targetDir = charSnapshotsDir(characterName)
    if (fs.existsSync(targetDir)) dirsToScan.push(targetDir)
  } else {
    for (const entry of fs.readdirSync(snapshotsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) dirsToScan.push(path.join(snapshotsDir, entry.name))
    }
  }

  for (const dir of dirsToScan) {
    const res = readAllRecords<CharacterSnapshot>(dir)
    skipped.push(...res.skipped)
    for (const raw of res.items) {
      try {
        if (!raw || !raw.character || typeof raw.id !== "string") {
          skipped.push("(invalid snapshot)")
          continue
        }
        Character.fromJSON(raw.character)
        snapshots.push(raw)
      } catch (err) {
        skipped.push(`${raw?.id ?? "(unknown)"}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  snapshots.sort((a, b) => a.savedAt.localeCompare(b.savedAt))
  return { snapshots, skipped }
}

export function loadCharacterSnapshot(characterName: string, snapshotId: string): CharacterSnapshot {
  const dir = charSnapshotsDir(characterName)
  const direct = path.join(dir, `${snapshotId.trim()}.json`)
  if (fs.existsSync(direct)) {
    const snap = readJson<CharacterSnapshot>(direct)
    Character.fromJSON(snap.character)
    return snap
  }
  const { snapshots } = listCharacterSnapshots(characterName)
  const needle = snapshotId.trim().toLowerCase()
  const matched = snapshots.find(
    s => s.id.toLowerCase() === needle || s.label.trim().toLowerCase() === needle,
  )
  if (matched) return matched

  const suggestion = fuzzyMatch(snapshotId, snapshots.map(s => s.id))
  throw new Error(
    `Snapshot "${snapshotId}" not found for "${characterName}".` +
      (suggestion ? ` Did you mean "${suggestion}"?` : ' Call character_snapshot with action "list" to inspect available snapshots.'),
  )
}

export function restoreCharacterSnapshot(options: {
  characterName: string
  snapshotId: string
  asName?: string
  overwrite?: boolean
}): { character: Character; snapshot: CharacterSnapshot } {
  const snapshot = loadCharacterSnapshot(options.characterName, options.snapshotId)
  const targetName = options.asName?.trim() || snapshot.characterName
  if (characterExists(targetName) && !options.overwrite) {
    throw new Error(
      `Character "${targetName}" already exists in characters/. Pass asName to restore as a branched copy, or overwrite: true to replace the live sheet.`,
    )
  }
  const cloned = deepCloneCharacterOptions(snapshot.character)
  cloned.name = targetName
  const character = Character.fromJSON(cloned)
  saveCharacter(character)
  return { character, snapshot }
}

export function snapshotSummary(s: CharacterSnapshot): CharacterSnapshotSummary {
  return {
    id: s.id,
    characterSlug: s.characterSlug,
    characterName: s.characterName,
    label: s.label,
    savedAt: s.savedAt,
    ...(s.campaign ? { campaign: s.campaign } : {}),
    level: s.level,
    xp: s.xp,
    ...(s.originRosterId ? { originRosterId: s.originRosterId } : {}),
  }
}

export function rosterBlueprintSummary(
  bp: RosterBlueprint,
  evolvedFromThis: Character[] = [],
): RosterBlueprintSummary {
  const sheet = Character.fromJSON(bp.character)
  return {
    id: bp.id,
    name: sheet.name,
    startingLevel: bp.startingLevel,
    isPlayerCharacter: sheet.isPlayerCharacter,
    ...(sheet.race ? { race: sheet.race } : {}),
    ...(sheet.characterClass ? { characterClass: sheet.characterClass } : {}),
    ...(sheet.subclass ? { subclass: sheet.subclass } : {}),
    ...(sheet.background ? { background: sheet.background } : {}),
    maxHP: sheet.maxHP,
    ac: sheet.effectiveAC(),
    ...(sheet.alignment ? { alignment: alignmentSummary(sheet.alignment).label } : {}),
    ...(bp.backstoryDraftId ? { backstoryDraftId: bp.backstoryDraftId } : {}),
    ...(bp.notes ? { notes: bp.notes } : {}),
    tags: bp.tags ? [...bp.tags] : [],
    createdAt: bp.createdAt,
    updatedAt: bp.updatedAt,
    deployedCount: evolvedFromThis.length,
    evolvedNames: evolvedFromThis.map(c => c.name),
  }
}

export function evolvedCharacterSummary(
  character: Character,
  snapshotCount = 0,
): EvolvedCharacterSummary {
  const level = Math.max(1, Math.trunc(character.level ?? 1))
  const startingLevel = Math.max(1, Math.trunc(character.lineage?.originLevel ?? level))
  return {
    name: character.name,
    isPlayerCharacter: character.isPlayerCharacter,
    level,
    startingLevel,
    levelDelta: level - startingLevel,
    xp: character.xp,
    ...(character.race ? { race: character.race } : {}),
    ...(character.characterClass ? { characterClass: character.characterClass } : {}),
    ...(character.subclass ? { subclass: character.subclass } : {}),
    ...(character.background ? { background: character.background } : {}),
    hp: character.hp,
    maxHP: character.maxHP,
    ac: character.effectiveAC(),
    ...(character.alignment ? { alignment: alignmentSummary(character.alignment).label } : {}),
    conditions: character.conditions,
    isDead: character.isDead(),
    isUnconscious: character.isUnconscious(),
    ...(character.lineage?.originRosterId ? { originRosterId: character.lineage.originRosterId } : {}),
    ...(character.lineage?.originRosterName ? { originRosterName: character.lineage.originRosterName } : {}),
    ...(character.lineage?.backstoryDraftId ? { backstoryDraftId: character.lineage.backstoryDraftId } : {}),
    ...(character.lineage?.deployedAt ? { deployedAt: character.lineage.deployedAt } : {}),
    campaignsPlayed: character.lineage?.campaignsPlayed ? [...character.lineage.campaignsPlayed] : [],
    tags: character.lineage?.tags ? [...character.lineage.tags] : [],
    snapshotCount,
    chronicleCount: character.chronicle?.length ?? 0,
    ...(character.chronicle?.length
      ? (() => {
          const last = character.chronicle[character.chronicle.length - 1]!
          return {
            latestChapter: {
              id: last.id,
              title: last.title,
              ...(last.campaign ? { campaign: last.campaign } : {}),
              ...(last.levelRange ? { levelRange: last.levelRange } : {}),
              ...(last.dates ? { dates: last.dates } : {}),
            },
          }
        })()
      : {}),
  }
}

export function buildRosterOverview(options: {
  scope?: "all" | "roster" | "evolved"
  tag?: string
} = {}): {
  readyToPlay: RosterBlueprintSummary[]
  evolved: EvolvedCharacterSummary[]
  skipped: string[]
} {
  const scope = options.scope ?? "all"
  const tagNeedle = options.tag?.trim().toLowerCase()
  const skipped: string[] = []

  const allLive = listCharacters()
  skipped.push(...allLive.skipped)

  const snapRes = listCharacterSnapshots()
  const snapCounts = new Map<string, number>()
  for (const s of snapRes.snapshots) {
    snapCounts.set(s.characterSlug, (snapCounts.get(s.characterSlug) ?? 0) + 1)
  }

  let readyToPlay: RosterBlueprintSummary[] = []
  if (scope === "all" || scope === "roster") {
    const rosterRes = listRosterBlueprints({ tag: options.tag })
    skipped.push(...rosterRes.skipped)
    readyToPlay = rosterRes.roster.map(bp => {
      const linked = allLive.characters.filter(c => c.lineage?.originRosterId === bp.id)
      return rosterBlueprintSummary(bp, linked)
    })
  }

  let evolved: EvolvedCharacterSummary[] = []
  if (scope === "all" || scope === "evolved") {
    evolved = allLive.characters
      .filter(c => !tagNeedle || (c.lineage?.tags ?? []).some(t => t.toLowerCase() === tagNeedle))
      .map(c => evolvedCharacterSummary(c, snapCounts.get(slugifyCharacter(c.name)) ?? 0))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  return { readyToPlay, evolved, skipped }
}
