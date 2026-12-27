import "./testDataDir.js"
import { describe, test } from "node:test"
import assert from "node:assert/strict"
import fs from "fs"
import os from "os"
import path from "path"
import { Campaign } from "./campaign.js"
import { createCampaignEffect, expireCampaignEffectsOnRest, normalizeCampaignEffects, rollBane, rollBoon, rollDailyFate } from "./boonsBanesFate.js"
import { normalizeDiscoveredClues } from "./investigation.js"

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

  test("expireCampaignEffectsOnRest respects target scoping so unrested characters keep their effects", () => {
    const c = new Campaign({ name: "Scoped Rest Test" })
    c.addEffect(createCampaignEffect("boon", { name: "Silent Tread", duration: "short_rest", effect: "Adv Stealth" }, "Lassie", 0))
    c.addEffect(createCampaignEffect("boon", { name: "Clear Mind", duration: "long_rest", effect: "Adv Fear" }, "Kai", 1))
    c.addEffect(createCampaignEffect("bane", { name: "Heavy Fatigue", duration: "long_rest", effect: "Disadv camp" }, "Party", 2))

    // Only Milo rests on a single-character long rest in a multi-PC party (includeParty: false)
    const miloExpired = c.expireEffectsOnRest("long", { targets: ["Milo"], includeParty: false })
    assert.equal(miloExpired.length, 0)
    assert.equal(c.activeEffects.length, 3)

    // Party long rest where Lassie rests but Kai is skipped at 0 HP
    const partyExpired = c.expireEffectsOnRest("long", { targets: ["Lassie"], includeParty: true })
    assert.deepEqual(partyExpired.map(e => e.name).sort(), ["Heavy Fatigue", "Silent Tread"])
    assert.deepEqual(c.activeEffects.map(e => e.name), ["Clear Mind"])
  })

  test("rollBane resolves embedded '+ tier' DCs using partyLevel", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dnd-bane-tier-"))
    try {
      fs.mkdirSync(path.join(tmp, "toolbox"), { recursive: true })
      fs.writeFileSync(
        path.join(tmp, "toolbox", "banes.json"),
        JSON.stringify([
          { name: "Invalid Duration", duration: "forever_invalid", effect: "Should be ignored" },
          { name: "Dark Foreboding", duration: "quest", effect: "Make a DC 15 + tier Wisdom save or deduct (tier x d4) damage." },
        ]),
      )
      fs.writeFileSync(
        path.join(tmp, "toolbox", "boons.json"),
        JSON.stringify([
          { name: "Vital Surge", duration: "quest", effect: "Your hit point maximum increases by tier x 10." },
        ]),
      )
      const t2 = rollBane(() => 0, tmp, 7) // level 7 -> Tier 2 -> DC 17, 2d4
      assert.equal(t2.name, "Dark Foreboding")
      assert.equal(t2.effect, "Make a DC 17 Wisdom save or deduct 2d4 damage.")
      const b3 = rollBoon(() => 0, tmp, 12) // level 12 -> Tier 3 -> 30
      assert.equal(b3.effect, "Your hit point maximum increases by 30.")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("generates unique effect IDs, sanitizes charges/normalization, and resolves tier formulas in bane removal", () => {
    const e1 = createCampaignEffect("boon", { name: "  Focus  ", duration: "charges", charges: Number.NaN, effect: " +1d4 " }, "  ", 0)
    const e2 = createCampaignEffect("boon", { name: "Focus", duration: "charges", charges: 2.6, effect: "+1d4" }, "Kai", 0)
    assert.notEqual(e1.id, e2.id)
    assert.equal(e1.name, "Focus")
    assert.equal(e1.target, "Party")
    assert.equal(e1.chargesLeft, 1)
    assert.equal(e2.chargesLeft, 3)

    const norm = normalizeCampaignEffects([
      { kind: "boon", name: "   ", effect: "blank name dropped", duration: "quest" },
      { kind: "bane", name: "Jinx", effect: "-1d4", duration: "charges", chargesLeft: Number.POSITIVE_INFINITY },
      { kind: "boon", name: "Ward", effect: "+1 AC", duration: "long_rest", chargesLeft: 3 },
    ])
    assert.equal(norm?.length, 2)
    assert.equal(norm![0].chargesLeft, 1)
    assert.equal(norm![1].chargesLeft, undefined)

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dnd-bane-rem-"))
    try {
      fs.mkdirSync(path.join(tmp, "toolbox"), { recursive: true })
      fs.writeFileSync(
        path.join(tmp, "toolbox", "banes.json"),
        JSON.stringify([
          { name: "Bad Charges", duration: "charges", charges: 0, effect: "Should be rejected" },
          { name: "Bog Rot", duration: "removable", effect: "Take 1d4 per tier poison.", removal: "DC 12 + tier Medicine check" },
        ]),
      )
      const rolled = rollBane(() => 0, tmp, 12) // Tier 3
      assert.equal(rolled.name, "Bog Rot")
      assert.equal(rolled.effect, "Take 3d4 poison.")
      assert.equal(rolled.removal, "DC 15 Medicine check")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }

    // Collision-free fallback IDs and trimmed addedAt in normalizeDiscoveredClues & normalizeCampaignEffects
    const clues = normalizeDiscoveredClues([
      { text: "Missing ID first", addedAt: "   " },
      { id: "clue_1", text: "Explicit clue_1 second", addedAt: " 2026-01-01T00:00:00Z " },
      { id: "clue_1", text: "Duplicate clue_1 third", addedAt: "" },
    ])
    assert.equal(clues?.length, 3)
    assert.equal(new Set(clues!.map(c => c.id)).size, 3)
    assert.equal(clues![1].id, "clue_1")
    assert.equal(clues![1].addedAt, "2026-01-01T00:00:00Z")
    assert.ok(clues![0].addedAt.length > 0 && clues![2].addedAt.length > 0)

    const effects = normalizeCampaignEffects([
      { kind: "boon", name: "First", effect: "e1", duration: "quest" },
      { id: "boon_1", kind: "boon", name: "Second", effect: "e2", duration: "quest" },
      { id: "boon_1", kind: "boon", name: "Dup", effect: "e3", duration: "quest" },
    ])
    assert.equal(effects?.length, 3)
    assert.equal(new Set(effects!.map(e => e.id)).size, 3)
  })
})
