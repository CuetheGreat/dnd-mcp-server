import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { Campaign } from "./campaign.js"
import { normalizeFactions, renownRank, resolveDowntimeActivity } from "./downtime.js"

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

  test("rejects non-finite downtime inputs, preserves fractional gp on poor work/craft, deduplicates factions, and matches recuperation exhaustion wording", () => {
    assert.throws(() => resolveDowntimeActivity({ character: "   ", activity: "work", days: 1 }), /non-empty `character`/)
    assert.throws(() => resolveDowntimeActivity({ character: "Kai", activity: "unknown_job" as never, days: 1 }), /Unknown downtime activity/)
    assert.throws(() => resolveDowntimeActivity({ character: "Kai", activity: "work", days: Number.NaN }), /days must be a finite number/)
    assert.throws(() => resolveDowntimeActivity({ character: "Kai", activity: "work", days: 1, checkTotal: Number.NaN }), /checkTotal must be a finite number/)

    const poorWork = resolveDowntimeActivity({ character: "Kai", activity: "work", days: 1, lifestyle: "poor", checkTotal: 6 }, seq(0.9))
    assert.equal(poorWork.goldDeltaGp, 0.5)
    assert.equal(poorWork.netGoldGp, 0.3)

    const poorCraft = resolveDowntimeActivity({ character: "Kai", activity: "craft", days: 1, lifestyle: "modest", checkTotal: 6 }, seq(0.9))
    assert.equal(poorCraft.goldDeltaGp, -2.5)

    const recup1 = resolveDowntimeActivity({ character: "Kai", activity: "recuperate", days: 1, checkTotal: 15 }, seq(0.9))
    assert.match(recup1.outcome, /1 level of Exhaustion cleared/)
    const recup3 = resolveDowntimeActivity({ character: "Kai", activity: "recuperate", days: 3, checkTotal: 15 }, seq(0.9))
    assert.match(recup3.outcome, /up to 3 levels of Exhaustion cleared/)

    assert.equal(renownRank(Number.NaN), "Neutral / Outsider")
    const deduped = normalizeFactions([
      { name: "River Guild", renown: 3, notes: "First" },
      { name: "river  guild", renown: 9 },
    ])
    assert.equal(deduped?.length, 1)
    assert.equal(deduped![0].renown, 9)
    assert.equal(deduped![0].notes, "First")
  })
})
