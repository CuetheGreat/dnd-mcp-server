import "./testDataDir.js"
import { describe, test } from "node:test"
import assert from "node:assert/strict"
import {
  MERCHANT_QUALITIES,
  MERCHANT_TYPES,
  SETTLEMENT_SIZES,
  generateMerchantStock,
  generateSettlement,
  generateTavern,
  rollDistrictEvent,
} from "./settlements.js"
import { validateShopStock } from "./srd.js"

const seq = (...xs: number[]) => () => xs.shift() ?? 0

describe("settlements", () => {
  test("generateSettlement builds population, disorderMod, and districts matching size/law", () => {
    const res = generateSettlement({ name: "Mirewatch", size: "small_town", lawStrictness: "strict" }, () => 0.5)
    assert.equal(res.name, "Mirewatch")
    assert.equal(res.profile.size, "small_town")
    assert.equal(res.profile.disorderMod, -2)
    assert.ok(res.profile.population >= 1001 && res.profile.population <= 3000)
    assert.ok(res.profile.districts.length >= 3 && res.profile.districts.length <= 4)
  })

  test("rollDistrictEvent applies disorderMod against disturbanceDc and picks a citizen", () => {
    const rowdy = rollDistrictEvent({ districtType: "docks", disturbanceDc: 12, disorderMod: 4 }, seq(0.45, 0, 0)) // d20 10 + 4 = 14 >= 12
    assert.equal(rowdy.disturbanceTriggered, true)
    assert.ok(rowdy.disturbance)
    assert.ok(rowdy.quickCitizen.length > 5)

    const calm = rollDistrictEvent({ districtType: "noble", disturbanceDc: 17, disorderMod: -5 }, seq(0.5, 0)) // d20 11 - 5 = 6 < 17
    assert.equal(calm.disturbanceTriggered, false)
    assert.equal(calm.disturbance, undefined)

    // Auto-defaults district DC by districtType when disturbanceDc is omitted
    assert.equal(rollDistrictEvent({ districtType: "slums" }, seq(0.5, 0, 0)).disturbanceDc, 10)
    assert.equal(rollDistrictEvent({ districtType: "noble" }, seq(0.5, 0)).disturbanceDc, 17)
  })

  test("generateTavern blends active campaign hooks with local rumors", () => {
    const tav = generateTavern({ quality: "modest", campaignHooks: ["The Fen's Bargain — missing ferryman"], rumorCount: 3 }, () => 0.2)
    assert.equal(tav.quality, "modest")
    assert.equal(tav.rumors.length, 3)
    assert.match(tav.rumors[0], /Fen's Bargain/)
  })

  test("generateMerchantStock produces SRD-valid stock across settlement sizes and shop types", () => {
    const villageGeneral = generateMerchantStock({ settlementSize: "village", merchantType: "general", quality: "modest" }, () => 0.3)
    assert.ok(villageGeneral.stock.length >= 3)
    assert.doesNotThrow(() => validateShopStock(villageGeneral.stock.map(s => ({ itemName: s.itemName, price: s.price }))))

    const cityMagic = generateMerchantStock({ settlementSize: "large_city", merchantType: "magic", quality: "wealthy" }, () => 0.4)
    assert.ok(cityMagic.stock.length >= 3)
    assert.ok(cityMagic.stock.some(i => i.rarity !== undefined))
    assert.doesNotThrow(() => validateShopStock(cityMagic.stock.map(s => ({ itemName: s.itemName, price: s.price }))))

    // Specialty shops filter their magic slots to matching categories (alchemist gets potions/oils, not greatswords)
    const cityAlchemist = generateMerchantStock({ settlementSize: "large_city", merchantType: "alchemist", quality: "wealthy" }, () => 0.2)
    const magicItems = cityAlchemist.stock.filter(s => s.rarity !== undefined)
    assert.ok(magicItems.length >= 1)
    for (const m of magicItems) {
      assert.match(m.itemName, /potion|oil|philter|elixir|dust|salve|sovereign|alchemy|poison|eversmoking|bead of/i)
    }
  })

  test("generateMerchantStock succeeds across every settlement size, merchant type, and quality (including Potion of Healing)", () => {
    let sawPotionOfHealing = false
    let step = 0
    const detRng = () => ((step = (step * 1103515245 + 12345) & 0x7fffffff) / 0x80000000)
    for (const size of SETTLEMENT_SIZES) {
      for (const merchantType of MERCHANT_TYPES) {
        for (const quality of MERCHANT_QUALITIES) {
          const res = generateMerchantStock({ settlementSize: size, merchantType, quality }, detRng)
          assert.ok(res.stock.length >= 2)
          assert.doesNotThrow(() => validateShopStock(res.stock.map(s => ({ itemName: s.itemName, price: s.price }))))
          const poh = res.stock.find(s => s.itemName === "Potion of Healing")
          if (poh) {
            sawPotionOfHealing = true
            assert.equal(poh.catalogGp, 50)
          }
        }
      }
    }
    assert.equal(sawPotionOfHealing, true, "expected Potion of Healing to stock cleanly at 50 gp catalog value")
  })
})
