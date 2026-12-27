import "./testDataDir.js"
import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { Character } from "./character.js"
import { save as saveChar } from "./characterStore.js"
import { computeMenaceStep, estimateCRFromXP, isIntelligentCreature, isMindlessCreature, resolveMonsterTactics } from "./monsterTactics.js"
import { Encounter } from "./encounter.js"
import { applyEncounterDamage, encounterAttack, startEncounter } from "./encounterService.js"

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

  test("never reports 'breaking' moraleState when a wounded enemy holds its nerve and attacks", () => {
    const steady = resolveMonsterTactics(
      { combatantName: "Bandit", hp: 2, maxHp: 11, menacePoints: 25, creatureType: "humanoid", intelligence: 10 },
      seq(0.25), // roll 26 + 25 = 51 -> holds nerve, attacks
    )
    assert.equal(steady.moraleState, "shaken")
    assert.doesNotMatch(steady.action, /flee|surrender/i)
  })

  test("soloRules damageCapPercent applies after resistance in encounterAttack and only protects party side", () => {
    const hero = new Character({
      name: "SoloCapHero",
      abilityScores: { str: 10, dex: 12, con: 14, int: 10, wis: 10, cha: 10 },
      maxHP: 20,
      hp: 20,
      ac: 5,
      traits: [{ name: "Fire Ward", resistances: ["fire"] }],
    })
    saveChar(hero)

    // Out-of-combat / direct takeDamage: 30 fire -> halved to 15 by resistance -> capped to 10 (50% of 20)
    hero.takeDamage(30, { damageType: "fire", damageCapPercent: 50 })
    assert.equal(hero.hp, 10)
    assert.equal(hero.lastDamageCappedFrom, 15)
    hero.heal(10)
    saveChar(hero)

    // In-combat via applyEncounterDamage + Menace drops by 2x when a PC falls
    const enc = startEncounter(null, [
      { name: "SoloCapHero", team: "party" },
      { name: "Goblin Scout", ac: 12, hp: 7, maxHp: 7, initiative: 10, xp: 50, team: "enemies" },
    ])
    enc.adjustMenace(40)
    const hit = applyEncounterDamage(enc, "SoloCapHero", 30, { damageCapPercent: 50 })
    assert.equal(hit.hp, 10)
    assert.equal(hit.damageCappedFrom, 30)
    // Next hit drops SoloCapHero to 0 -> drops Menace by 2x step
    const beforeMenace = enc.menacePoints
    applyEncounterDamage(enc, "SoloCapHero", 10, { damageCapPercent: 50 })
    assert.equal(enc.combatantNamed("SoloCapHero").hp, 0)
    assert.equal(enc.menacePoints, Math.max(0, beforeMenace - enc.menaceStep * 2))

    // encounterAttack forwards damageCapPercent onto target and reports capped damage in line/playerLine/damageTotal
    hero.heal(20)
    saveChar(hero)
    const enc2 = startEncounter(null, [
      { name: "SoloCapHero", team: "party" },
      { name: "Ogre", monster: "Ogre", team: "enemies" },
    ], { partyMembers: ["SoloCapHero"] })
    // Even if Ogre hits hard, single hit cannot take more than 50% (10 HP) of SoloCapHero's 20 maxHP
    const res = encounterAttack(enc2, { attacker: "Ogre", target: "SoloCapHero", action: "Greatclub", damageCapPercent: 50, partyMembers: ["SoloCapHero"] })
    assert.ok(res.target.hp >= 10)
    if (res.damageCappedFrom !== undefined) {
      assert.equal(res.damageTotal, 10)
      assert.match(res.playerLine, /capped from \d+/)
      assert.match(res.line, /capped from \d+/)
    }

    // Saved-sheet villain NOT in partyMembers is treated as enemy: takes uncapped damage and RAISES Menace
    const villain = new Character({
      name: "SavedVillainBoss",
      abilityScores: { str: 14, dex: 12, con: 14, int: 14, wis: 10, cha: 14 },
      maxHP: 30,
      hp: 30,
      ac: 14,
    })
    saveChar(villain)
    const enc3 = startEncounter(null, [
      { name: "SoloCapHero", team: "party" },
      { name: "SavedVillainBoss", team: "enemies", xp: 450 },
    ], { partyMembers: ["SoloCapHero"] })
    const villainHit = applyEncounterDamage(enc3, "SavedVillainBoss", 25, { damageCapPercent: 50, partyMembers: ["SoloCapHero"] })
    assert.equal(villainHit.hp, 5, "saved villain must NOT get soloRules party damage cap")
    assert.equal(villainHit.damageCappedFrom, undefined)
    assert.ok(enc3.menacePoints > 0, "hurting a saved-sheet villain must raise Menace")
  })

  test("infers brute role for giants and heavy melee foes with distinct frontline directive", () => {
    const res = resolveMonsterTactics(
      { combatantName: "Hill Giant", hp: 105, maxHp: 105, menacePoints: 0, creatureType: "giant", intelligence: 5 },
      seq(0.05),
    )
    assert.equal(res.role, "brute")
    assert.match(res.action, /Bull-rush|Shove prone/i)
  })

  test("unhurt Round-1 enemies at 0 Menace never go shaken or retreat even on high d100 rolls", () => {
    for (const r of [0.69, 0.84, 0.90, 0.99]) {
      const res = resolveMonsterTactics(
        { combatantName: "Fresh Bandit", hp: 11, maxHp: 11, menacePoints: 0, creatureType: "humanoid", intelligence: 10 },
        seq(r),
      )
      assert.equal(res.moraleState, "pressing")
      assert.doesNotMatch(res.action, /retreat|flee|surrender/i)
    }
  })

  test("higher-WIS allies are easier for a commander to rally than low-WIS allies", () => {
    const wise = resolveMonsterTactics(
      {
        combatantName: "Veteran Guard",
        hp: 4,
        maxHp: 11,
        menacePoints: 35,
        creatureType: "humanoid",
        intelligence: 10,
        alliesStanding: 3,
        leaderCharismaMod: 2,
        allyWisdomScore: 16,
      },
      seq(0.60, 0.35), // rally d20 8 + 2 = 10 vs DC 9 (12 - 3) -> rallied!
    )
    const panicky = resolveMonsterTactics(
      {
        combatantName: "Goblin Grunt",
        hp: 2,
        maxHp: 7,
        menacePoints: 35,
        creatureType: "humanoid",
        intelligence: 10,
        alliesStanding: 3,
        leaderCharismaMod: 2,
        allyWisdomScore: 6,
      },
      seq(0.60, 0.35), // rally d20 8 + 2 = 10 vs DC 14 (12 - (-2)) -> fails!
    )
    assert.ok((wise.rallyCheck?.dc ?? 99) < (panicky.rallyCheck?.dc ?? 0))
    assert.equal(wise.rallyCheck?.rallied, true)
    assert.equal(panicky.rallyCheck?.rallied, false)
  })

  test("ad-hoc party hero taking damage lowers enemy Menace, swarm of beasts infers beast role, dragons don't infer caster, and NaN inputs stay safe", () => {
    const enc = startEncounter(null, [
      { name: "Hero", ac: 15, hp: 20, maxHp: 20, modifier: 2, team: "party" },
      { name: "Goblin 1", ac: 15, hp: 7, maxHp: 7, modifier: 2, xp: 50, team: "enemies" },
      { name: "Goblin 2", ac: 15, hp: 7, maxHp: 7, modifier: 2, xp: 50, team: "enemies" },
    ])
    enc.adjustMenace(40)
    applyEncounterDamage(enc, "Hero", 5)
    assert.equal(enc.menacePoints, 40 - enc.menaceStep, "hurting an ad-hoc party hero must lower enemy Menace")

    const swarm = resolveMonsterTactics(
      { combatantName: "Swarm of Rats", hp: 24, maxHp: 24, menacePoints: 0, creatureType: "swarm of Tiny beasts", intelligence: 2 },
      seq(0.55),
    )
    assert.equal(swarm.role, "beast")
    assert.doesNotMatch(swarm.action, /weapon/i)

    const dragon = resolveMonsterTactics(
      { combatantName: "Red Dragon", hp: 256, maxHp: 256, menacePoints: 0, creatureType: "dragon", intelligence: 16, hasSpecial: true },
      seq(0.30),
    )
    assert.notEqual(dragon.role, "caster")

    const waryZeroMenace = resolveMonsterTactics(
      { combatantName: "Wounded Orc", hp: 10, maxHp: 15, menacePoints: 0, creatureType: "humanoid", intelligence: 8 },
      seq(0.90),
    )
    assert.doesNotMatch(waryZeroMenace.guidance, /High Menace/)

    const nanSafe = resolveMonsterTactics(
      { combatantName: "Buggy", hp: Number.NaN, maxHp: Number.NaN, menacePoints: Number.NaN, intelligence: Number.NaN },
      seq(0.5),
    )
    assert.equal(Number.isFinite(nanSafe.total), true)
    assert.equal(Number.isFinite(nanSafe.hpPercent), true)
  })
})
