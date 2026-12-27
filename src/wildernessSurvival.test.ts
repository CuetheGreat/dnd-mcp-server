import "./testDataDir.js"
import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { resolveCampProcedure, rollSeasonalWeather } from "./wildernessSurvival.js"

const seq = (...xs: number[]) => () => xs.shift() ?? 0

describe("rollSeasonalWeather", () => {
  test("applies climate modifiers (+5 arid, -5 arctic) to seasonal weather rolls", () => {
    const winterArctic = rollSeasonalWeather("Winter", "arctic", seq(0.25)) // d20 6 - 5 = 1 -> blizzard
    assert.equal(winterArctic.roll, 6)
    assert.equal(winterArctic.climateMod, -5)
    assert.equal(winterArctic.total, 1)
    assert.equal(winterArctic.severity, "severe")
    assert.ok(winterArctic.campSurvivalMod < 0)

    const summerArid = rollSeasonalWeather("Summer", "arid", seq(0.75)) // d20 16 + 5 = 21 -> heat wave
    assert.equal(summerArid.climateMod, 5)
    assert.equal(summerArid.total, 21)
    assert.equal(summerArid.severity, "severe")
  })

  test("supports underdark subterranean weather", () => {
    const ud = rollSeasonalWeather("Autumn", "underdark", seq(0.5)) // d20 11
    assert.equal(ud.climate, "underdark")
    assert.match(ud.label, /subterranean/i)
  })

  test("uses climate-appropriate bands for arctic summer and arid spring", () => {
    const arcticSummer = rollSeasonalWeather("Summer", "arctic", seq(0.45)) // d20 10 - 5 = 5
    assert.doesNotMatch(arcticSummer.label, /warm downpour|humid|muggy/i)
    const aridSpring = rollSeasonalWeather("Spring", "arid", seq(0.15)) // d20 4 + 5 = 9
    assert.doesNotMatch(aridSpring.label, /cold rain|mud|drizzle/i)
  })
})

describe("resolveCampProcedure", () => {
  test("strong Survival margin hides camp and reduces disturbance risk", () => {
    const good = resolveCampProcedure(
      { terrain: "forest", shelter: "tent", survivalTotal: 18, populationDensity: "sparse" },
      seq(0.95), // d20 20 -> quiet
    )
    assert.equal(good.campDc, 12)
    assert.equal(good.campQuality, "well_hidden")
    assert.equal(good.disturbanceChanceOutOf20, 2) // base 6 + 0 - 4 = 2
    assert.equal(good.disturbed, false)
  })

  test("poor Survival margin + weather penalty raises disturbance risk and triggers watch event", () => {
    const bad = resolveCampProcedure(
      {
        terrain: "swamp",
        shelter: "bivouac",
        survivalTotal: 10,
        weatherSurvivalMod: -2,
        populationDensity: "settled",
        questPull: 2,
        foragingTotal: 16,
        foragerWisMod: 2,
      },
      seq(0.05, 0.5, 0.0, 0.5, 0.5), // dist roll 2 (hit), watch 2, dist index 0, food d6 4+2=6, water d6 4+2 -> 3
    )
    assert.equal(bad.campDc, 19) // swamp 15 + bivouac 2 + rain 2
    assert.equal(bad.campQuality, "compromised")
    assert.ok(bad.restWarning)
    assert.equal(bad.disturbed, true)
    assert.equal(bad.watch, "2nd watch (deep night)")
    assert.ok(bad.disturbance?.text)
    assert.equal(bad.foraging?.success, true)
    assert.equal(bad.foraging?.poundsFood, 6)
  })

  test("shelter: inn in town sets campDc to 0 and skips Survival testing in summary", () => {
    const innCamp = resolveCampProcedure(
      { terrain: "town", shelter: "inn", survivalTotal: 14 },
      seq(0.95),
    )
    assert.equal(innCamp.campDc, 0)
    assert.equal(innCamp.campQuality, "secure_shelter")
    assert.doesNotMatch(innCamp.summaryLine, /vs DC/i)
  })
})
