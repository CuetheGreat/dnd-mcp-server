/**
 * Evolved Character Chronicle & Living Biography Exporter.
 *
 * Tracks append-only adventure chapters on evolved characters (`character.chronicle`) while
 * keeping Ready-to-Play blueprints (`roster/`) and pre-adventure origin backstories
 * (`dnd-backstory-mcp/drafts/`) strictly immutable.
 *
 * No MCP/transport imports.
 */

import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"
import { readJson } from "./atomicWrite.js"
import { worldClockView } from "./calendar.js"
import { exists as campaignExists, load as loadActiveCampaign } from "./campaignStore.js"
import { alignmentSummary, type Character, type ChronicleChapter } from "./character.js"
import { save as saveCharacter } from "./characterStore.js"
import { fuzzyMatch } from "./fuzzyMatch.js"
import { recordCampaignOnCharacter, saveCharacterSnapshot, type CharacterSnapshot } from "./rosterStore.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function cleanStringList(list?: string[]): string[] | undefined {
  if (!list) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of list) {
    const clean = raw.trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out.length ? out : undefined
}

function slugifyChapterTitle(title: string): string {
  const clean = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56)
  return clean || "chapter"
}

function activeCampaignContext(): { campaign?: string; dates?: string } {
  if (!campaignExists()) return {}
  try {
    const camp = loadActiveCampaign()
    let dates: string | undefined
    if (camp.worldClock) {
      const wc = worldClockView(camp.worldClock)
      dates = wc.festival ? `${wc.festival}, ${wc.year} ${wc.era}` : `${wc.day} ${wc.month}, ${wc.year} ${wc.era}`
    }
    return { campaign: camp.name, dates }
  } catch {
    return {}
  }
}

function defaultLevelRange(character: Character): string {
  const cur = Math.max(1, Math.trunc(character.level ?? 1))
  const start = character.lineage?.originLevel
  if (!character.chronicle?.length && start !== undefined && start < cur) {
    return `Lv ${start} -> Lv ${cur}`
  }
  return `Lv ${cur}`
}

export interface AddChronicleChapterInput {
  title: string
  summary: string
  campaign?: string
  levelRange?: string
  dates?: string
  titlesOrScars?: string[]
  notablePeople?: string[]
  signatureLoot?: string[]
  snapshotId?: string
  /** When true, also freezes a milestone snapshot via saveCharacterSnapshot and links its id onto this chapter. */
  alsoSnapshot?: boolean
  snapshotLabel?: string
}

export function appendChronicleChapter(
  character: Character,
  input: AddChronicleChapterInput,
): { chapter: ChronicleChapter; snapshot?: CharacterSnapshot } {
  const title = input.title.trim()
  const summary = input.summary.trim()
  if (!title) throw new Error("Chronicle chapter title must be non-empty.")
  if (!summary) throw new Error("Chronicle chapter summary must be non-empty.")

  const existing = character.chronicle ?? []
  const ctx = activeCampaignContext()
  const campaign = input.campaign?.trim() || ctx.campaign
  const dates = input.dates?.trim() || ctx.dates
  const levelRange = input.levelRange?.trim() || defaultLevelRange(character)

  const chapterNum = existing.length + 1
  const baseId = `ch-${chapterNum}-${slugifyChapterTitle(title)}`
  const usedIds = new Set(existing.map(c => c.id.toLowerCase()))
  let id = baseId
  let suffix = 2
  while (usedIds.has(id.toLowerCase())) {
    id = `${baseId}-${suffix++}`
  }

  const titlesOrScars = cleanStringList(input.titlesOrScars)
  const notablePeople = cleanStringList(input.notablePeople)
  const signatureLoot = cleanStringList(input.signatureLoot)

  const chapter: ChronicleChapter = {
    id,
    title,
    ...(campaign ? { campaign } : {}),
    ...(levelRange ? { levelRange } : {}),
    ...(dates ? { dates } : {}),
    summary,
    ...(titlesOrScars ? { titlesOrScars } : {}),
    ...(notablePeople ? { notablePeople } : {}),
    ...(signatureLoot ? { signatureLoot } : {}),
    ...(input.snapshotId?.trim() ? { snapshotId: input.snapshotId.trim() } : {}),
    recordedAt: new Date().toISOString(),
  }

  character.chronicle = [...existing, chapter]
  if (campaign) recordCampaignOnCharacter(character, campaign)

  let snapshot: CharacterSnapshot | undefined
  if (input.alsoSnapshot) {
    snapshot = saveCharacterSnapshot(character, {
      label: input.snapshotLabel?.trim() || title,
      campaign,
    })
    chapter.snapshotId = snapshot.id
  }

  saveCharacter(character)
  return { chapter, ...(snapshot ? { snapshot } : {}) }
}

