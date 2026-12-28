import assert from "node:assert/strict"
import { describe, test } from "node:test"
import {
  canonFactionLookup,
  canonFestivalLookup,
  canonMonsterEcologyLookup,
  canonSettlementLookup,
  canonVillainEcologyLookup,
  glossaryMissWebHint,
  isForgottenRealmsSetting,
  srdMissWebHint,
} from "./canonHints.js"

describe("canonHints (search_web enrichment helpers)", () => {
  test("detects Forgotten Realms vs explicit non-FR settings", () => {
    assert.equal(isForgottenRealmsSetting(undefined), true)
    assert.equal(isForgottenRealmsSetting("Sword Coast (Forgotten Realms)"), true)
    assert.equal(isForgottenRealmsSetting("Eberron: Sharn"), false)
    assert.equal(isForgottenRealmsSetting("Ravenloft / Barovia"), false)
  })

  test("returns FR Wiki lookup for canonical settlements and suppresses on homebrew towns or Eberron", () => {
    const luskan = canonSettlementLookup("Luskan Harbor")
    assert.ok(luskan)
    assert.equal(luskan.domain, "forgottenrealms.fandom.com")
    assert.match(luskan.query, /Luskan/i)

    assert.equal(canonSettlementLookup("Gallowmere Fen"), undefined)
    assert.equal(canonSettlementLookup("Waterdeep", "Eberron"), undefined)
  })

  test("builds festival, faction, monster ecology, and villain lookups", () => {
    const fest = canonFestivalLookup(["Highharvestide"], "Neverwinter")
    assert.ok(fest)
    assert.match(fest.query, /Highharvestide.*Neverwinter/i)
    assert.equal(canonFestivalLookup([]), undefined)

    const fac = canonFactionLookup("Zhentarim")
    assert.ok(fac)
    assert.match(fac.query, /Zhentarim/i)
    assert.equal(canonFactionLookup("Local Bakers Guild"), undefined)

    const mon = canonMonsterEcologyLookup("Ettercap")
    assert.ok(mon)
    assert.match(mon.query, /Ettercap/i)

    const vil = canonVillainEcologyLookup("Hag Coven")
    assert.ok(vil)
    assert.match(vil.query, /Hag Coven/i)
  })

  test("formats SRD and glossary miss search_web guidance cleanly", () => {
    assert.match(srdMissWebHint("species", "Aasimar"), /search_web.*Aasimar.*homebrew_add/i)
    assert.match(glossaryMissWebHint("Shieldmeet"), /forgottenrealms\.fandom\.com.*Shieldmeet/i)
  })
})
