import "./testDataDir.js"
import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { recordSkillChallengeCheck, rollSkillChallenge, startExtendedSkillChallenge } from "./skillChallenge.js"

describe("skillChallenge", () => {
  test("rollSkillChallenge filters by environment and scales DCs by party tier", () => {
    const t1 = rollSkillChallenge({ environment: "dungeon", partyLevel: 2 }, () => 0)
    const t3 = rollSkillChallenge({ environment: "dungeon", partyLevel: 12 }, () => 0)
    assert.equal(t1.tier, 1)
    assert.equal(t3.tier, 3)
    assert.equal(t3.checks[0].dc, t1.checks[0].dc + 2)
    assert.ok(["dungeon", "any"].includes(t1.environment))
    // Embedded tier formulas in prose (DC X + tier, 1d6 per tier, 5 gp x tier) resolve to concrete numbers
    assert.doesNotMatch(t3.situation, /\+\s*tier|per\s+tier|x\s+tier/i)
    assert.doesNotMatch(t3.onSuccess, /\+\s*tier|per\s+tier|x\s+tier/i)
    assert.doesNotMatch(t3.onFailure, /\+\s*tier|per\s+tier|x\s+tier/i)
    assert.match(t3.onFailure, /3d6/)
    assert.match(t3.onFailure, /DC 15/)
  })

  test("extended group skill challenge tracks successes, failures, repeat warnings, and completion", () => {
    let state = startExtendedSkillChallenge({
      name: "Cross the Sinking Causeway",
      stakes: "Reach dry land before the tide swamps the cart",
      baseDc: 13,
      targetSuccesses: 3,
      maxFailures: 2,
    })

    const r1 = recordSkillChallengeCheck(state, { character: "Kai", skill: "Athletics", total: 15 })
    state = r1.state
    assert.equal(state.successes, 1)
    assert.equal(state.status, "active")

    const r2 = recordSkillChallengeCheck(state, { character: "Kai", skill: "Athletics", total: 10 })
    state = r2.state
    assert.equal(state.failures, 1)
    assert.ok(r2.repeatedSkillWarning)

    const r3 = recordSkillChallengeCheck(state, { character: "Milo", skill: "Survival", total: 16 })
    state = r3.state
    assert.equal(state.successes, 2)

    const r4 = recordSkillChallengeCheck(state, { character: "Lassie", skill: "Arcana", total: 14 })
    state = r4.state
    assert.equal(state.status, "succeeded")
    assert.equal(r4.suggestedXpDifficulty, "easy")
    assert.throws(() => recordSkillChallengeCheck(state, { character: "Kai", skill: "Perception", total: 20 }), /already succeeded/)
  })

  test("warns when a check uses a skill outside allowedSkills and rejects blank character/skill", () => {
    const state = startExtendedSkillChallenge({
      name: "Navigate the Bog",
      stakes: "Avoid sinking gear",
      baseDc: 13,
      allowedSkills: ["Survival", "Nature"],
    })
    assert.throws(() => recordSkillChallengeCheck(state, { character: "   ", skill: "Survival", total: 15 }), /non-empty `character`/)
    assert.throws(() => recordSkillChallengeCheck(state, { character: "Kai", skill: "  ", total: 15 }), /non-empty `skill`/)
    const unlisted = recordSkillChallengeCheck(state, { character: "Kai", skill: "Athletics", total: 15 })
    assert.ok(unlisted.unlistedSkillWarning)
    assert.match(unlisted.unlistedSkillWarning!, /outside the suggested skills/i)
    const listed = recordSkillChallengeCheck(unlisted.state, { character: "Milo", skill: "Survival", total: 15 })
    assert.equal(listed.unlistedSkillWarning, undefined)
  })
})