export interface UpdateChronicleChapterInput {
  title?: string
  summary?: string
  campaign?: string
  levelRange?: string
  dates?: string
  titlesOrScars?: string[]
  notablePeople?: string[]
  signatureLoot?: string[]
  snapshotId?: string
}

export function findChronicleChapterIndex(character: Character, chapterIdOrTitle: string): number {
  const list = character.chronicle ?? []
  const needle = chapterIdOrTitle.trim().toLowerCase()
  const idx = list.findIndex(c => c.id.toLowerCase() === needle || c.title.trim().toLowerCase() === needle)
  if (idx >= 0) return idx
  const suggestion = fuzzyMatch(chapterIdOrTitle, list.flatMap(c => [c.id, c.title]))
  throw new Error(
    `Chronicle chapter "${chapterIdOrTitle}" not found on "${character.name}".` +
      (suggestion ? ` Did you mean "${suggestion}"?` : ' Call character_chronicle with action "list" to inspect chapters.'),
  )
}

export function updateChronicleChapter(
  character: Character,
  chapterIdOrTitle: string,
  patch: UpdateChronicleChapterInput,
): ChronicleChapter {
  const idx = findChronicleChapterIndex(character, chapterIdOrTitle)
  const cur = character.chronicle![idx]!
  const nextTitle = patch.title !== undefined ? patch.title.trim() : cur.title
  const nextSummary = patch.summary !== undefined ? patch.summary.trim() : cur.summary
  if (!nextTitle) throw new Error("Chronicle chapter title must be non-empty.")
  if (!nextSummary) throw new Error("Chronicle chapter summary must be non-empty.")

  const nextCampaign = patch.campaign !== undefined ? patch.campaign.trim() || undefined : cur.campaign
  const nextLevelRange = patch.levelRange !== undefined ? patch.levelRange.trim() || undefined : cur.levelRange
  const nextDates = patch.dates !== undefined ? patch.dates.trim() || undefined : cur.dates
  const nextTitles = patch.titlesOrScars !== undefined ? cleanStringList(patch.titlesOrScars) : cur.titlesOrScars
  const nextPeople = patch.notablePeople !== undefined ? cleanStringList(patch.notablePeople) : cur.notablePeople
  const nextLoot = patch.signatureLoot !== undefined ? cleanStringList(patch.signatureLoot) : cur.signatureLoot
  const nextSnapshot = patch.snapshotId !== undefined ? patch.snapshotId.trim() || undefined : cur.snapshotId

  const updated: ChronicleChapter = {
    id: cur.id,
    title: nextTitle,
    ...(nextCampaign ? { campaign: nextCampaign } : {}),
    ...(nextLevelRange ? { levelRange: nextLevelRange } : {}),
    ...(nextDates ? { dates: nextDates } : {}),
    summary: nextSummary,
    ...(nextTitles ? { titlesOrScars: nextTitles } : {}),
    ...(nextPeople ? { notablePeople: nextPeople } : {}),
    ...(nextLoot ? { signatureLoot: nextLoot } : {}),
    ...(nextSnapshot ? { snapshotId: nextSnapshot } : {}),
    recordedAt: cur.recordedAt,
  }

  const nextList = [...character.chronicle!]
  nextList[idx] = updated
  character.chronicle = nextList
  if (nextCampaign) recordCampaignOnCharacter(character, nextCampaign)
  saveCharacter(character)
  return updated
}

