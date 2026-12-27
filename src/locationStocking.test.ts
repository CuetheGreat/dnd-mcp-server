import "./testDataDir.js"
import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { partyTierForLevel, resolveTierFormulas, rollProceduralTrap, STOCK_CONTEXTS, stockLocation } from "./locationStocking.js"

const seq = (...xs: number[]) => () => xs.shift() ?? 0

describe("locationStocking", () => {
  test("maps party levels 1..20 into standard 5e tiers 1..4", () => {
    assert.equal(partyTierForLevel(1), 1)
    assert.equal(partyTierForLevel(4), 1)
    assert.equal(partyTierForLevel(5), 2)
    assert.equal(partyTierForLevel(10), 2)
    assert.equal(partyTierForLevel(11), 3)
    assert.equal(partyTierForLevel(17), 4)
  })

  test("rollProceduralTrap scales DCs and damage dice by tier", () => {
    const t1 = rollProceduralTrap(1, seq(0, 0, 0.95, 0, 0)) // deadly tier 1 -> 4d10
    const t3 = rollProceduralTrap(3, seq(0, 0, 0.95, 0, 0)) // deadly tier 3 -> 18d10
    assert.equal(t1.severity, "deadly")
    assert.equal(t1.damageDice, "4d10")
    assert.equal(t3.damageDice, "18d10")
    assert.ok(t3.detectionDc > t1.detectionDc)
    assert.ok(t3.saveDc > t1.saveDc)
  })

  test("stocks all 8 contexts cleanly with 6 parallel d12 channels", () => {
    for (const context of STOCK_CONTEXTS) {
      const res = stockLocation({ context, partyLevel: 6, terrain: "swamp" }, () => 0.9)
      assert.equal(res.context, context)
      assert.equal(res.tier, 2)
      assert.equal(res.dice6d12.architecture, 11)
      assert.ok(res.architecture.description.length > 5)
      assert.ok(res.summaryLine.includes(context))
    }
  })

  test("triggers clue, trap, hoard hook, and wildcard event on high d12 channels", () => {
    const res = stockLocation(
      { context: "dungeon_special_room", partyLevel: 5 },
      seq(0.8, 0.9, 0.9, 0.9, 0.9, 0.95, 0.5, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8),
    )
    assert.equal(res.inhabitants.status, "monsters_active")
    assert.ok(res.architecture.notableFeature && res.architecture.notableFeature.length > 5)
    assert.equal(res.clue.present, true)
    assert.equal(res.clue.awardsCluePoint, true)
    assert.equal(res.trap.present, true)
    assert.ok(res.trap.details)
    assert.equal(res.treasure.status, "hoard_hook")
    assert.equal(res.event.kind, "boon_opportunity")
  })

  test("resolves tiered door DCs accurately without corrupting DC 14 iron/secret doors", () => {
    // At Tier 2 (level 6), DC 12 + tier -> DC 14, DC 14 + tier -> DC 16 (never "DC 14 + 2 (DC 14)")
    const doors: string[] = []
    for (let i = 0; i < 40; i++) {
      let step = i
      const res = stockLocation({ context: "dungeon_room", partyLevel: 6 }, () => ((step++ * 17) % 100) / 100)
      doors.push(...(res.architecture.doors ?? []))
    }
    assert.ok(doors.some(d => d.includes("Heavy iron door") && d.includes("DC 16")))
    assert.ok(doors.some(d => d.includes("Secret masonry door") && d.includes("DC 16")))
    assert.ok(doors.some(d => d.includes("Locked wooden door") && d.includes("DC 14")))
    assert.ok(doors.every(d => !d.includes("+ tier") && !/\+\s*\d+\s*\(DC/i.test(d)))
  })

  test("resolveTierFormulas resolves tier-first multiplication, dice expressions, and ability-split DCs", () => {
    assert.equal(resolveTierFormulas("Your HP max increases by tier x 10.", 3), "Your HP max increases by 30.")
    assert.equal(resolveTierFormulas("Deduct (tier x d4) damage and roll (tier x d4) hit dice.", 2), "Deduct 2d4 damage and roll 2d4 hit dice.")
    assert.equal(resolveTierFormulas("Take (tier x 2) d8 poison damage or (tier) d6 lightning damage.", 3), "Take 6d8 poison damage or 3d6 lightning damage.")
    assert.equal(resolveTierFormulas("Encounter (tier x 1) thugs and pass a DC 13 Wisdom + tier (Animal Handling) check.", 2), "Encounter 2 thugs and pass a DC 15 Wisdom (Animal Handling) check.")
    assert.equal(resolveTierFormulas("Pay 5 gp per tier or gain +1 per tier for tier * 10 minutes.", 3), "Pay 15 gp or gain +3 for 30 minutes.")
  })

  test("handles NaN partyLevel safely, avoids duplicate room dressing, reaches signs_only in special rooms, and guards invalid terrain", () => {
    assert.equal(partyTierForLevel(Number.NaN), 1)

    // dInhab = 3 (roll 0.2) in dungeon_special_room -> signs_only (was unreachable before)
    // dTreas = 7 (roll 0.55) -> 2 distinct itemDressing entries even when rng returns 0 repeatedly
    const res = stockLocation(
      { context: "dungeon_special_room", partyLevel: 5 },
      seq(0.1, 0.2, 0.1, 0.1, 0.55, 0.1, 0, 0, 0, 0, 0, 0, 0),
    )
    assert.equal(res.inhabitants.status, "signs_only")
    assert.equal(res.treasure.status, "dressing_only")
    assert.equal(res.treasure.itemDressing?.length, 2)
    assert.notEqual(res.treasure.itemDressing![0], res.treasure.itemDressing![1])

    // Invalid runtime terrain falls back safely instead of crashing
    const wild = stockLocation({ context: "wilderness", terrain: "volcano" as never }, () => 0.1)
    assert.match(wild.architecture.description, /^Forest feature:/)
  })
})
