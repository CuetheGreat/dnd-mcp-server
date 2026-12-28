import "./testDataDir.js"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"

const tmpDraftsDir = fs.mkdtempSync(path.join(os.tmpdir(), "dnd-chronicle-drafts-"))
process.env.DND_BACKSTORY_DRAFTS_DIR = tmpDraftsDir

const { Character } = await import("./character.js")
const { buildCharacterFromSRD, levelUpTo } = await import("./characterBuilder.js")
const characterStore = await import("./characterStore.js")
const campaignStore = await import("./campaignStore.js")
const rosterStore = await import("./rosterStore.js")
const chronicle = await import("./chronicle.js")
const partySheet = await import("./partySheet.js")

function makePaladin(name: string, level = 3) {
  const built = buildCharacterFromSRD({
    name,
    species: "Human",
    class: "Fighter",
    background: "Soldier",
    abilityScores: { str: 15, dex: 12, con: 14, int: 10, wis: 13, cha: 8 },
    abilityScoreIncrease: { str: 2, con: 1 },
    skillProficiencies: ["Athletics", "Perception"],
    backgroundToolChoice: "Dice Set",
    classEquipmentChoice: "A",
    backgroundEquipmentChoice: "A",
  })
  const c = new Character({ ...built, isPlayerCharacter: true })
  if (level > 1) {
    levelUpTo(c, level, {
      subclass: level >= 3 ? "Champion" : undefined,
      feats: level >= 4 ? [{ level: 4, featChoice: "Ability Score Improvement", abilityScoreIncrease: { str: 2 } }] : undefined,
    })
  }
  return c
}

