import "./testDataDir.js"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"

const tmpAssetsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dnd-roster-assets-"))
const tmpCampaignsDir = path.join(tmpAssetsRoot, "campaigns")
const tmpRosterPortraitsDir = path.join(tmpAssetsRoot, "roster", "portraits")
process.env.DND_MCP_CAMPAIGNS_DIR = tmpCampaignsDir
process.env.DND_MCP_ROSTER_PORTRAITS_DIR = tmpRosterPortraitsDir

const { Character } = await import("./character.js")
const { buildCharacterFromSRD, levelUpTo } = await import("./characterBuilder.js")
const characterStore = await import("./characterStore.js")
const campaignStore = await import("./campaignStore.js")
const rosterStore = await import("./rosterStore.js")
const partySheet = await import("./partySheet.js")

function makeFighter(name: string, level = 1) {
  const built = buildCharacterFromSRD({
    name,
    species: "Human",
    class: "Fighter",
    background: "Soldier",
    abilityScores: { str: 15, dex: 13, con: 14, int: 10, wis: 12, cha: 8 },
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

describe("rosterStore (immutable Ready-to-Play blueprints + evolved characters + snapshots)", () => {
  before(() => {
    campaignStore.startCampaign("Active Main Campaign")
    campaignStore.startCampaign("Side Module")
    campaignStore.switchCampaign("Active Main Campaign")
  })

  after(() => {
    fs.rmSync(tmpAssetsRoot, { recursive: true, force: true })
  })

  test("preserves higher-than-level-1 blueprints immutably while evolved clones advance", () => {
    // Freshly generated Level 5 blueprint (NOT limited to Level 1!)
    const freshLv5 = makeFighter("Talia Vance", 5)
    const bp = rosterStore.saveRosterBlueprint(freshLv5, {
      backstoryDraftId: "talia-vance",
      notes: "Veteran shield-bearer ready for Tier 2 modules",
      tags: ["fighter", "tier-2", "level-5"],
    })
    assert.equal(bp.startingLevel, 5)
    assert.equal(bp.character.level, 5)
    assert.equal(characterStore.exists("Talia Vance"), false)

    // Seed a starter v1 portrait under roster/portraits/talia-vance/v1/
    const starterV1 = path.join(tmpRosterPortraitsDir, "talia-vance", "v1")
    fs.mkdirSync(starterV1, { recursive: true })
    fs.writeFileSync(path.join(starterV1, "upper.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    fs.writeFileSync(path.join(starterV1, "meta.json"), JSON.stringify({ notes: "Starter steel mail" }))

    // Deploy into the INACTIVE campaign ("Side Module") without switching active campaign!
    const deployed = rosterStore.deployFromRoster({
      name: "Talia Vance",
      campaignName: "Side Module",
      addToParty: true,
    })
    assert.equal(deployed.addedToParty, true)
    assert.equal(deployed.campaignName, "Side Module")
    assert.equal(deployed.portraitCopied, true)
    assert.equal(campaignStore.getActiveName(), "Active Main Campaign")
    assert.ok(campaignStore.loadNamed("Side Module").hasPartyMember("Talia Vance"))
    assert.equal(campaignStore.load().hasPartyMember("Talia Vance"), false)
    assert.ok(fs.existsSync(path.join(tmpCampaignsDir, "side-module", "portraits", "talia-vance", "v1", "upper.jpg")))

    // Mutate the evolved instance heavily (level up 5 -> 7, damage, loot, gold, alignment)
    const live = characterStore.loadOrThrow("Talia Vance")
    levelUpTo(live, 7, {
      feats: [{ level: 6, featChoice: "Ability Score Improvement", abilityScoreIncrease: { con: 2 } }],
    })
    live.takeDamage(12)
    live.gold += 250
    live.setAlignment({ preset: "Lawful Good" })
    rosterStore.recordCampaignOnCharacter(live, "Active Main Campaign")
    characterStore.save(live)

    // Original Level 5 blueprint MUST be 100% untouched!
    const reloadedBp = rosterStore.loadRosterBlueprint("Talia Vance")
    assert.equal(reloadedBp.startingLevel, 5)
    assert.equal(reloadedBp.character.level, 5)
    assert.equal(reloadedBp.character.hp, freshLv5.maxHP)
    assert.equal(reloadedBp.character.gold, freshLv5.gold)
    assert.equal(reloadedBp.character.alignment, undefined)

    // Overview links readyToPlay <-> evolved with accurate levelDelta (+2 from Lv 5 -> Lv 7)
    const overview = rosterStore.buildRosterOverview({ scope: "all" })
    const bpSummary = overview.readyToPlay.find(r => r.id === "talia_vance")
    const evSummary = overview.evolved.find(c => c.name === "Talia Vance")
    assert.ok(bpSummary)
    assert.equal(bpSummary.startingLevel, 5)
    assert.equal(bpSummary.deployedCount, 1)
    assert.deepEqual(bpSummary.evolvedNames, ["Talia Vance"])
    assert.ok(evSummary)
    assert.equal(evSummary.startingLevel, 5)
    assert.equal(evSummary.level, 7)
    assert.equal(evSummary.levelDelta, 2)
    assert.deepEqual(evSummary.campaignsPlayed, ["Side Module", "Active Main Campaign"])
    assert.equal(evSummary.originRosterId, "talia_vance")
    assert.equal(evSummary.backstoryDraftId, "talia-vance")
  })

  test("refuses accidental overwrite on deploy and supports alternate-timeline branching via asName", () => {
    assert.throws(
      () => rosterStore.deployFromRoster({ name: "Talia Vance", addToParty: false }),
      /already exists/i,
    )
    const alt = rosterStore.deployFromRoster({
      name: "Talia Vance",
      asName: "Talia Vance (Alt)",
      addToParty: false,
    })
    assert.equal(alt.character.name, "Talia Vance (Alt)")
    assert.equal(alt.character.level, 5)
    assert.equal(alt.character.lineage?.originRosterId, "talia_vance")
    assert.equal(alt.character.lineage?.originRosterName, "Talia Vance")
    assert.equal(alt.character.lineage?.originLevel, 5)

    const overview = rosterStore.buildRosterOverview({ scope: "all", tag: "tier-2" })
    assert.equal(overview.readyToPlay.length, 1)
    assert.equal(overview.readyToPlay[0]!.deployedCount, 2)
  })

  test("promotes a customized live character with moveFromLive: true and blocks if in active party", () => {
    const freshLv3 = makeFighter("Bram Hollow", 3)
    freshLv3.setAlignment({ preset: "Neutral Good" })
    characterStore.save(freshLv3)

    // Promote and clear staging sheet from characters/
    const { blueprint, removedFromLive } = rosterStore.promoteLiveCharacterToRoster({
      name: "Bram Hollow",
      notes: "Polished Lv 3 Champion",
      moveFromLive: true,
    })
    assert.equal(removedFromLive, true)
    assert.equal(blueprint.startingLevel, 3)
    assert.equal(characterStore.exists("Bram Hollow"), false)
    assert.equal(rosterStore.rosterBlueprintExists("Bram Hollow"), true)

    // Deploy into active party, then verify moveFromLive refuses while in active party
    rosterStore.deployFromRoster({ name: "Bram Hollow", addToParty: true })
    assert.throws(
      () => rosterStore.promoteLiveCharacterToRoster({ name: "Bram Hollow", overwrite: true, moveFromLive: true }),
      /currently in the active campaign/i,
    )
  })

  test("saves append-only milestone snapshots and restores as branch or overwrite", () => {
    const live = characterStore.loadOrThrow("Talia Vance")
    const s1 = rosterStore.saveCharacterSnapshot(live, { label: "Post Side Module", campaign: "Side Module" })
    // Same label a second time auto-suffixes rather than overwriting s1!
    const s2 = rosterStore.saveCharacterSnapshot(live, { label: "Post Side Module", campaign: "Side Module" })
    assert.notEqual(s1.id, s2.id)
    assert.equal(s1.level, 7)

    const listed = rosterStore.listCharacterSnapshots("Talia Vance")
    assert.equal(listed.snapshots.length, 2)

    // Advance live further, then branch-restore s1
    live.gold += 999
    characterStore.save(live)
    const branched = rosterStore.restoreCharacterSnapshot({
      characterName: "Talia Vance",
      snapshotId: s1.id,
      asName: "Talia Checkpoint",
    })
    assert.equal(branched.character.gold, s1.character.gold)
    assert.equal(characterStore.loadOrThrow("Talia Vance").gold, live.gold)

    // Party sheet payload exposes both readyToPlay and evolved shelves + reacts to roster hash changes
    const payload = partySheet.buildPartySheetPayload()
    assert.ok(payload.roster)
    assert.ok(payload.roster.readyToPlay.some(r => r.name === "Talia Vance" && r.startingLevel === 5))
    assert.ok(payload.roster.evolved.some(e => e.name === "Talia Vance" && e.snapshotCount === 2))
  })
})
