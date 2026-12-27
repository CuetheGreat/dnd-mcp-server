import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { Campaign } from "./campaign.js"
import { createCampaignEffect, expireCampaignEffectsOnRest, rollBane, rollBoon, rollDailyFate } from "./boonsBanesFate.js"

const seq = (...xs: number[]) => () => xs.shift() ?? 0

describe("boonsBanesFate & investigation", () => {
  test("rolls Boons and Banes, tracks charges, and auto-expires rest effects on Campaign", () => {
    const campaign = new Campaign({ name: "Phase 2 Test" })
    const boon = createCampaignEffect("boon", { name: "Silent Tread", duration: "short_rest", effect: "Advantage on Stealth" }, "Lassie")
    const longBoon = createCampaignEffect("boon", { name: "Clear Mind", duration: "long_rest", effect: "Adv vs Fear" }, "Kai")
    const charged = createCampaignEffect("bane", { name: "Jinx", duration: "charges", charges: 2, effect: "-1d4 next roll" }, "Milo")
    campaign.addEffect(boon)
    campaign.addEffect(longBoon)
    campaign.addEffect(charged)

    const spent1 = campaign.clearOrSpendEffect("Jinx", true)
    assert.equal(spent1.removed, false)
    assert.equal(spent1.effect.chargesLeft, 1)
    const spent2 = campaign.clearOrSpendEffect("Jinx", true)
    assert.equal(spent2.removed, true)

    const shortExpired = campaign.expireEffectsOnRest("short")
    assert.equal(shortExpired.length, 1)
    assert.equal(shortExpired[0].name, "Silent Tread")
    assert.equal(campaign.activeEffects.length, 1)

    const longExpired = expireCampaignEffectsOnRest(campaign.activeEffects, "long")
    assert.equal(longExpired.expired.length, 1)
    assert.equal(longExpired.remaining.length, 0)

    assert.ok(rollBoon(seq(0)).name.length > 0)
    assert.ok(rollBane(seq(0)).name.length > 0)
  })

  test("rollDailyFate hits Cataclysm (01-02), Neutral (50-52), Miracle (99-100), and quiet otherwise", () => {
    assert.equal(rollDailyFate("Kai", {}, seq(0.01, 0, 0.5, 0)).kind, "cataclysm")
    assert.equal(rollDailyFate("Kai", {}, seq(0.25)).kind, "nothing")
    const neutral = rollDailyFate("Kai", {}, seq(0.50, 0, 0.05, 0))
    assert.equal(neutral.kind, "neutral")
    assert.equal(neutral.occurredWhen, "Today")
    assert.ok(neutral.deliveryMethod)
    assert.equal(rollDailyFate("Kai", {}, seq(0.99, 0, 0.99, 0)).kind, "miracle")
  })

  test("Campaign Clue Points award, spend, and round-trip through JSON", () => {
    const c = new Campaign({ name: "Mystery Test" })
    c.awardClue("Muddy boot prints match the ferryman's tread", "Missing Barge", 2)
    assert.equal(c.cluePoints, 2)
    assert.equal(c.discoveredClues.length, 1)
    assert.throws(() => c.spendCluePoints(3), /Not enough Clue Points/)
    assert.equal(c.spendCluePoints(1), 1)

    const restored = Campaign.fromJSON(c.toJSON())
    assert.equal(restored.cluePoints, 1)
    assert.equal(restored.discoveredClues[0].quest, "Missing Barge")
  })
})