describe("character chronicle & living biography export", () => {
  const originDraftPath = path.join(tmpDraftsDir, "ser-daven-ash.json")
  const originDraftJson = JSON.stringify({
    id: "ser-daven-ash",
    status: "ready",
    identity: {
      name: "Ser Daven Ash",
      species: "Human",
      characterClass: "Fighter",
      startingLevel: 3,
      homeland: "Waterdeep",
      deity: "Torm",
      concept: "Disgraced gate-warden seeking to redeem his banner.",
    },
    lifepath: {
      dmSecrets: [{ sourceTable: "104b", entryCode: "104b", text: "Secretly watched by a Black Network recruiter." }],
    },
    narrative: {
      summary: "Raised on the Dock Ward flagstones before swearing his shield to Torm.",
      backstoryProse: "Three winters guarding the Trollwall taught Daven never to trust an easy bargain.",
      motivation: "Clear his late sister's ledger debt.",
      voice: "Clipped, steady, counts steps when nervous.",
      secrets: ["Quietly keeps his sister's hidden customs ledger inside his boot heel."],
      dmHooks: ["The merchant who framed his sister lives in Luskan."],
    },
    npcs: [
      {
        name: "Brenn Kestrel",
        role: "Mentor",
        relationship: "Retired sergeant",
        description: "One-eyed halberdier who keeps Daven's spare cloak.",
        dmNotes: "Knows who forged the ledger.",
      },
    ],
  }, null, 2)

  before(() => {
    fs.writeFileSync(originDraftPath, originDraftJson, "utf8")
    campaignStore.startCampaign("The Strange and Delightful Emporium")
    const camp = campaignStore.load()
    camp.setWorldClock({ year: 1492, month: 6, day: 14, hour: 18 })
    campaignStore.save(camp)
  })

  after(() => {
    fs.rmSync(tmpDraftsDir, { recursive: true, force: true })
  })

  test("appends lived chapters with Harptos dates & linked snapshot without mutating blueprint or origin draft", () => {
    // Save fresh Level 3 Ready-to-Play blueprint linked to origin backstory draft
    const freshLv3 = makePaladin("Ser Daven Ash", 3)
    rosterStore.saveRosterBlueprint(freshLv3, {
      backstoryDraftId: "ser-daven-ash",
      notes: "Level 3 starter hero",
      tags: ["fighter", "level-3"],
    })

    // Deploy clone into active campaign and evolve from Lv 3 -> Lv 5
    rosterStore.deployFromRoster({ name: "Ser Daven Ash", addToParty: true })
    const live = characterStore.loadOrThrow("Ser Daven Ash")
    levelUpTo(live, 5, {
      feats: [{ level: 4, featChoice: "Ability Score Improvement", abilityScoreIncrease: { str: 2 } }],
    })
    live.setAlignment({ preset: "Lawful Good" })
    live.shiftAlignment({ goodDelta: 8, reason: "Shielded trapped customers from the collapsing vault" })
    characterStore.save(live)

    // Append Chapter 1 with auto-filled campaign, Harptos date, Lv 3 -> Lv 5 range, and linked snapshot
    const { chapter: ch1, snapshot } = chronicle.appendChronicleChapter(live, {
      title: "The Velvet Vault",
      summary: "Broke the curator's curse and escorted three captives safely out before the Emporium vanished.",
      titlesOrScars: ["Scar across left brow from animated porcelain", "Keeper of the Brass Bell"],
      notablePeople: ["Maren the Locksmith (ally)"],
      signatureLoot: ["Lantern of True Flame"],
      alsoSnapshot: true,
    })

    assert.equal(ch1.campaign, "The Strange and Delightful Emporium")
    assert.equal(ch1.levelRange, "Lv 3 -> Lv 5")
    assert.equal(ch1.dates, "14 Kythorn, 1492 DR")
    assert.ok(snapshot)
    assert.equal(ch1.snapshotId, snapshot.id)

    // Append Chapter 2, update it, and check persistence
    const { chapter: ch2 } = chronicle.appendChronicleChapter(live, {
      title: "Road to Lethchauntos",
      campaign: "The Lost Library of Lethchauntos",
      levelRange: "Lv 5 -> Lv 6",
      summary: "Crossed the moorlands in driving sleet to reach the sunken library steps.",
    })
    const updatedCh2 = chronicle.updateChronicleChapter(live, ch2.id, {
      notablePeople: ["Archivist Oren (wary scholar)"],
    })
    assert.deepEqual(updatedCh2.notablePeople, ["Archivist Oren (wary scholar)"])

    // Blueprint in roster/ MUST remain 100% untouched and chapter-free!
    const bp = rosterStore.loadRosterBlueprint("Ser Daven Ash")
    assert.equal(bp.startingLevel, 3)
    assert.equal(bp.character.chronicle, undefined)
    // Origin backstory draft file MUST remain byte-for-byte untouched!
    assert.equal(fs.readFileSync(originDraftPath, "utf8"), originDraftJson)

    // Evolved overview & live Party Sheet surface chronicle count and chapters
    const overview = rosterStore.buildRosterOverview({ scope: "evolved" })
    const ev = overview.evolved.find(c => c.name === "Ser Daven Ash")
    assert.ok(ev)
    assert.equal(ev.chronicleCount, 2)
    assert.equal(ev.latestChapter?.title, "Road to Lethchauntos")
    assert.deepEqual(ev.campaignsPlayed, ["The Strange and Delightful Emporium", "The Lost Library of Lethchauntos"])

    const sheetPayload = partySheet.buildPartySheetPayload()
    const member = sheetPayload.party?.find(m => m.sheet.name === "Ser Daven Ash")
    assert.equal(member?.sheet.chronicle?.length, 2)

    // Living Biography export stitches Chapter 0 (origin draft) + Chapters 1..2 + Moral Evolution + TWO separate secret blocks
    const bio = chronicle.exportLivingBiography(characterStore.loadOrThrow("Ser Daven Ash"), { includeOwnSecrets: true, includeDmSecrets: true })
    assert.equal(bio.originBackstoryLinked, true)
    assert.equal(bio.chapterCount, 2)
    assert.equal(bio.ownSecretsCount, 1)
    assert.equal(bio.dmSecretsCount, 3)
    assert.match(bio.markdown, /# Ser Daven Ash — Living Biography/)
    assert.match(bio.markdown, /\*\*Level:\*\* 5 \*\(started Lv 3, \+2\)\*/)
    assert.match(bio.markdown, /## Origin Story \(Before Adventuring\)/)
    assert.match(bio.markdown, /### Key NPCs/)
    assert.doesNotMatch(bio.markdown, /Key NPCs Saved/)
    assert.match(bio.markdown, /### Chapter 1: The Velvet Vault/)
    assert.match(bio.markdown, /### Chapter 2: Road to Lethchauntos/)
    assert.match(bio.markdown, /## Moral Evolution/)
    assert.match(bio.markdown, /<details>\n<summary>Player Own Secrets — Ser Daven Ash &amp; DM only \(open if playing as Ser Daven Ash\)<\/summary>/)
    assert.match(bio.markdown, /customs ledger/)
    assert.match(bio.markdown, /<details>\n<summary>DM Secrets \(spoilers — unknown to Ser Daven Ash\)<\/summary>/)
    assert.match(bio.markdown, /Black Network recruiter/)

    // Player-only export keeps Player Own Secrets while omitting DM Secrets
    const playerBio = chronicle.exportLivingBiography(characterStore.loadOrThrow("Ser Daven Ash"), { includeOwnSecrets: true, includeDmSecrets: false })
    assert.match(playerBio.markdown, /customs ledger/)
    assert.doesNotMatch(playerBio.markdown, /Black Network recruiter/)

    // Public export omits BOTH secret blocks
    const publicBio = chronicle.exportLivingBiography(characterStore.loadOrThrow("Ser Daven Ash"), { includeOwnSecrets: false, includeDmSecrets: false })
    assert.doesNotMatch(publicBio.markdown, /<details>/)
    assert.doesNotMatch(publicBio.markdown, /customs ledger/)
    assert.doesNotMatch(publicBio.markdown, /Black Network recruiter/)

    // Removing a chapter leaves remaining chapters intact
    const rm = chronicle.removeChronicleChapter(characterStore.loadOrThrow("Ser Daven Ash"), ch2.id)
    assert.equal(rm.removed.title, "Road to Lethchauntos")
    assert.equal(rm.remainingCount, 1)
  })

  test("exports cleanly for a legacy character with no linked backstory draft", () => {
    const legacy = new Character({
      name: "Old Kai",
      abilityScores: { str: 10, dex: 14, con: 12, int: 10, wis: 12, cha: 10 },
      maxHP: 12,
      ac: 13,
      characterClass: "Rogue",
      race: "Human",
      level: 2,
      isPlayerCharacter: true,
    })
    characterStore.save(legacy)
    chronicle.appendChronicleChapter(legacy, {
      title: "Fog Over the Fen",
      summary: "Recovered the drowned bell from the sunken causeway.",
    })
    const bio = chronicle.exportLivingBiography(characterStore.loadOrThrow("Old Kai"))
    assert.equal(bio.originBackstoryLinked, false)
    assert.equal(bio.chapterCount, 1)
    assert.match(bio.markdown, /Fog Over the Fen/)
  })
})