export function removeChronicleChapter(
  character: Character,
  chapterIdOrTitle: string,
): { removed: ChronicleChapter; remainingCount: number } {
  const idx = findChronicleChapterIndex(character, chapterIdOrTitle)
  const list = [...character.chronicle!]
  const [removed] = list.splice(idx, 1)
  character.chronicle = list.length ? list : undefined
  saveCharacter(character)
  return { removed: removed!, remainingCount: list.length }
}

/* -- Read-only Origin Backstory lookup (from sibling dnd-backstory-mcp drafts/) -- */

interface LinkedBackstoryDraft {
  id: string
  status?: string
  identity?: {
    name?: string
    species?: string
    characterClass?: string
    subclass?: string
    background?: string
    alignment?: string
    concept?: string
    setting?: string
    ruleset?: string
    startingLevel?: number
    homeland?: string
    deity?: string
    faction?: string
  }
  lifepath?: {
    dmSecrets?: Array<{ sourceTable: string; entryCode: string; text: string }>
    facts?: {
      gmSpecials?: string[]
      birthplaceAnchor?: string
      foreignOrigin?: { region?: string; settlement?: string; detail?: string }
    }
    settingSummary?: {
      settingName?: string
      homeland?: { region?: string; settlement?: string }
    }
  }
  narrative?: {
    summary?: string
    backstoryProse?: string
    voice?: string
    quirks?: string
    motivation?: string
    ideals?: string
    flaws?: string
    codeOfHonor?: string
    appearance?: string
    secrets?: string[]
    dmHooks?: string[]
  }
  npcs?: Array<{
    name: string
    role?: string
    relationship?: string
    description?: string
    dmNotes?: string
  }>
}

function backstoryDraftsDir(): string {
  const envDir = process.env.DND_BACKSTORY_DRAFTS_DIR?.trim()
  if (envDir) return envDir
  return path.resolve(repoRoot, "../dnd-backstory-mcp/drafts")
}

export function readLinkedBackstoryDraft(backstoryDraftId?: string): LinkedBackstoryDraft | null {
  if (!backstoryDraftId?.trim()) return null
  const dir = backstoryDraftsDir()
  if (!fs.existsSync(dir)) return null

  const slug = backstoryDraftId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  if (!slug) return null

  const direct = path.join(dir, `${slug}.json`)
  if (fs.existsSync(direct)) {
    try {
      return readJson<LinkedBackstoryDraft>(direct)
    } catch {
      return null
    }
  }
  return null
}

/**
 * Renders a complete Living Character Biography in Markdown combining:
 * - Current Evolved Standing (level vs. starting level, class, alignment, campaigns played)
 * - Chapter 0: Origin Story (read-only from linked dnd-backstory-mcp draft when present, never mutated)
 * - Chapters 1..N: Lived Adventure Chronicle accumulated across campaigns
 * - Moral Evolution (alignment track & shift history)
 * - Optional spoiler-gated DM Secrets inside a collapsed <details> block
 */
