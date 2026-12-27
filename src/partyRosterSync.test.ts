/**
 * Covers the party-roster-aware behavior index.ts's party_short_rest/party_long_rest,
 * get_campaign, start_encounter (includeParty), and suggest_encounter_difficulty handlers
 * implement on top of Campaign.partyMembers, via the real functions in party.ts. Campaign
 * objects here are used purely in-memory (like
 * encounterCampaignSync.test.ts) since none of this logic touches campaignStore/campaign.json;
 * characters are real, disk-backed characterStore records (like encounterCharacterSync.test.ts)
 * since the rest tools actually save to them.
 */
import "./testDataDir.js"
import { dataDir } from "./paths.js";
import { describe, test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { Character, characterSummary } from "./character.js";
import { save, loadOrThrow, exists, slugify } from "./characterStore.js";
import { Campaign } from "./campaign.js";
import {
  HEALING_SURGE_RESOURCE,
  HEROIC_BENNIES_RESOURCE,
  clearPartyHealingSurges,
  expandCombatantsWithParty,
  partyLongRest,
  partyShortRest,
  resolvePartyCharacters,
  resolvePartyLevels as resolvePartyLevelsFromCampaign,
  syncPartyBennies,
} from "./party.js";
import { createCampaignEffect } from "./boonsBanesFate.js";

// get_campaign's partyRoster composition.
function partyRoster(campaign: Campaign) {
  return resolvePartyCharacters(campaign.partyMembers).resolved.map(({ character }) => characterSummary(character));
}

const charactersDir = path.join(dataDir, "characters");

const createdNames: string[] = [];

afterEach(() => {
  for (const name of createdNames) {
    fs.rmSync(path.join(charactersDir, `${slugify(name)}.json`), { force: true });
  }
  createdNames.length = 0;
});

function makePersistedCharacter(name: string, overrides: Partial<Character> = {}): Character {
  const character = new Character({
    name,
    abilityScores: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
    maxHP: 10,
    ac: 10,
  });
  Object.assign(character, overrides);
  save(character);
  createdNames.push(name);
  return character;
}

function makeCampaign(partyMembers: string[]): Campaign {
  // Built like a loaded save, so older saves with case-duplicate entries can still be tested.
  return new Campaign({ name: "The Ember Hollow Saga", partyMembers: [...partyMembers] });
}

describe("start_encounter's includeParty expansion", () => {
  test("adds every party member not already listed explicitly", () => {
    makePersistedCharacter("Yasha");
    makePersistedCharacter("Beau");
    const campaign = makeCampaign(["Yasha", "Beau"]);

    const expanded = expandCombatantsWithParty([{ name: "Yasha", modifier: 0, xp: 0 }], true, campaign);

    assert.deepEqual(
      expanded.map(c => c.name).sort(),
      ["Beau", "Yasha"],
    );
  });

  test("added members join a listed party member's team, so the fight can end", () => {
    makePersistedCharacter("Yasha");
    makePersistedCharacter("Beau");
    const campaign = makeCampaign(["Yasha", "Beau"]);

    const expanded = expandCombatantsWithParty(
      [{ name: "Yasha", modifier: 0, xp: 0, team: "party" }, { name: "Goblin", modifier: 0, xp: 50, team: "enemies" }],
      true,
      campaign,
    );

    assert.equal(expanded.find(c => c.name === "Beau")!.team, "party");
  });

  test("defaults auto-added party members to team 'party' when no PC is listed explicitly but teams are in use", () => {
    makePersistedCharacter("Yasha");
    makePersistedCharacter("Beau");
    const campaign = makeCampaign(["Yasha", "Beau"]);

    const expanded = expandCombatantsWithParty(
      [
        { name: "Goblin", modifier: 2, xp: 50, team: "enemies" },
        { name: "Hireling", modifier: 1, xp: 0, team: "party" },
      ],
      true,
      campaign,
    );

    assert.equal(expanded.find(c => c.name === "Yasha")!.team, "party");
    assert.equal(expanded.find(c => c.name === "Beau")!.team, "party");
  });

  test("does not duplicate a party member already listed explicitly", () => {
    makePersistedCharacter("Yasha");
    const campaign = makeCampaign(["Yasha"]);

    const expanded = expandCombatantsWithParty([{ name: "Yasha", modifier: 0, xp: 0 }], true, campaign);

    assert.equal(expanded.filter(c => c.name === "Yasha").length, 1);
  });

  test("an explicit symbol-only combatant (\"???\") doesn't break the expansion", () => {
    makePersistedCharacter("Yasha");
    const campaign = makeCampaign(["Yasha"]);

    const expanded = expandCombatantsWithParty([{ name: "???", modifier: 0, xp: 0 }], true, campaign);

    assert.deepEqual(expanded.map(c => c.name), ["???", "Yasha"]);
  });

  test("silently skips a party member with no matching character record", () => {
    const campaign = makeCampaign(["Ghost"]);

    const expanded = expandCombatantsWithParty([], true, campaign);

    assert.deepEqual(expanded, []);
  });

  test("does not duplicate an explicit combatant whose name differs only in case from a party member", () => {
    makePersistedCharacter("Yasha");
    const campaign = makeCampaign(["Yasha"]);

    const expanded = expandCombatantsWithParty([{ name: "yasha", modifier: 0, xp: 0 }], true, campaign);

    assert.equal(expanded.length, 1);
  });

  test("leaves combatants untouched when includeParty is false", () => {
    const campaign = makeCampaign(["Yasha"]);
    const combatants = [{ name: "Goblin", modifier: 0, xp: 50 }];

    const expanded = expandCombatantsWithParty(combatants, false, campaign);

    assert.deepEqual(expanded, combatants);
  });
});

describe("suggest_encounter_difficulty's party-level derivation", () => {
  test("derives levels from every party member with a level set", () => {
    makePersistedCharacter("Yasha", { level: 3 });
    makePersistedCharacter("Beau", { level: 4 });
    const campaign = makeCampaign(["Yasha", "Beau"]);

    assert.deepEqual(resolvePartyLevelsFromCampaign(campaign).sort(), [3, 4]);
  });

  test("silently skips a party member with no matching character record", () => {
    makePersistedCharacter("Yasha", { level: 3 });
    const campaign = makeCampaign(["Yasha", "Ghost"]);

    assert.deepEqual(resolvePartyLevelsFromCampaign(campaign), [3]);
  });

  test("throws when no partyMembers resolve to a leveled character", () => {
    makePersistedCharacter("Yasha"); // no level set
    const campaign = makeCampaign(["Yasha", "Ghost"]);

    assert.throws(() => resolvePartyLevelsFromCampaign(campaign), /pass partyLevels explicitly/);
  });

  test("throws for an empty party", () => {
    const campaign = makeCampaign([]);

    assert.throws(() => resolvePartyLevelsFromCampaign(campaign), /pass partyLevels explicitly/);
  });
});

describe("get_campaign's partyRoster enrichment", () => {
  test("resolves each party member into a live characterSummary", () => {
    makePersistedCharacter("Yasha", { level: 2 });
    makePersistedCharacter("Beau");
    const campaign = makeCampaign(["Yasha", "Beau"]);

    const roster = partyRoster(campaign);

    assert.deepEqual(
      roster.map(r => r.name),
      ["Yasha", "Beau"],
    );
    assert.equal(roster[0].level, 2);
  });

  test("silently omits a party member with no matching character record", () => {
    makePersistedCharacter("Yasha");
    const campaign = makeCampaign(["Yasha", "Ghost"]);

    const roster = partyRoster(campaign);

    assert.deepEqual(
      roster.map(r => r.name),
      ["Yasha"],
    );
  });

  test("silently omits a party member whose file exists but fails to load", () => {
    createdNames.push("Corrupt");
    fs.mkdirSync(charactersDir, { recursive: true });
    fs.writeFileSync(path.join(charactersDir, `${slugify("Corrupt")}.json`), "not valid json");
    makePersistedCharacter("Yasha");
    const campaign = makeCampaign(["Corrupt", "Yasha"]);

    const roster = partyRoster(campaign);

    assert.deepEqual(
      roster.map(r => r.name),
      ["Yasha"],
    );
  });

  test("dedupes two partyMembers strings that slugify to the same character", () => {
    makePersistedCharacter("Yasha", { level: 5 });
    const campaign = makeCampaign(["Yasha", "YASHA"]);

    const roster = partyRoster(campaign);

    assert.equal(roster.length, 1);
  });
});

describe("party_short_rest", () => {
  test("rests every party member with a real character record", () => {
    const yasha = makePersistedCharacter("Yasha");
    yasha.addResource("Rage", 2, "shortRest");
    yasha.useResource("Rage");
    save(yasha);
    makePersistedCharacter("Beau");
    const campaign = makeCampaign(["Yasha", "Beau"]);

    const result = partyShortRest(campaign);

    assert.deepEqual(
      result.rested.map(r => r.name),
      ["Yasha", "Beau"],
    );
    const yashaRested = result.rested.find(r => r.name === "Yasha")!;
    assert.deepEqual(yashaRested.resources, [{ name: "Rage", current: 2, max: 2, recharge: "shortRest" }]);
    assert.deepEqual(result.skipped, []);
    assert.equal(loadOrThrow("Yasha").getResource("Rage")?.current, 2);
  });

  test("silently skips a party member with no matching character record", () => {
    makePersistedCharacter("Yasha");
    const campaign = makeCampaign(["Yasha", "Ghost"]);

    const result = partyShortRest(campaign);

    assert.deepEqual(
      result.rested.map(r => r.name),
      ["Yasha"],
    );
    assert.deepEqual(result.skipped, ["Ghost"]);
  });

  test("dedupes two partyMembers strings that slugify to the same character, resting it once", () => {
    makePersistedCharacter("Yasha");
    const campaign = makeCampaign(["Yasha", "YASHA"]);

    const result = partyShortRest(campaign);

    assert.deepEqual(
      result.rested.map(r => r.name),
      ["Yasha"],
    );
  });
});

describe("party_long_rest", () => {
  test("long-rests every party member and reports hp/hitDice/exhaustion", () => {
    const yasha = makePersistedCharacter("Yasha", { level: 2 });
    yasha.takeDamage(8);
    save(yasha);
    makePersistedCharacter("Beau");
    const campaign = makeCampaign(["Yasha", "Beau"]);

    const result = partyLongRest(campaign);

    assert.equal(result.results.length, 2);
    const yashaResult = result.results.find(r => r.name === "Yasha")!;
    assert.equal(yashaResult.hp, 10);
    assert.deepEqual(result.skipped, []);
    assert.equal(loadOrThrow("Yasha").hp, 10);
  });

  test("silently skips a party member with no matching character record", () => {
    makePersistedCharacter("Yasha");
    const campaign = makeCampaign(["Yasha", "Ghost"]);

    const result = partyLongRest(campaign);

    assert.deepEqual(result.results.map(r => r.name), ["Yasha"]);
    assert.deepEqual(result.skipped, ["Ghost"]);
  });

  test("dedupes two partyMembers strings that slugify to the same character, reducing Exhaustion by only 1 level", () => {
    const yasha = makePersistedCharacter("Yasha");
    yasha.addCondition("Exhaustion", { level: 2 });
    save(yasha);
    const campaign = makeCampaign(["Yasha", "YASHA"]);

    const result = partyLongRest(campaign);

    assert.equal(result.results.length, 1);
    assert.equal(loadOrThrow("Yasha").exhaustionLevel(), 1);
  });
});

describe("party_long_rest and the dead", () => {
  test("skips a dead party member instead of reviving them", () => {
    makePersistedCharacter("Rest Alive", { hp: 3 });
    makePersistedCharacter("Rest Dead", { hp: 0, deathSaveFailures: 3 });
    const result = partyLongRest(makeCampaign(["Rest Alive", "Rest Dead"]));

    assert.deepEqual(result.results.map(r => r.name), ["Rest Alive"]);
    assert.deepEqual(result.skipped, ["Rest Dead (dead)"]);
    assert.equal(loadOrThrow("Rest Dead").isDead(), true);
  });

  test("skips a party member at 0 hp: a long rest needs at least 1 hp", () => {
    makePersistedCharacter("Rest Up", { hp: 3 });
    makePersistedCharacter("Rest Down", { hp: 0, deathSaveFailures: 1 });
    const result = partyLongRest(makeCampaign(["Rest Up", "Rest Down"]));

    assert.deepEqual(result.skipped, ["Rest Down (at 0 HP: heal 1 first)"]);
    assert.equal(loadOrThrow("Rest Down").hp, 0);
  });
});

describe("includeParty and the dead", () => {
  test("a dead party member isn't added to the fight", () => {
    makePersistedCharacter("Party Alive");
    makePersistedCharacter("Party Dead", { hp: 0, deathSaveFailures: 3 });
    const expanded = expandCombatantsWithParty([], true, makeCampaign(["Party Alive", "Party Dead"]));
    assert.deepEqual(expanded.map(c => c.name), ["Party Alive"]);
  });
});

describe("resting in a fight", () => {
  test("party rests are refused while an encounter is running", async () => {
    const { Encounter } = await import("./encounter.js");
    makePersistedCharacter("PSR Sync Hero", { tempHP: 5, tempHPExpiry: { type: "rest", recharge: "shortRest" } });
    const encounter = new Encounter([
      { name: "PSR Sync Hero", hp: 10, maxHp: 10, ac: 10, initiative: 10, isPersistedCharacter: true, xp: 0, tempHp: 5 },
      { name: "Rat", hp: 1, maxHp: 1, ac: 10, initiative: 5, isPersistedCharacter: false, xp: 0 },
    ]);
    assert.throws(() => partyShortRest(makeCampaign(["PSR Sync Hero"]), encounter), /Can't rest during an encounter/);
    assert.throws(() => partyLongRest(makeCampaign(["PSR Sync Hero"]), encounter), /Can't rest during an encounter/);
    assert.equal(loadOrThrow("PSR Sync Hero").tempHP, 5);
  });
});

describe("party rests and worldClock auto-advance", () => {
  test("party_short_rest (+1h) and party_long_rest (+8h) advance Harptos clock when initialized", () => {
    makePersistedCharacter("Clock Hero", { hp: 5 });
    const campaign = makeCampaign(["Clock Hero"]);
    campaign.setWorldClock({ year: 1492, month: "Flamerule", day: 30, hour: 21, minute: 0 });

    const shortRes = partyShortRest(campaign);
    assert.equal(shortRes.time?.hour, 22);
    assert.equal(shortRes.time?.day, 30);

    // 22:00 + 8h -> 06:00 next day, which after 30 Flamerule is Midsummer!
    const longRes = partyLongRest(campaign);
    assert.equal(longRes.time?.festival, "Midsummer");
    assert.equal(longRes.time?.hour, 6);
    assert.deepEqual(longRes.crossedFestivals, ["Midsummer, 1492 DR"]);
  });

  test("party_long_rest does not advance worldClock when nobody could rest", () => {
    makePersistedCharacter("Fallen Clock Hero", { hp: 0, deathSaveFailures: 1 });
    const campaign = makeCampaign(["Fallen Clock Hero"]);
    campaign.setWorldClock({ year: 1492, month: "Hammer", day: 1, hour: 10 });

    const longRes = partyLongRest(campaign);
    assert.equal(longRes.results.length, 0);
    assert.equal(longRes.time, undefined);
    assert.equal(campaign.worldClock?.hour, 10);
  });

  test("partyLongRest expires effects only for rested members + Party, and syncPartyBennies / maxHpPerLevel work end-to-end", () => {
    makePersistedCharacter("RestedSolo", { hp: 10, maxHP: 12 });
    makePersistedCharacter("DownedAlly", { hp: 0, maxHP: 12, deathSaveFailures: 1 });
    const campaign = makeCampaign(["RestedSolo", "DownedAlly"]);
    campaign.setSoloRules({ maxHpPerLevel: true, benniesPerSession: 3 });
    campaign.addEffect(createCampaignEffect("boon", { name: "Clear Mind", duration: "long_rest", effect: "Adv Fear" }, "RestedSolo", 0));
    campaign.addEffect(createCampaignEffect("bane", { name: "Heavy Fatigue", duration: "long_rest", effect: "Fatigue" }, "DownedAlly", 1));
    campaign.addEffect(createCampaignEffect("boon", { name: "Camp Ward", duration: "long_rest", effect: "Warmth" }, "Party", 2));

    const longRes = partyLongRest(campaign);
    assert.deepEqual(longRes.expiredCampaignEffects?.map(e => e.name).sort(), ["Camp Ward", "Clear Mind"]);
    // DownedAlly did not rest -> keeps their personal long_rest effect
    assert.deepEqual(campaign.activeEffects.map(e => e.name), ["Heavy Fatigue"]);

    // syncPartyBennies creates/refreshes per-session Heroic Bennies pool (recharge: "session" — survives long rests!)
    const synced = syncPartyBennies(campaign, { resetToFull: true });
    assert.deepEqual(synced, ["RestedSolo", "DownedAlly"]);
    const rested = loadOrThrow("RestedSolo");
    assert.equal(rested.getResource(HEROIC_BENNIES_RESOURCE)?.current, 3);
    assert.equal(rested.getResource(HEROIC_BENNIES_RESOURCE)?.recharge, "session");
    rested.useResource(HEROIC_BENNIES_RESOURCE, 2);
    save(rested);

    // Long rest must NOT refill per-session Heroic Bennies
    partyLongRest(campaign);
    assert.equal(loadOrThrow("RestedSolo").getResource(HEROIC_BENNIES_RESOURCE)?.current, 1);

    // close_session / explicit reset refills them to full
    syncPartyBennies(campaign, { resetToFull: true });
    assert.equal(loadOrThrow("RestedSolo").getResource(HEROIC_BENNIES_RESOURCE)?.current, 3);

    // Disabling benniesPerSession removes the pool cleanly from sheets
    campaign.setSoloRules({ benniesPerSession: 0 });
    const removed = syncPartyBennies(campaign);
    assert.deepEqual(removed, ["RestedSolo", "DownedAlly"]);
    assert.equal(loadOrThrow("RestedSolo").getResource(HEROIC_BENNIES_RESOURCE), undefined);

    // maxHp: true takes full hit die + CON mod on level-up
    const lv = loadOrThrow("RestedSolo").levelUp(10, { roll: true, maxHp: true });
    assert.equal(lv.hpGained, 10); // CON 10 (+0) + full d10

    // clearPartyHealingSurges removes orphaned Healing Surge pools when healingSurges is toggled off
    const withSurge = loadOrThrow("RestedSolo");
    withSurge.addResource(HEALING_SURGE_RESOURCE, 1, "both");
    save(withSurge);
    assert.deepEqual(clearPartyHealingSurges(campaign), ["RestedSolo"]);
    assert.equal(loadOrThrow("RestedSolo").getResource(HEALING_SURGE_RESOURCE), undefined);
  });

  test("partyShortRest skips dead members, resolvePartyCharacters skips unsluggable names, and sustained buffs stay cleared across rest saves", () => {
    const caster = makePersistedCharacter("RestCaster", { concentration: "Shield of Faith" });
    const ally = makePersistedCharacter("RestAlly");
    ally.addCondition("Shield of Faith", { acBonus: 2, sourceCaster: "RestCaster" });
    save(ally);
    const dead = makePersistedCharacter("RestDead", { hp: 0, deathSaveFailures: 3 });
    dead.addResource("Second Wind", 1, "shortRest");
    dead.useResource("Second Wind");
    save(dead);

    const camp = makeCampaign(["RestCaster", "RestAlly", "RestDead", "???"]);
    const res = partyShortRest(camp);
    assert.deepEqual(res.rested.map(r => r.name), ["RestCaster", "RestAlly"]);
    assert.ok(res.skipped.includes("RestDead (dead)"));
    assert.ok(res.skipped.includes("???"));
    // Dead character's resources were NOT refilled
    assert.equal(loadOrThrow("RestDead").getResource("Second Wind")?.current, 0);
    // Shield of Faith on RestAlly (saved AFTER RestCaster in the loop) must remain cleared on disk!
    assert.equal(loadOrThrow("RestAlly").hasCondition("Shield of Faith"), false);
    assert.equal(loadOrThrow(caster.name).concentration, undefined);
  });
});
