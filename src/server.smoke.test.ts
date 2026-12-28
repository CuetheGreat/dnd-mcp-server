// End-to-end check of the real server over stdio: the full tool/prompt/resource surface against a
// committed snapshot, then one scripted session. The server runs as a child process (importing
// index.ts here would hang the test runner on stdin), against a throwaway data folder.
// UPDATE_SURFACE=1 rewrites the snapshot after an intended surface change.
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const surfaceFile = path.join(repoRoot, "src/__fixtures__/surface.json")
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dnd-mcp-smoke-"))
const client = new Client({ name: "smoke-test", version: "0.0.0" })

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  const text = (result.content as Array<{ type: string; text?: string }>).map(c => c.text ?? "").join("\n")
  assert.ok(!result.isError, `${name} failed: ${text}`)
  return text
}

before(async () => {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", path.join(repoRoot, "src/index.ts")],
    cwd: repoRoot,
    env: { ...(process.env as Record<string, string>), DND_MCP_DATA_DIR: dataDir },
    stderr: "ignore",
  }))
})

after(async () => {
  await client.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

describe("server smoke", () => {
  test("tool, prompt and resource surface matches the snapshot", async () => {
    const surface = {
      tools: (await client.listTools()).tools.map(t => t.name).sort(),
      prompts: (await client.listPrompts()).prompts.map(p => p.name).sort(),
      resources: (await client.listResources()).resources.map(r => r.uri).sort(),
      resourceTemplates: (await client.listResourceTemplates()).resourceTemplates.map(r => r.uriTemplate).sort(),
    }
    if (process.env.UPDATE_SURFACE) fs.writeFileSync(surfaceFile, JSON.stringify(surface, null, 2) + "\n")
    assert.deepEqual(surface, JSON.parse(fs.readFileSync(surfaceFile, "utf8")))
  })

  test("roll_encounter never rolls a deadly group past the cap", async () => {
    for (let i = 0; i < 15; i++) {
      const text = await call("roll_encounter", { partyLevels: [1, 1], difficulty: "deadly" })
      const result = JSON.parse(text.slice(text.indexOf("\n") + 1))
      assert.ok(result.adjustedXP <= 1.5 * result.partyThresholds.deadly, text)
    }
  })

  test("a scripted session runs end to end", async () => {
    const read = async (uri: string) => JSON.parse(((await client.readResource({ uri })).contents[0] as { text: string }).text)
    await call("start_campaign", { name: "Smoke Campaign" })
    await call("create_character_from_srd", {
      name: "Mira",
      species: "Elf",
      class: "Fighter",
      background: "Acolyte",
      abilityScores: { str: 15, dex: 14, con: 13, int: 10, wis: 12, cha: 8 },
      abilityScoreIncrease: { int: 2, wis: 1 },
      skillProficiencies: ["Athletics", "Perception"],
      classEquipmentChoice: "B",
      backgroundEquipmentChoice: "A",
      isPlayerCharacter: true,
    })
    await call("party_member", { name: "Mira" })
    assert.match(await call("character_ability_check", { name: "Mira", ability: "str", skill: "Athletics", dc: 10 }), /Mira Athletics check/)

    await call("start_encounter", { combatants: [{ name: "Goblin 1", monster: "Goblin", team: "enemies" }], includeParty: true })
    // A staged fight resets the wandering-encounter clock and starts its lull, like a rolled one.
    assert.deepEqual(JSON.parse(await call("get_campaign")).encounterClock, { tempo: "steady", nextFightChance: "0/20", quietChecks: 0, lull: 1 })
    // One round in initiative order, as the DM would run it: whoever is up acts, then next_turn.
    for (let turn = 0; turn < 2; turn++) {
      const { currentTurn, combatants } = await read("dnd://encounter/current")
      const hp = (name: string) => combatants.find((c: { name: string; hp: number }) => c.name === name).hp
      if (currentTurn.name === "Goblin 1") {
        if (hp("Goblin 1") > 0) await call("encounter_attack", { attacker: "Goblin 1", target: "Mira", action: "Scimitar" })
      } else if (hp("Mira") === 0) {
        await call("character_death_save", { name: "Mira" })
      } else if (hp("Goblin 1") > 0) {
        await call("encounter_attack", { attacker: "Mira", target: "Goblin 1", ability: "str", damageNotation: "1d8+2" })
      }
      await call("next_turn")
    }
    await call("apply_damage", { name: "Goblin 1", amount: 100 })
    assert.match(await call("loot_creature", { target: "all", lootedBy: "Mira" }), /^Goblin 1 carried/)
    assert.equal((await read("dnd://encounter/current")).currentTurn.name !== undefined, true)
    assert.match(await call("end_encounter", { chaosDelta: 1, logText: "Mira held the bridge." }), /xp/i)
    assert.equal(JSON.parse(await call("get_campaign")).chaos, 6)

    assert.match(await call("upsert_npc", { name: "Old Tam", description: "A ferryman", disposition: "wary" }), /"created":true/)
    assert.match(await call("upsert_npc", { name: "Old Tam", disposition: "grateful" }), /"created":false.*"description":"A ferryman"/)
    assert.match(await call("upsert_npc", { name: "Old Tam", remove: true }), /"removed":true/)

    assert.equal((await read("dnd://srd/2014/monster/Goblin")).name, "Goblin")
    assert.equal((await read("dnd://character/Mira")).name, "Mira")
    assert.deepEqual((await read("dnd://party")).party.map((p: { name: string }) => p.name), ["Mira"])

    // A rolled fight runs straight from the check, party included, and is spent once started.
    let fight: { monster: string; count: number } | undefined
    for (let i = 0; i < 80 && !fight; i++) {
      const text = await call("encounter_check", {})
      const check = JSON.parse(text.slice(text.indexOf("\n") + 1))
      if (check.outcome === "fight") fight = check.encounter
    }
    assert.ok(fight, "no fight in 80 checks")
    const started = await call("start_encounter", { fromCheck: true, includeParty: true })
    const names = JSON.parse(started.slice(started.indexOf("\n") + 1)).combatants.map((c: { name: string }) => c.name).sort()
    assert.deepEqual(names, [...(fight.count === 1 ? [fight.monster] : Array.from({ length: fight.count }, (_, i) => `${fight!.monster} ${i + 1}`)), "Mira"].sort())
    await call("discard_encounter")
    const again = await client.callTool({ name: "start_encounter", arguments: { fromCheck: true } })
    assert.ok(again.isError)

    await call("party_long_rest")
    await call("close_session", { recap: "Mira cut down a goblin and rested." })

    assert.ok(fs.existsSync(path.join(dataDir, "characters", "mira.json")))
    assert.ok(fs.readdirSync(path.join(dataDir, "campaigns")).length === 1)
  })

  test("tool schemas avoid Gemini-incompatible constructs across all tools", async () => {
    const { tools } = await client.listTools()
    const violations: string[] = []
    const walk = (toolName: string, node: unknown, p: string) => {
      if (!node || typeof node !== "object") return
      const obj = node as Record<string, unknown>
      for (const key of ["$ref", "anyOf", "oneOf", "const", "exclusiveMinimum"]) {
        if (key in obj) violations.push(`${toolName} ${p} has "${key}"`)
      }
      if (Array.isArray(obj.enum) && obj.enum.some(v => typeof v !== "string")) {
        violations.push(`${toolName} ${p} has non-string enum`)
      }
      if (obj.properties && typeof obj.properties === "object") {
        for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>)) walk(toolName, v, `${p}.${k}`)
      }
      if (obj.items) walk(toolName, obj.items, `${p}[]`)
    }
    for (const t of tools) walk(t.name, t.inputSchema, "$")
    assert.deepEqual(violations, [])
  })

  test("handler guards: enemy heal scrubbing, resource query validation, atlas removeOnly, and saving throw skill isolation", async () => {
    await call("start_campaign", { name: "Guard Test Campaign" })
    await call("create_character", {
      name: "Guard Hero",
      abilityScores: { str: 10, dex: 14, con: 12, int: 10, wis: 10, cha: 10 },
      maxHP: 20,
      ac: 14,
      isPlayerCharacter: true,
    })
    await call("party_member", { name: "Guard Hero" })

    // Enemy heal in encounter masks exact HP on the player summary line while preserving dmLine in JSON
    await call("start_encounter", {
      combatants: [
        { name: "Guard Hero", team: "party" },
        { name: "Goblin Scout", monster: "Goblin", team: "enemies" },
        { name: "Hireling", hp: 12, maxHp: 12, ac: 13, team: "party" },
      ],
    })
    await call("apply_damage", { name: "Goblin Scout", amount: 5 })
    const healText = await call("heal", { name: "Goblin Scout", amount: 2 })
    const [healPlayerLine, healJsonStr] = healText.split("\n")
    assert.doesNotMatch(healPlayerLine, /\d+\/\d+\s*HP/)
    assert.match(healPlayerLine, /Goblin Scout regains vitality/)
    assert.match(JSON.parse(healJsonStr).dmLine, /Goblin Scout: \d+\/\d+ HP/)
    // encounter_tactics treats ad-hoc team:"party" allies as party (rejected) and enemies as valid
    const badTactics = await client.callTool({ name: "encounter_tactics", arguments: { combatantName: "Hireling" } })
    assert.ok(badTactics.isError)
    assert.match(await call("encounter_tactics", { combatantName: "Goblin Scout" }), /\[DM Tactics\] Goblin Scout/)
    // ui_get_battle_map returns unchanged on same fight, and fresh payload on a new fight at same version
    const map1 = JSON.parse(await call("ui_get_battle_map", {}))
    assert.equal(JSON.parse(await call("ui_get_battle_map", { sinceVersion: map1.version })).unchanged, true)
    // character_attack with dmOverride does not log a ruling if validation fails
    const logBefore = JSON.parse(await call("get_campaign", { detail: "full", fullLog: true })).log.length
    const badAtk = await client.callTool({
      name: "character_attack",
      arguments: { name: "Guard Hero", targetAC: 15, dmOverride: "legendary action" },
    })
    assert.ok(badAtk.isError)
    const logAfter = JSON.parse(await call("get_campaign", { detail: "full", fullLog: true })).log.length
    assert.equal(logAfter, logBefore)
    await call("discard_encounter")
    await call("start_encounter", { combatants: [{ name: "Bandit Scout", monster: "Bandit", team: "enemies" }], includeParty: true })
    const map2 = JSON.parse(await call("ui_get_battle_map", { sinceVersion: map1.version }))
    assert.notEqual(map2.unchanged, true)
    assert.ok(map2.encounter.combatants.some((c: { name: string }) => c.name === "Bandit Scout"))
    await call("discard_encounter")

    // Resource queryInt rejects malformed numbers instead of returning NaN
    await assert.rejects(() => client.readResource({ uri: "dnd://srd/2014/monster?limit=abc" }), /non-negative integer/)
    await assert.rejects(() => client.readResource({ uri: "dnd://campaign/current/log/10abc" }), /non-negative integer/)

    // Atlas upsert_map_pin remove: true rejects stray update fields
    await call("upsert_map", { name: "Test Region" })
    await call("upsert_map_pin", { name: "Start", x: 10, y: 10 })
    const badRemove = await client.callTool({ name: "upsert_map_pin", arguments: { name: "Start", remove: true, x: 50 } })
    assert.ok(badRemove.isError)

    // set_time accepts month as string number ("11") and travel_to rollWeather uses arrival season
    await call("set_time", { year: 1492, month: "11", day: 30, hour: 20 })
    await call("upsert_map_pin", { name: "Winter Pass", x: 60, y: 60 })
    await call("upsert_map_route", { from: "Start", to: "Winter Pass", travelHours: 48 })
    await call("upsert_map_pin", { name: "Start", setPartyHere: true })
    const travelText = await call("travel_to", { destination: "Winter Pass", rollWeather: true })
    const travelJson = JSON.parse(travelText.slice(travelText.indexOf("\n") + 1))
    assert.equal(travelJson.time.season, "Winter")
    assert.equal(travelJson.weatherRoll.season, "Winter")

    // character_add_temp_hp enforces XOR on expiresIn
    const badTemp = await client.callTool({
      name: "character_add_temp_hp",
      arguments: { name: "Guard Hero", amount: 5, expiresIn: { rounds: 2, rest: "shortRest" } },
    })
    assert.ok(badTemp.isError)
    await call("character_add_temp_hp", { name: "Guard Hero", amount: 5, expiresIn: { rounds: 2 } })

    // dnd://character/{name} strips private companion journal & bonds while get_character keeps them
    await call("character_set_persona", {
      name: "Guard Hero",
      voice: "measured",
      journal: "Private journal thought",
      bonds: [{ target: "Mira", stance: "wary", note: "wary trust" }],
    })
    const dmChar = JSON.parse(await call("get_character", { name: "Guard Hero" }))
    assert.equal(dmChar.persona.journal, "Private journal thought")
    assert.deepEqual(dmChar.persona.bonds, { Mira: { stance: "wary", note: "wary trust" } })
    const resChar = JSON.parse(((await client.readResource({ uri: "dnd://character/Guard%20Hero" })).contents[0] as { text: string }).text)
    assert.equal(resChar.persona.voice, "measured")
    assert.equal("journal" in resChar.persona, false)
    assert.equal("bonds" in resChar.persona, false)

    // character_spend_hit_dice rejects non-5e hitDieSize; set_campaign rejects damageCapPercent 1..9
    const badDie = await client.callTool({ name: "character_spend_hit_dice", arguments: { name: "Guard Hero", count: 1, hitDieSize: 7 } })
    assert.ok(badDie.isError)
    const badCap = await client.callTool({ name: "set_campaign", arguments: { soloRules: { damageCapPercent: 5 } } })
    assert.ok(badCap.isError)
    await call("set_campaign", { soloRules: { damageCapPercent: 50 } })

    // ui_toggle_condition, ui_adjust_hp, and fogged ui_generate_map/ui_aoe mask enemy secrets & honor damageCapPercent
    await call("start_encounter", {
      combatants: [{ name: "Goblin Spy", monster: "Goblin", team: "enemies" }],
      includeParty: true,
    })
    const condText = await call("ui_toggle_condition", { name: "Goblin Spy", condition: "Prone" })
    const condJson = JSON.parse(condText.slice(condText.indexOf("\n") + 1))
    assert.equal("hp" in condJson, false)
    assert.equal("ac" in condJson, false)
    assert.equal("monsterName" in condJson, false)
    assert.equal(typeof condJson.woundState, "string")

    const adjEnemyText = await call("ui_adjust_hp", { name: "Goblin Spy", delta: -2 })
    const [adjEnemyLine, adjEnemyJsonStr] = adjEnemyText.split("\n")
    assert.doesNotMatch(adjEnemyLine, /\d+\/\d+/)
    const adjEnemyJson = JSON.parse(adjEnemyJsonStr)
    assert.equal("hp" in adjEnemyJson, false)
    assert.equal("maxHp" in adjEnemyJson, false)
    const badEnemyAdj = await client.callTool({ name: "ui_adjust_hp", arguments: { name: "Goblin Spy", delta: -999 } })
    assert.ok(badEnemyAdj.isError)
    const badEnemyAdjText = (badEnemyAdj.content as Array<{ text?: string }>)[0]?.text ?? ""
    assert.doesNotMatch(badEnemyAdjText, /at most \d+/)

    // Party member damage via ui_adjust_hp honors soloRules.damageCapPercent (50% of 20 maxHP = 10 max damage; 5 tempHP absorbs 5 -> 15 HP)
    const adjPartyText = await call("ui_adjust_hp", { name: "Guard Hero", delta: -20 })
    const adjPartyJson = JSON.parse(adjPartyText.slice(adjPartyText.indexOf("\n") + 1))
    assert.equal(adjPartyJson.hp, 15)

    // Fogged ui_generate_map, ui_aoe, and enemy ui_move_token do not leak raw enemy stats/speed/placements/affected lists
    const genMapText = await call("ui_generate_map", { kind: "dungeon", size: "small", fogEnabled: true })
    const genMapJson = JSON.parse(genMapText.slice(genMapText.indexOf("\n") + 1))
    assert.equal(genMapJson.fogEnabled, true)
    assert.equal("placed" in genMapJson, false)
    // Drag enemy token far across the map: masks combatant stats, speed/remainingSpeedFt, speed-limit warning, and fogged distancesFt
    await call("ui_move_token", { name: "Goblin Spy", x: 1, y: 1 })
    const moveEnemyText = await call("ui_move_token", { name: "Goblin Spy", x: 15, y: 12 })
    const [moveEnemyLine, moveEnemyJsonStr] = moveEnemyText.split("\n")
    assert.doesNotMatch(moveEnemyLine, /exceeded speed/i)
    const moveEnemyJson = JSON.parse(moveEnemyJsonStr)
    assert.equal("hp" in moveEnemyJson.combatant, false)
    assert.equal("maxHp" in moveEnemyJson.combatant, false)
    assert.equal("ac" in moveEnemyJson.combatant, false)
    assert.equal("xp" in moveEnemyJson.combatant, false)
    assert.equal("monsterName" in moveEnemyJson.combatant, false)
    assert.equal("intel" in moveEnemyJson.combatant, false)
    assert.equal("speed" in moveEnemyJson, false)
    assert.equal("remainingSpeedFt" in moveEnemyJson, false)
    assert.equal("distancesFt" in moveEnemyJson, false)
    assert.ok(!(moveEnemyJson.warnings ?? []).some((w: string) => /exceeded speed/i.test(w)))
    // After revealing exactSpeed via Study, ui_move_token may report speed (still masking HP/AC/monsterName/intel)
    await call("encounter_reveal_intel", { name: "Goblin Spy", exactSpeed: true })
    const moveStudiedText = await call("ui_move_token", { name: "Goblin Spy", x: 2, y: 2 })
    const moveStudiedJson = JSON.parse(moveStudiedText.slice(moveStudiedText.indexOf("\n") + 1))
    assert.equal(typeof moveStudiedJson.speed, "number")
    assert.equal("hp" in moveStudiedJson.combatant, false)
    assert.equal("ac" in moveStudiedJson.combatant, false)

    const aoeText = await call("ui_aoe", { shape: "circle", x: 5, y: 5, sizeFt: 100, label: "Pulse" })
    const aoeJson = JSON.parse(aoeText.slice(aoeText.indexOf("\n") + 1))
    assert.equal("affected" in aoeJson, false)
    await call("discard_encounter")

    // search_web canon enrichment hooks on travel_to, set_time (festival), run_downtime (faction), and srd_lookup (full monster + miss)
    await call("upsert_map_pin", { name: "Luskan", x: 80, y: 20 })
    const luskanTravel = await call("travel_to", { destination: "Luskan" })
    const luskanJson = JSON.parse(luskanTravel.slice(luskanTravel.indexOf("\n") + 1))
    assert.equal(luskanJson.canonLookup?.domain, "forgottenrealms.fandom.com")

    const festTime = await call("set_time", { year: 1492, festival: "Highharvestide", hour: 9 })
    const festJson = JSON.parse(festTime.slice(festTime.indexOf("\n") + 1))
    assert.equal(festJson.festivalCanonLookup?.domain, "forgottenrealms.fandom.com")

    const facRes = await call("run_downtime", { action: "adjust_renown", faction: "Zhentarim", renownDelta: 2 })
    const facJson = JSON.parse(facRes.slice(facRes.indexOf("\n") + 1))
    assert.equal(facJson.factionCanonLookup?.domain, "forgottenrealms.fandom.com")

    const monFull = JSON.parse(await call("srd_lookup", { category: "monster", name: "Goblin", detail: "full" }))
    assert.equal(monFull.ecologyLookup?.domain, "forgottenrealms.fandom.com")

    const srdMiss = await client.callTool({ name: "srd_lookup", arguments: { category: "species", name: "Aasimar" } })
    assert.ok(srdMiss.isError)
    assert.match(((srdMiss.content as Array<{ text?: string }>)[0]?.text ?? ""), /search_web/i)

    // Immutable Ready-to-Play Roster (supporting starting levels > 1) + Evolved deployment + Snapshots
    const rosterCreate = JSON.parse(await call("create_character_from_srd", {
      name: "Kaelen Frost",
      species: "Human",
      class: "Fighter",
      background: "Soldier",
      abilityScores: { str: 15, dex: 13, con: 14, int: 10, wis: 12, cha: 8 },
      abilityScoreIncrease: { str: 2, con: 1 },
      skillProficiencies: ["Athletics", "Perception"],
      backgroundToolChoice: "Dice Set",
      classEquipmentChoice: "A",
      backgroundEquipmentChoice: "A",
      isPlayerCharacter: true,
      level: 3,
      subclass: "Champion",
      alignmentPreset: "Lawful Good",
      saveToRoster: true,
      backstoryDraftId: "kaelen-frost",
      rosterTags: ["fighter", "level-3"],
    }))
    assert.equal(rosterCreate.savedToRoster, true)
    assert.equal(rosterCreate.startingLevel, 3)

    // Rolled companion saved directly to Ready-to-Play Roster at Level 4 does NOT join active party
    const partyBeforeComp = JSON.parse(await call("get_campaign")).partyRoster.length
    const rolledCompText = await call("generate_companion", { level: 4, saveToRoster: true })
    const rolledComp = JSON.parse(rolledCompText.slice(rolledCompText.indexOf("\n") + 1))
    assert.equal(rolledComp.savedToRoster, true)
    assert.equal(rolledComp.blueprint.startingLevel, 4)
    assert.equal(JSON.parse(await call("get_campaign")).partyRoster.length, partyBeforeComp)

    // Deploy Kaelen Frost into play, mutate gold + XP, verify blueprint stays untouched
    const depText = await call("character_roster", { action: "deploy", name: "Kaelen Frost", addToParty: true })
    const depJson = JSON.parse(depText.slice(depText.indexOf("\n") + 1))
    assert.equal(depJson.deployed.level, 3)
    assert.equal(depJson.deployed.startingLevel, 3)
    await call("character_adjust_gold", { name: "Kaelen Frost", amount: 500, reason: "Adventure reward" })
    const bpAfter = JSON.parse(await call("character_roster", { action: "get", name: "Kaelen Frost" }))
    assert.equal(bpAfter.blueprint.startingLevel, 3)
    assert.notEqual(bpAfter.sheet.gold, JSON.parse(await call("get_character", { name: "Kaelen Frost" })).gold)

    // Save milestone snapshot + linked Adventure Chronicle chapter in one call, update, list, and export Living Biography
    const snapText = await call("character_snapshot", {
      action: "save",
      name: "Kaelen Frost",
      label: "Post Smoke",
      chronicleTitle: "Trial of the Smoke Bridge",
      chronicleSummary: "Kaelen held the northern crossing and earned the gratitude of the local watch.",
      titlesOrScars: ["Bridge-Warden"],
      notablePeople: ["Captain Rhea (grateful ally)"],
      signatureLoot: ["Silver Watch Signet"],
    })
    const snapJson = JSON.parse(snapText.slice(snapText.indexOf("\n") + 1))
    assert.equal(snapJson.snapshot.level, 3)
    assert.equal(snapJson.chapter.snapshotId, snapJson.snapshot.id)

    const chList = JSON.parse(await call("character_chronicle", { action: "list", name: "Kaelen Frost" }))
    assert.equal(chList.chapterCount, 1)

    const chAddText = await call("character_chronicle", {
      action: "add",
      name: "Kaelen Frost",
      title: "Return to Luskan",
      summary: "Negotiated safe passage along the Open Shore without shedding blood.",
    })
    const chAddJson = JSON.parse(chAddText.slice(chAddText.indexOf("\n") + 1))
    assert.equal(chAddJson.chapterCount, 2)

    const bio = JSON.parse(await call("character_chronicle", { action: "export", name: "Kaelen Frost" }))
    assert.equal(bio.chapterCount, 2)
    assert.match(bio.markdown, /Trial of the Smoke Bridge/)
    assert.match(bio.markdown, /Return to Luskan/)

    const allScope = JSON.parse(await call("list_characters", { scope: "all" }))
    assert.ok(allScope.readyToPlay.some((r: { name: string; startingLevel: number }) => r.name === "Kaelen Frost" && r.startingLevel === 3))
    assert.ok(allScope.evolved.some((e: { name: string; snapshotCount: number; chronicleCount: number }) => e.name === "Kaelen Frost" && e.snapshotCount === 1 && e.chronicleCount === 2))

    const rosterRes = JSON.parse(((await client.readResource({ uri: "dnd://roster" })).contents[0] as { text: string }).text)
    assert.ok(rosterRes.readyToPlay.length >= 2)
    assert.ok(rosterRes.evolved.some((e: { name: string }) => e.name === "Kaelen Frost"))
  })
})
