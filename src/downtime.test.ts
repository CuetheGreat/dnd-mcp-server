import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { Campaign } from "./campaign.js"
import { renownRank, resolveDowntimeActivity } from "./downtime.js"

const seq = (...xs: number[]) => () => xs.shift() ?? 0

describe("downtime & renown", () => {
  test("renownRank maps negative, neutral, and high renown cleanly", () => {
    assert.match(renownRank(-12), /Enemy/)
    assert.match(renownRank(-3), /Disfavored/)
    assert.match(renownRank(0), /Neutral/)
    assert.match(renownRank(5), /Known Ally/)
    assert.match(renownRank(15), /Trusted Agent/)
    assert.match(renownRank(30), /Champion/)
    assert.match(renownRank(60), /Pillar/)
  })

  test("resolveDowntimeActivity computes lifestyle expenses, earnings, renown, and complications", () => {
    const work = resolveDowntimeActivity(
      { character: "Kai", activity: "work", days: 5, lifestyle: "modest", checkTotal: 17 },
      seq(0.9), // no complication
    )
    assert.equal(work.lifestyleCostGp, 5)
    assert.equal(work.goldDeltaGp, 20)
    assert.equal(work.netGoldGp, 15)
    assert.equal(work.outcomeTier, "strong")
    assert.equal(work.complication, undefined)

    const crime = resolveDowntimeActivity(
      { character: "Milo", activity: "crime", days: 3, lifestyle: "poor", checkTotal: 8, faction: "Harbor Watch" },
      seq(0.05, 0), // complication rolled (d20 2 <= 6)
    )
    assert.equal(crime.outcomeTier, "poor")
    assert.equal(crime.renownDelta, -1)
    assert.ok(crime.netGoldGp < 0)
    assert.ok(crime.complication)

    // Multi-workweek downtime scales renown/lore rewards instead of flat-capping 10 days to 1-day output
    const shortTemple = resolveDowntimeActivity(
      { character: "Lassie", activity: "temple_service", days: 3, lifestyle: "modest", checkTotal: 16, faction: "Silver Order" },
      seq(0.9),
    )
    const longTemple = resolveDowntimeActivity(
      { character: "Lassie", activity: "temple_service", days: 10, lifestyle: "modest", checkTotal: 16, faction: "Silver Order" },
      seq(0.9),
    )
    assert.equal(shortTemple.renownDelta, 2)
    assert.equal(longTemple.renownDelta, 4)
  })

  test("Campaign upserts and serializes faction standings", () => {
    const c = new Campaign({ name: "Faction Test" })
    const f1 = c.upsertFaction("River Guild", { delta: 4, notes: "Helped recover barge manifest" })
    assert.equal(f1.renown, 4)
    assert.equal(f1.rank, "Known Ally")
    const f2 = c.upsertFaction("river guild", { delta: 7 })
    assert.equal(f2.renown, 11)
    assert.equal(f2.rank, "Trusted Agent")
    assert.equal(c.factions.length, 1)

    const restored = Campaign.fromJSON(c.toJSON())
    assert.equal(restored.factions[0].renown, 11)
    assert.equal(restored.factions[0].notes, "Helped recover barge manifest")
  })
})
