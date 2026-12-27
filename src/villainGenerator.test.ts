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
    // Spoiler quarantine: player-visible quest title and Atlas location description must never leak the unlearned villain's proper name
    assert.equal(c.quests[0].name.includes(res.name), false)
    assert.equal(c.locations[0].description.includes(res.name), false)
    assert.ok(c.locations[0].notes?.includes(res.name))
    assert.equal(c.quests[0].escalationStages?.length, 4)
    assert.equal(c.secrets.length, 1)

    // Generating a second villain avoids echoing taken names and deduplicates duplicate quest titles cleanly
    const res2 = generateVillainAndLair(
      {
        partyLevel: 8,
        archetypeHint: "smuggler ledger bribe",
        takenNames: [res.name, "Milo Corvus"],
        existingQuestNames: c.quests.map(q => q.name),
      },
      () => 0.25,
    )
    assert.notEqual(res2.name, res.name)
    assert.equal(res2.name.toLowerCase().includes("corvus"), false)
    assert.doesNotThrow(() => c.addArc(res2.arcPreview))
    assert.equal(c.quests.length, 2)
  })

  test("uses whole-word clue matching so common words like showing/started/defending/fortune do not trigger false archetypes", () => {
    const res = generateVillainAndLair(
      {
        partyLevel: 3,
        clues: ["Witnesses were showing fear, started defending their fortune, and washed the beggar's coat"],
      },
      () => 0.1,
    )
    assert.equal(res.deducedFromClues, false)
    assert.deepEqual(res.matchedClueKeywords, [])
  })
})
