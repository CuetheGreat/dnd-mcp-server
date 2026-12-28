import "./testDataDir.js"
import { describe, test, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { upsertAtlasMap, upsertAtlasPin } from "./atlas.js"
import { buildAtlasPayload } from "./atlasService.js"
import { Campaign, campaignBrief } from "./campaign.js"
import { deleteNamed as deleteCampaignNamed, existsNamed as campaignExistsNamed, save as saveCampaign } from "./campaignStore.js"
import { Character } from "./character.js"
import { deleteCharacter, exists as charExists, save as saveChar } from "./characterStore.js"
import { Encounter } from "./encounter.js"
import {
  addCombatantsToEncounter,
  buildBattleMapAppPayload,
  generateEncounterMap,
  loadEncounterMapBackgroundImage,
  startEncounter,
} from "./encounterService.js"
import { campaignView } from "./views.js"

const TEST_CAMPAIGN = "Module Features Test Campaign"
const TEST_HERO = "ModuleTestPaladin"
const TEST_WIZARD = "ModuleTestWizard"
let tmpCampaignsDir = ""
const prevCampaignsEnv = process.env.DND_MCP_CAMPAIGNS_DIR

beforeEach(() => {
  tmpCampaignsDir = fs.mkdtempSync(path.join(os.tmpdir(), "dnd-mcp-modfeat-"))
  process.env.DND_MCP_CAMPAIGNS_DIR = tmpCampaignsDir
})

afterEach(() => {
  if (campaignExistsNamed(TEST_CAMPAIGN)) deleteCampaignNamed(TEST_CAMPAIGN)
  for (const name of [TEST_HERO, TEST_WIZARD]) {
    if (charExists(name)) deleteCharacter(name)
  }
  if (prevCampaignsEnv === undefined) delete process.env.DND_MCP_CAMPAIGNS_DIR
  else process.env.DND_MCP_CAMPAIGNS_DIR = prevCampaignsEnv
  if (tmpCampaignsDir) fs.rmSync(tmpCampaignsDir, { recursive: true, force: true })
})

describe("published adventure module features", () => {
  test("Campaign.module, NPC.dmNotes, NPC.met, and discovery-gated atlas prevent player spoilers", () => {
    const camp = new Campaign({
      name: TEST_CAMPAIGN,
      setting: "Forgotten Realms — Sheerwater Town",
      module: {
        sourcePath: "C:\\dnd\\sourcebooks\\Test\\Module.md",
        currentScene: "Part 1: Manor",
        recommendedLevels: [1, 2],
        notes: "DM-only conversion note",
      },
      locations: [
        { name: "Manor", description: "Polished antique foyer.", notes: "DM-only manor trigger" },
        { name: "Secret Shop", description: "Pocket dimension with 4 rooms and a rooftop garden.", notes: "DM-only ward" },
      ],
      npcs: [
        {
          name: "Dame Olga",
          description: "Ruler of town",
          disposition: "Urgent",
          motive: "Lift her curse",
          dmNotes: "DC 15 Persuasion adds +5 GP",
          lastSeen: "Manor",
          met: true,
        },
        {
          name: "Eldeth Strikehelm",
          description: "Dwarf guard",
          disposition: "Indifferent",
          motive: "Owes Callie",
          dmNotes: "DC 12 social check",
          lastSeen: "Manor",
          nameKnown: false,
          alias: "Stocky dwarf guard",
          met: false,
        },
      ],
    })
    camp.atlas = upsertAtlasMap(camp.atlas, { name: "Town", scope: "local" }).atlas
    camp.atlas = upsertAtlasPin(camp.atlas, {
      mapId: "town",
      name: "Manor",
      x: 20,
      y: 20,
      status: "visited",
      summary: "Ancestral manor",
      setPartyHere: true,
    }).atlas
    camp.atlas = upsertAtlasPin(camp.atlas, {
      mapId: "town",
      name: "Secret Shop",
      x: 60,
      y: 20,
      status: "known",
      summary: "Rumored bright yellow door",
    }).atlas

    // Round-trip through JSON
    const reloaded = Campaign.fromJSON(JSON.parse(JSON.stringify(camp)))
    saveCampaign(reloaded)

    // DM views see module, dmNotes, and unmet NPCs
    const dmBrief = campaignBrief(reloaded, [])
    assert.deepEqual(dmBrief.module, {
      sourcePath: "C:\\dnd\\sourcebooks\\Test\\Module.md",
      currentScene: "Part 1: Manor",
      recommendedLevels: [1, 2],
      notes: "DM-only conversion note",
    })
    assert.equal(dmBrief.npcs.length, 2)
    assert.equal(dmBrief.npcs.find(n => n.name === "Dame Olga")?.dmNotes, "DC 15 Persuasion adds +5 GP")
    assert.equal(dmBrief.npcs.find(n => n.name === "Eldeth Strikehelm")?.met, false)

    // Player-safe campaignView strips module, dmNotes, and unmet NPCs
    const safeBrief = campaignView(reloaded, { withSecrets: false }) as {
      module?: unknown
      npcs: { name: string; dmNotes?: string }[]
    }
    assert.equal("module" in safeBrief, false)
    assert.deepEqual(safeBrief.npcs.map(n => n.name), ["Dame Olga"])
    assert.equal("dmNotes" in safeBrief.npcs[0], false)

    const safeFull = campaignView(reloaded, { detail: "full", withSecrets: false }) as {
      module?: unknown
      npcs: { name: string; dmNotes?: string }[]
    }
    assert.equal("module" in safeFull, false)
    assert.deepEqual(safeFull.npcs.map(n => n.name), ["Dame Olga"])
    assert.equal("dmNotes" in safeFull.npcs[0], false)

    // Atlas hides unmet NPCs and gates locationDescription to visited pins only
    const atlasBefore = buildAtlasPayload()
    const manorPin = atlasBefore.activeMap!.pins.find(p => p.id === "manor")!
    const shopPin = atlasBefore.activeMap!.pins.find(p => p.id === "secret-shop")!
    assert.equal(manorPin.locationDescription, "Polished antique foyer.")
    assert.deepEqual(manorPin.npcsHere, [{ name: "Dame Olga", disposition: "Urgent" }])
    assert.equal(shopPin.locationDescription, undefined, "known (unvisited) pin must not leak full location.description")
    assert.equal(shopPin.summary, "Rumored bright yellow door")

    // Flipping met: true reveals alias on atlas, and clearing dmNotes / module works cleanly
    reloaded.upsertNPC("Eldeth Strikehelm", { met: true, dmNotes: "" })
    assert.equal(reloaded.npcs.find(n => n.name === "Eldeth Strikehelm")?.dmNotes, undefined)
    reloaded.setModule({ currentScene: "Part 2: High Market", notes: "" })
    assert.equal(reloaded.module?.currentScene, "Part 2: High Market")
    assert.equal(reloaded.module?.notes, undefined)
    saveCampaign(reloaded)

    const atlasAfter = buildAtlasPayload()
    assert.deepEqual(
      atlasAfter.activeMap!.pins.find(p => p.id === "manor")!.npcsHere.map(n => n.name),
      ["Dame Olga", "Stocky dwarf guard"],
    )

    reloaded.setModule(null)
    assert.equal(reloaded.module, undefined)
  })

  test("encounter_add_combatant adds Wave 2 enemies and allies mid-combat without resetting turn, round, or battle map", () => {
    saveChar(new Character({
      name: TEST_HERO,
      characterClass: "Paladin",
      level: 1,
      abilityScores: { str: 16, dex: 10, con: 14, int: 10, wis: 10, cha: 16 },
      maxHP: 12,
      ac: 16,
    }))
    saveChar(new Character({
      name: TEST_WIZARD,
      characterClass: "Wizard",
      level: 1,
      abilityScores: { str: 8, dex: 14, con: 12, int: 16, wis: 12, cha: 10 },
      maxHP: 7,
      ac: 12,
    }))

    const enc = startEncounter(
      null,
      [
        { name: TEST_HERO, modifier: 0, team: "party" },
        { name: TEST_WIZARD, modifier: 2, team: "party" },
        { name: "Goblin 1", monster: "Goblin", modifier: 2, team: "enemies" },
      ],
      { partyMembers: [TEST_HERO, TEST_WIZARD] },
    )
    generateEncounterMap(enc, { kind: "wilderness", size: "small", seed: "wave-test", autoPlace: true, partyMembers: [TEST_HERO, TEST_WIZARD] })
    enc.upsertAoe({ id: "web1", shape: "cube", x: 5, y: 5, sizeFt: 20, angleDeg: 0, label: "Web" })
    enc.nextTurn()
    const actorBefore = enc.getCurrentTurn().name
    const roundBefore = enc.round
    const heroPosBefore = { ...enc.combatantNamed(TEST_HERO).position! }

    // Drop Wave 1 enemy -> combatOver becomes true
    enc.applyDamage("Goblin 1", 99)
    assert.equal(enc.isCombatOver(), true)

    // Add Wave 2 + allied NPC mid-combat on fixed initiative & explicit/auto positions
    const res = addCombatantsToEncounter(
      enc,
      [
        { name: "Callie Greenbottle", hp: 13, maxHp: 13, ac: 15, modifier: 2, initiative: 12, team: "party", x: 4, y: 4 },
        { name: "Goblin 2", monster: "Goblin", modifier: 2, initiative: 10, team: "enemies" },
        { name: "Goblin 3", monster: "Goblin", modifier: 2, initiative: 10, team: "enemies", x: 14, y: 8 },
      ],
      { partyMembers: [TEST_HERO, TEST_WIZARD], autoPlace: true },
    )

    assert.equal(res.round, roundBefore)
    assert.equal(enc.getCurrentTurn().name, actorBefore, "current turn must stay anchored on the same combatant")
    assert.equal(enc.isCombatOver(), false, "adding Wave 2 enemies revives active conflict")
    assert.deepEqual(enc.combatantNamed(TEST_HERO).position, heroPosBefore, "existing token positions stay intact")
    assert.equal(enc.battleMap!.aoes.length, 1, "existing AoE templates stay intact")
    assert.deepEqual(res.placed["Callie Greenbottle"], { x: 4, y: 4 })
    assert.deepEqual(res.placed["Goblin 3"], { x: 14, y: 8 })
    assert.ok(res.placed["Goblin 2"], "auto-placed newcomer gets valid grid coordinates")
    assert.equal(enc.combatantNamed("Callie Greenbottle").initiative, 12)
    assert.equal(enc.combatantNamed("Goblin 2").initiative, 10)

    // Duplicate persisted hero slug is refused
    assert.throws(
      () => addCombatantsToEncounter(enc, [{ name: TEST_HERO.toLowerCase(), modifier: 0, team: "party" }]),
      /already in this encounter/,
    )
    // Duplicate combatant name is refused
    assert.throws(
      () => addCombatantsToEncounter(enc, [{ name: "Goblin 2", monster: "Goblin", modifier: 2, team: "enemies" }]),
      /Duplicate combatant name/,
    )
    // Partial x without y (or y without x) is refused
    assert.throws(
      () => addCombatantsToEncounter(enc, [{ name: "Goblin 4", monster: "Goblin", modifier: 2, team: "enemies", x: 5 }]),
      /provide both x and y/,
    )
  })

  test("encounter_add_combatant preserves round rollover when adding ahead of and behind current turn, and ignores downed corpses when auto-placing", () => {
    const enc = new Encounter([
      { name: "Paladin", hp: 12, maxHp: 12, ac: 16, initiative: 18, isPersistedCharacter: false, xp: 0, team: "party" },
      { name: "Wizard", hp: 7, maxHp: 7, ac: 12, initiative: 14, isPersistedCharacter: false, xp: 0, team: "party" },
      { name: "Blight 1", hp: 7, maxHp: 7, ac: 14, initiative: 8, isPersistedCharacter: false, xp: 25, team: "enemies" },
    ])
    generateEncounterMap(enc, { kind: "wilderness", size: "small", seed: "rollover-test", autoPlace: false })
    enc.setTokenPosition("Paladin", 2, 7)
    enc.setTokenPosition("Wizard", 1, 7)
    // Put Blight 1 right next to Paladin and kill it there
    enc.setTokenPosition("Blight 1", 3, 7)
    enc.nextTurn() // Wizard's turn (round 1)
    assert.equal(enc.getCurrentTurn().name, "Wizard")
    enc.applyDamage("Blight 1", 20)

    // Add an ally AHEAD of current turn (init 20) and an enemy BEHIND current turn (init 10)
    const added = addCombatantsToEncounter(enc, [
      { name: "Callie", hp: 13, maxHp: 13, ac: 15, modifier: 2, initiative: 20, team: "party" },
      { name: "Blight 2", hp: 7, maxHp: 7, ac: 14, modifier: 2, initiative: 10, team: "enemies" },
    ])
    assert.equal(enc.round, 1)
    assert.equal(enc.getCurrentTurn().name, "Wizard")
    // Blight 2 must anchor to default enemy quadrant (east side, x >= 10), NOT Blight 1's corpse at x=3!
    assert.ok(added.placed["Blight 2"].x >= 10, `expected Wave 2 enemy on east side, got x=${added.placed["Blight 2"].x}`)

    // Step turns: Wizard -> Blight 2 (still round 1) -> skips downed Blight 1 -> Callie (round 2!) -> Paladin (round 2)
    assert.equal(enc.nextTurn().name, "Blight 2")
    assert.equal(enc.round, 1)
    assert.equal(enc.nextTurn().name, "Callie")
    assert.equal(enc.round, 2)
    assert.equal(enc.nextTurn().name, "Paladin")
    assert.equal(enc.round, 2)
  })

  test("briefNPCs prioritizes met NPCs above 15 pre-seeded unmet NPCs and never leaks unmet count in npcsOmitted", () => {
    const camp = new Campaign({
      name: TEST_CAMPAIGN,
      npcs: [
        { name: "Met Elder", description: "Town elder", disposition: "Friendly", met: true },
        { name: "Met Guard", description: "Gate guard", disposition: "Warm", met: true },
        ...Array.from({ length: 15 }, (_, i) => ({
          name: `Hidden NPC ${i + 1}`,
          description: "Pre-seeded module NPC",
          disposition: "Indifferent",
          met: false,
        })),
      ],
    })
    const dmBrief = campaignBrief(camp, [])
    assert.equal(dmBrief.npcs[0].name, "Met Guard")
    assert.equal(dmBrief.npcs[1].name, "Met Elder")
    assert.equal(dmBrief.npcs.length, 12)
    assert.equal(dmBrief.npcsOmitted, 5)

    const safeBrief = campaignView(camp, { withSecrets: false }) as {
      npcs: { name: string }[]
      npcsOmitted?: number
    }
    assert.deepEqual(safeBrief.npcs.map(n => n.name), ["Met Guard", "Met Elder"])
    assert.equal(safeBrief.npcsOmitted, undefined, "player brief must not leak hidden unmet NPC count")
  })

  test("custom Battle Map backgroundImage loads securely, renders transparent grid SVG, and round-trips through snapshots", () => {
    const camp = new Campaign({ name: TEST_CAMPAIGN })
    const mapsDir = path.join(tmpCampaignsDir, "module-features-test-campaign", "maps")
    fs.mkdirSync(mapsDir, { recursive: true })
    fs.writeFileSync(path.join(mapsDir, "garden-atlas.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0]))
    saveCampaign(camp)

    const enc = new Encounter([
      { name: "Paladin", hp: 12, maxHp: 12, ac: 16, initiative: 15, isPersistedCharacter: false, xp: 0, team: "party" },
      { name: "Blight", hp: 7, maxHp: 7, ac: 14, initiative: 11, isPersistedCharacter: false, xp: 25, team: "enemies" },
    ])

    // Reject missing, no-campaign, or path-traversal filenames
    assert.throws(
      () => generateEncounterMap(enc, { backgroundImage: "garden-atlas.jpg" }),
      /requires an active campaign/,
    )
    assert.throws(
      () => generateEncounterMap(enc, { backgroundImage: "../../secret.jpg", campaignName: TEST_CAMPAIGN }),
      /not found/,
    )
    assert.throws(
      () => generateEncounterMap(enc, { backgroundImage: "missing.jpg", campaignName: TEST_CAMPAIGN }),
      /Available images: garden-atlas\.jpg/,
    )

    // Load real custom battle map with 16x16 grid calibration
    const gen = generateEncounterMap(enc, {
      backgroundImage: "garden-atlas.jpg",
      widthCells: 16,
      heightCells: 16,
      gridScale: 5,
      autoPlace: true,
      campaignName: TEST_CAMPAIGN,
    })
    assert.equal(gen.config.backgroundImage, "garden-atlas.jpg")
    assert.equal(gen.config.widthCells, 16)
    assert.equal(gen.config.heightCells, 16)
    assert.deepEqual(gen.availableMapImages, ["garden-atlas.jpg"])
    assert.ok(gen.line.includes('custom art "garden-atlas.jpg"'))

    // Snapshot round-trip preserves backgroundImage and dimensions
    const restored = Encounter.fromJSON(JSON.parse(JSON.stringify(enc.toJSON())))
    assert.equal(restored.battleMap?.config.backgroundImage, "garden-atlas.jpg")
    assert.equal(restored.battleMap?.config.widthCells, 16)

    // App payload exposes backgroundImage metadata + transparent grid SVG
    const payload = buildBattleMapAppPayload(restored, { campaignName: TEST_CAMPAIGN })
    assert.equal(payload.backgroundImage.hasBackgroundImage, true)
    assert.equal(payload.backgroundImage.filename, "garden-atlas.jpg")
    assert.ok(typeof payload.backgroundImage.imageHash === "string" && payload.backgroundImage.imageHash.length > 0)
    assert.ok(payload.mapSvg?.includes('viewBox="0 0 640 640"'))
    assert.ok(payload.mapSvg?.includes('fill="url(#map-grid)"'))

    // Base64 image loader works identically to atlas loader
    const img = loadEncounterMapBackgroundImage(restored, TEST_CAMPAIGN)
    assert.equal(img.mimeType, "image/jpeg")
    assert.equal(img.filename, "garden-atlas.jpg")
    assert.ok(img.dataUri.startsWith("data:image/jpeg;base64,"))
  })
})