export function exportLivingBiography(
  character: Character,
  options: { includeOwnSecrets?: boolean; includeDmSecrets?: boolean } = {},
): {
  markdown: string
  originBackstoryLinked: boolean
  chapterCount: number
  ownSecretsCount: number
  dmSecretsCount: number
} {
  const includeOwnSecrets = options.includeOwnSecrets !== false
  const includeDmSecrets = options.includeDmSecrets !== false
  const originDraft = readLinkedBackstoryDraft(character.lineage?.backstoryDraftId)
  const level = Math.max(1, Math.trunc(character.level ?? 1))
  const startLevel = Math.max(1, Math.trunc(character.lineage?.originLevel ?? originDraft?.identity?.startingLevel ?? level))
  const levelDelta = level - startLevel
  const align = character.alignment ? alignmentSummary(character.alignment) : null
  const chapters = character.chronicle ?? []

  const lines: string[] = []
  lines.push(`# ${character.name} — Living Biography`)
  lines.push("")

  const meta: string[] = []
  if (character.race) meta.push(`**Species:** ${character.race}`)
  if (character.characterClass) {
    meta.push(`**Class:** ${character.characterClass}${character.subclass ? ` (${character.subclass})` : ""}`)
  }
  meta.push(
    levelDelta > 0
      ? `**Level:** ${level} *(started Lv ${startLevel}, +${levelDelta})*`
      : `**Level:** ${level}`,
  )
  if (character.background) meta.push(`**Background:** ${character.background}`)
  if (align) meta.push(`**Alignment:** ${align.label}`)
  if (originDraft?.identity?.homeland) meta.push(`**Homeland:** ${originDraft.identity.homeland}`)
  if (originDraft?.identity?.deity) meta.push(`**Deity:** ${originDraft.identity.deity}`)
  if (originDraft?.identity?.faction) meta.push(`**Faction:** ${originDraft.identity.faction}`)
  if (character.lineage?.originRosterName) {
    meta.push(`**Origin Blueprint:** \`${character.lineage.originRosterId ?? character.lineage.originRosterName}\``)
  }
  lines.push(meta.join(" · "))
  lines.push("")

  if (character.lineage?.campaignsPlayed?.length) {
    lines.push(`**Adventures Played:** ${character.lineage.campaignsPlayed.join(" -> ")}`)
    lines.push("")
  }

  // Chapter 0: Pre-adventure origin backstory (read-only from dnd-backstory-mcp draft when linked)
  const ownSecrets: string[] = []
  const dmSecrets: string[] = []
  if (originDraft) {
    lines.push("## Origin Story (Before Adventuring)")
    if (originDraft.identity?.concept) {
      lines.push(`> ${originDraft.identity.concept}`)
      lines.push("")
    }
    const nav = originDraft.narrative
    if (nav?.summary) {
      lines.push(nav.summary)
      lines.push("")
    }
    if (nav?.backstoryProse) {
      lines.push(nav.backstoryProse)
      lines.push("")
    }
    const personaBits: string[] = []
    if (nav?.motivation) personaBits.push(`- **Motivation:** ${nav.motivation}`)
    if (nav?.ideals) personaBits.push(`- **Ideals:** ${nav.ideals}`)
    if (nav?.codeOfHonor) personaBits.push(`- **Code of Honor:** ${nav.codeOfHonor}`)
    if (nav?.flaws) personaBits.push(`- **Flaws:** ${nav.flaws}`)
    if (nav?.voice) personaBits.push(`- **Voice:** ${nav.voice}`)
    if (nav?.quirks) personaBits.push(`- **Quirks:** ${nav.quirks}`)
    if (nav?.appearance) personaBits.push(`- **Appearance:** ${nav.appearance}`)
    if (personaBits.length) {
      lines.push(...personaBits)
      lines.push("")
    }
    if (originDraft.npcs?.length) {
      lines.push("### Key NPCs")
      for (const npc of originDraft.npcs) {
        const rel = [npc.role, npc.relationship].filter(Boolean).join(", ")
        lines.push(`- **${npc.name}**${rel ? ` (${rel})` : ""}: ${npc.description ?? ""}`)
        if (npc.dmNotes) dmSecrets.push(`**${npc.name} (DM Note):** ${npc.dmNotes}`)
      }
      lines.push("")
    }
    if (nav?.secrets?.length) {
      for (const s of nav.secrets) ownSecrets.push(s)
    }
    if (originDraft.lifepath?.dmSecrets?.length) {
      for (const s of originDraft.lifepath.dmSecrets) {
        dmSecrets.push(`**GM's Special (#${s.entryCode}, Table ${s.sourceTable}):** ${s.text}`)
      }
    }
    if (originDraft.lifepath?.facts?.gmSpecials?.length) {
      for (const s of originDraft.lifepath.facts.gmSpecials) {
        dmSecrets.push(`**GM's Special:** ${s}`)
      }
    }
    if (nav?.dmHooks?.length) {
      for (const h of nav.dmHooks) {
        dmSecrets.push(`**DM Hook:** ${h}`)
      }
    }
  } else if (character.persona) {
    const p = character.persona
    const bits: string[] = []
    if (p.motivation) bits.push(`- **Motivation:** ${p.motivation}`)
    if (p.voice) bits.push(`- **Voice:** ${p.voice}`)
    if (p.quirks) bits.push(`- **Quirks:** ${p.quirks}`)
    if (p.bondToPlayer) bits.push(`- **Bond to Party Lead:** ${p.bondToPlayer}`)
    if (bits.length) {
      lines.push("## Character Profile")
      lines.push(...bits)
      lines.push("")
    }
  }

  // Chapters 1..N: Adventure Chronicle
  lines.push("## Adventure Chronicle")
  if (chapters.length === 0) {
    lines.push("*No adventure chapters recorded yet. Record chapters with `character_chronicle` (`action: \"add\"`) after completing an adventure or major turning point.*")
    lines.push("")
  } else {
    chapters.forEach((ch, idx) => {
      lines.push(`### Chapter ${idx + 1}: ${ch.title}`)
      const subBits: string[] = []
      if (ch.campaign) subBits.push(`**Campaign:** ${ch.campaign}`)
      if (ch.levelRange) subBits.push(`**Level:** ${ch.levelRange}`)
      if (ch.dates) subBits.push(`**Dates:** ${ch.dates}`)
      if (ch.snapshotId) subBits.push(`**Snapshot:** \`${ch.snapshotId}\``)
      if (subBits.length) {
        lines.push(subBits.join(" · "))
        lines.push("")
      }
      lines.push(ch.summary)
      lines.push("")
      if (ch.titlesOrScars?.length) lines.push(`- **Titles, Vows & Scars:** ${ch.titlesOrScars.join("; ")}`)
      if (ch.notablePeople?.length) lines.push(`- **Notable People:** ${ch.notablePeople.join("; ")}`)
      if (ch.signatureLoot?.length) lines.push(`- **Signature Loot:** ${ch.signatureLoot.join("; ")}`)
      if (ch.titlesOrScars?.length || ch.notablePeople?.length || ch.signatureLoot?.length) {
        lines.push("")
      }
    })
  }

  // Moral Evolution (alignment history)
  if (align && align.history.length > 0) {
    lines.push("## Moral Evolution")
    lines.push(`Current standing: **${align.label}** (Law/Chaos ${align.lawChaos >= 0 ? "+" : ""}${align.lawChaos}, Good/Evil ${align.goodEvil >= 0 ? "+" : ""}${align.goodEvil}).`)
    lines.push("")
    for (const h of align.history) {
      const deltas: string[] = []
      if (h.lawDelta) deltas.push(`Law/Chaos ${h.lawDelta > 0 ? "+" : ""}${h.lawDelta}`)
      if (h.goodDelta) deltas.push(`Good/Evil ${h.goodDelta > 0 ? "+" : ""}${h.goodDelta}`)
      lines.push(`- ${h.at ? `*(${h.at})* ` : ""}${h.reason}${deltas.length ? ` (${deltas.join(", ")})` : ""}`)
    }
    lines.push("")
  }

  // Tier 2: Player's own personal secrets (known to this character & DM, hidden from other party members)
  if (includeOwnSecrets && ownSecrets.length > 0) {
    lines.push("<details>")
    lines.push(`<summary>Player Own Secrets — ${character.name} &amp; DM only (open if playing as ${character.name})</summary>`)
    lines.push("")
    for (const s of ownSecrets) lines.push(`- ${s}`)
    lines.push("")
    lines.push("</details>")
    lines.push("")
  }

  // Tier 3: Spoiler-safe DM-only secrets block (unknown even to this character)
  if (includeDmSecrets && dmSecrets.length > 0) {
    lines.push("<details>")
    lines.push(`<summary>DM Secrets (spoilers — unknown to ${character.name})</summary>`)
    lines.push("")
    for (const s of dmSecrets) lines.push(`- ${s}`)
    lines.push("")
    lines.push("</details>")
    lines.push("")
  }

  return {
    markdown: lines.join("\n").trimEnd() + "\n",
    originBackstoryLinked: Boolean(originDraft),
    chapterCount: chapters.length,
    ownSecretsCount: ownSecrets.length,
    dmSecretsCount: dmSecrets.length,
  }
}
