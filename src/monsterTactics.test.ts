import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { computeMenaceStep, estimateCRFromXP, isIntelligentCreature, isMindlessCreature, resolveMonsterTactics } from "./monsterTactics.js"
import { Encounter } from "./encounter.js"
import { applyEncounterDamage, startEncounter } from "./encounterService.js"

const seq = (...xs: number[]) => () => xs.shift() ?? 0

describe("monsterTactics", () => {
  test("computeMenaceStep scales inversely with total enemy CR and stays bounded 1..20", () => {
    assert.equal(computeMenaceStep(0.5), 20)
    assert.equal(computeMenaceStep(1), 20)
    assert.equal(computeMenaceStep(4), 5)
    assert.equal(computeMenaceStep(10), 2)
    assert.equal(computeMenaceStep(40), 1)
    assert.equal(estimateCRFromXP(200), 1)
    assert.equal(estimateCRFromXP(1800), 5)
  })

  test("mindless creatures ignore morale collapse and keep attacking", () => {
    assert.equal(isMindlessCreature("ooze", 1), true)
    assert.equal(isMindlessCreature("undead", 3), true)
    assert.equal(isMindlessCreature("undead", 14), false)
    assert.equal(isIntelligentCreature("humanoid", 10), true)

    const res = resolveMonsterTactics(
      { combatantName: "Skeleton", hp: 2, maxHp: 13, menacePoints: 60, creatureType: "undead", intelligence: 3 },
      seq(0.95), // roll 96 + 60 = 156 -> would flee if not mindless
    )
    assert.equal(res.moraleState, "relentless")
    assert.doesNotMatch(res.action, /flee|surrender/i)
  })

  test("wounded humanoid breaks to flee at <=50% HP with 30+ Menace, and surrenders at <=20% HP on 95+", () => {
    const fleeing = resolveMonsterTactics(
      { combatantName: "Bandit", hp: 5, maxHp: 11, menacePoints: 35, creatureType: "humanoid", intelligence: 10 },
      seq(0.60), // roll 61 + 35 = 96 >= 85
    )
    assert.equal(fleeing.moraleState, "breaking")
    assert.match(fleeing.action, /flee/i)

    const surrendering = resolveMonsterTactics(
      { combatantName: "Bandit", hp: 2, maxHp: 11, menacePoints: 35, creatureType: "humanoid", intelligence: 10 },
      seq(0.60), // roll 61 + 35 = 96 >= 95 and <=20% HP
    )
    assert.equal(surrendering.moraleState, "breaking")
    assert.match(surrendering.action, /surrender/i)
  })

  test("leader rally check can stop an ally from fleeing", () => {
    const rallied = resolveMonsterTactics(
      {
        combatantName: "Guard",
        hp: 4,
        maxHp: 11,
        menacePoints: 35,
        creatureType: "humanoid",
        intelligence: 10,
        alliesStanding: 3,
        leaderCharismaMod: 3,
        allyWisdomScore: 10,
      },
      seq(0.60, 0.50), // d100 61 (+35=96 -> flee), rally d20 11 + 3 = 14 >= 10
    )
    assert.equal(rallied.rallyCheck?.rallied, true)
    assert.equal(rallied.moraleState, "shaken")
    assert.match(rallied.action, /Rallied/i)
  })

  test("intelligent enemy notices concentrating caster and leverages terrain features on low rolls", () => {
    const res = resolveMonsterTactics(
      {
        combatantName: "Hobgoblin",
        hp: 11,
        maxHp: 11,
        menacePoints: 0,
        creatureType: "humanoid",
        intelligence: 12,
        nearbyTerrainFeature: "Burning Oil Brazier",
        enemyCasterConcentrating: true,
      },
      seq(0.10, 0.80), // d100 11 (tactical advantage), INT check d20 17 + 1 = 18 >= 12
    )
    assert.equal(res.casterFocusCheck?.spotted, true)
    assert.match(res.action, /Burning Oil Brazier/)
    assert.match(res.targetPriority, /Concentrating spellcaster/)
  })

  test("Encounter tracks and serializes Menace Points on enemy wounds and kills", () => {
    const enc = startEncounter(null, [
      { name: "Hero", ac: 15, hp: 20, maxHp: 20, initiative: 15, team: "party" },
      { name: "Goblin 1", ac: 15, hp: 7, maxHp: 7, initiative: 10, xp: 50, team: "enemies" },
      { name: "Goblin 2", ac: 15, hp: 7, maxHp: 7, initiative: 9, xp: 50, team: "enemies" },
    ])
    assert.equal(enc.menacePoints, 0)
    assert.ok(enc.menaceStep >= 1)
    applyEncounterDamage(enc, "Goblin 1", 3)
    assert.equal(enc.menacePoints, enc.menaceStep)
    applyEncounterDamage(enc, "Goblin 1", 10) // defeat -> +2 * menaceStep
    assert.equal(enc.menacePoints, enc.menaceStep * 3)

    const restored = Encounter.fromJSON(enc.toJSON())
    assert.equal(restored.menacePoints, enc.menacePoints)
    assert.equal(restored.menaceStep, enc.menaceStep)
  })
})
