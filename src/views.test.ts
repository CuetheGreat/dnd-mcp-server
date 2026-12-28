import "./testDataDir.js"
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { Campaign } from "./campaign.js"
import { Character } from "./character.js"
import { save } from "./characterStore.js"
import { Encounter } from "./encounter.js"
import { campaignView, characterView, encounterView, partyView } from "./views.js"

const scores = { str: 10, dex: 14, con: 10, int: 10, wis: 10, cha: 10 }

describe("views", () => {
  test("campaignView hides secrets, unlearned NPC names/motives/hidden dispositions, DM notes/threats, and hidden atlas links when withSecrets is false", () => {
    const campaign = new Campaign({ name: "Views" })
    campaign.addSecret("the well is cursed")
    campaign.upsertNPC("Lord Malakor", {
      description: "Cloaked figure",
      disposition: "hostile (hidden)",
      motive: "Steal the crown",
      dmNotes: "DC 18 Insight reveals his true agenda",
      statBlock: "vampire",
      nameKnown: false,
      alias: "Hooded Stranger",
    })
    campaign.upsertLocation("Sunken Mill", {
      description: "A rotting mill on stilts",
      notes: "Secret tunnel behind the wheel leads to the hag lair",
    })
    campaign.addQuest({
      name: "The Fen's Bargain",
      status: "active",
      notes: "Find the missing villagers",
      villain: "Grizelda",
      escalationStages: ["Villagers vanish", "The marsh rises"],
      escalationStage: 1,
    })
    campaign.atlas = {
      activeMapId: "secret-lair",
      maps: [
        {
          id: "fen",
          name: "Fen",
          scope: "region",
          parentMapId: "secret-lair",
          pins: [
            { id: "inn", name: "Inn", x: 10, y: 10, kind: "tavern", status: "visited", childMapId: "secret-lair" },
            { id: "lair", name: "Hag Lair", x: 90, y: 90, kind: "dungeon", status: "hidden" },
          ],
          routes: [
            { id: "inn--lair", from: "inn", to: "lair", kind: "secret", discovered: false },
          ],
        },
        {
          id: "secret-lair",
          name: "Hidden Lair",
          scope: "dungeon",
          pins: [{ id: "altar", name: "Altar", x: 50, y: 50, kind: "dungeon", status: "hidden" }],
          routes: [],
        },
      ],
    }
    assert.deepEqual(campaignView(campaign).unrevealedSecrets, ["the well is cursed"])
    const safeBrief = campaignView(campaign, { withSecrets: false }) as {
      npcs: { name: string; disposition: string; motive?: string }[]
      activeQuests: { name: string; escalation?: string }[]
    }
    assert.equal("unrevealedSecrets" in safeBrief, false)
    assert.equal(safeBrief.npcs[0].name, "Hooded Stranger")
    assert.equal(safeBrief.npcs[0].disposition, "unknown")
    assert.equal("motive" in safeBrief.npcs[0], false)
    assert.equal("escalation" in safeBrief.activeQuests[0], false)

    assert.equal(campaignView(campaign, { detail: "full" }).secrets?.length, 1)
    const safeFull = campaignView(campaign, { detail: "full", withSecrets: false }) as {
      npcs: { name: string; disposition: string; motive?: string }[]
      locations: { name: string; notes?: string }[]
      quests: { name: string; villain?: string; escalationStages?: string[]; escalationStage?: number }[]
      atlas: { activeMapId?: string; maps: { id: string; parentMapId?: string; pins: { id: string; childMapId?: string }[]; routes: unknown[] }[] }
    }
    assert.equal("secrets" in safeFull, false)
    assert.equal(safeFull.npcs[0].name, "Hooded Stranger")
    assert.equal(safeFull.npcs[0].disposition, "unknown")
    assert.equal("motive" in safeFull.npcs[0], false)
    assert.equal("dmNotes" in safeFull.npcs[0], false)
    assert.equal("statBlock" in safeFull.npcs[0], false)
    assert.equal("notes" in safeFull.locations[0], false)
    assert.equal("villain" in safeFull.quests[0], false)
    assert.equal("escalationStages" in safeFull.quests[0], false)
    assert.equal("escalationStage" in safeFull.quests[0], false)
    assert.equal(safeFull.atlas.activeMapId, "fen")
    assert.deepEqual(safeFull.atlas.maps.map(m => m.id), ["fen"])
    assert.equal("parentMapId" in safeFull.atlas.maps[0], false)
    assert.deepEqual(safeFull.atlas.maps[0].pins.map(p => p.id), ["inn"])
    assert.equal("childMapId" in safeFull.atlas.maps[0].pins[0], false)
    assert.deepEqual(safeFull.atlas.maps[0].routes, [])
  })

  test("campaignView full cuts the log to its last entries unless fullLog (and handles limit: 0)", () => {
    const campaign = new Campaign({ name: "Views Log" })
    for (let i = 0; i < 5; i++) campaign.addLogEntry(`entry ${i}`)
    const full = campaignView(campaign, { detail: "full", limit: 2 }) as { log: { text: string }[]; logTotalCount: number }
    assert.deepEqual(full.log.map(e => e.text), ["entry 3", "entry 4"])
    assert.equal(full.logTotalCount, 5)
    assert.deepEqual((campaignView(campaign, { detail: "full", limit: 0 }) as { log: unknown[] }).log, [])
    assert.equal((campaignView(campaign, { detail: "full", limit: 2, fullLog: true }) as { log: unknown[] }).log.length, 5)
  })

  test("partyView resolves saved members and lists the missing", () => {
    save(new Character({ name: "View Hero", abilityScores: scores, maxHP: 9, ac: 12 }))
    const campaign = new Campaign({ name: "Views Party", partyMembers: ["View Hero", "Ghost"] })
    const { roster, skipped } = partyView(campaign)
    assert.deepEqual(roster.map(r => r.name), ["View Hero"])
    assert.equal(skipped.length, 1)
  })

  test("characterView and encounterView add computed status and strip private persona when requested", () => {
    const character = new Character({
      name: "View Rogue",
      abilityScores: scores,
      maxHP: 9,
      ac: 12,
      persona: {
        voice: "dry wit",
        journal: "Secretly suspects the ferryman",
        bonds: { Mira: { stance: "wary", note: "guarded respect" } },
      },
    })
    const dmView = characterView(character)
    assert.equal(dmView.effectiveAC, 12)
    assert.equal(dmView.persona?.journal, "Secretly suspects the ferryman")
    assert.deepEqual(dmView.persona?.bonds, { Mira: { stance: "wary", note: "guarded respect" } })

    const playerView = characterView(character, { withPrivatePersona: false })
    assert.equal(playerView.effectiveAC, 12)
    assert.equal(playerView.persona?.voice, "dry wit")
    assert.equal("journal" in (playerView.persona ?? {}), false)
    assert.equal("bonds" in (playerView.persona ?? {}), false)

    const encounter = new Encounter([{ name: "Rat", hp: 1, maxHp: 1, ac: 10, initiative: 5, isPersistedCharacter: false, xp: 10 }])
    const view = encounterView(encounter)
    assert.equal(view.currentTurn.name, "Rat")
    assert.equal(view.combatOver, true)
  })
})

describe("DM rulings", () => {
  test("stay in the log but out of the session brief", async () => {
    const { RULING_PREFIX } = await import("./campaign.js")
    const campaign = new Campaign({ name: "Views Rulings" })
    campaign.addLogEntry("the bridge fell")
    campaign.addLogEntry(RULING_PREFIX + "Mira was given a Ring of Protection")
    assert.deepEqual(campaignView(campaign).recentLog.map((e: { text: string }) => e.text), ["the bridge fell"])
    assert.equal(campaign.log.length, 2)
  })
})
