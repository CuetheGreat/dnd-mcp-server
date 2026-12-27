import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { Campaign } from "./campaign.js"
import { generateVillainAndLair } from "./villainGenerator.js"

describe("villainGenerator", () => {
  test("deduces matching villain archetype from gathered campaign clues", () => {
    const res = generateVillainAndLair(
      {
        partyLevel: 4,
        clues: ["Ancient bone charms piled outside the sunken crypt", "A blood-stained bell clapper"],
      },
      () => 0.1,
    )
    assert.equal(res.deducedFromClues, true)
    assert.match(res.archetype, /Necromancer/i)
    assert.ok(res.matchedClueKeywords.includes("crypt"))
    assert.equal(res.suggestedCrBand, "CR 3-5")
    assert.ok(res.exploitableFlaw.length > 10)
    assert.ok(res.likeableTrait.length > 10)
    assert.equal(res.lair.terrainFeatures.length, 3)
  })

  test("generated arcPreview injects cleanly into Campaign.addArc", () => {
    const res = generateVillainAndLair({ partyLevel: 8, archetypeHint: "smuggler ledger bribe" }, () => 0.25)
    assert.match(res.archetype, /Syndicate/i)
    assert.equal(res.suggestedCrBand, "CR 6-10")

    const c = new Campaign({ name: "Villain Arc Test" })
    c.addArc(res.arcPreview)
    assert.equal(c.npcs.length, 1)
    assert.equal(c.npcs[0].nameKnown, false)
    assert.equal(c.locations.length, 1)
    assert.equal(c.quests.length, 1)
    assert.equal(c.quests[0].escalationStages?.length, 4)
    assert.equal(c.secrets.length, 1)
  })
})
