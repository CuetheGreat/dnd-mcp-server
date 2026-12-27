/**
 * Structured Skill Challenge Engine (Tier-Scaled Vignettes + Extended Group Challenges).
 *
 * Supports:
 * 1) Instant tier-scaled non-combat vignette challenges (DC = baseDc + partyTier) with
 *    concrete rewards (Clue Point, Boon, surprise, Inspiration) and real failure stakes.
 * 2) Extended multi-check group skill challenges (X successes before Y failures) persisted on
 *    Campaign so solo PCs, duos, or full parties can solve chases, rituals, storms, or trials.
 *
 * Pure module: no MCP or transport imports.
 */

import { uniformPick, type Rng } from "./dice.js"
import { partyTierForLevel, resolveTierFormulas, type PartyTier } from "./locationStocking.js"
import { getToolboxList } from "./toolboxStore.js"

export const CHALLENGE_ENVIRONMENTS = ["any", "dungeon", "wilderness", "urban"] as const
export type ChallengeEnvironment = (typeof CHALLENGE_ENVIRONMENTS)[number]

export interface VignetteChallengeSpec {
  title: string
  environment: ChallengeEnvironment
  situation: string
  checks: { skill: string; baseDc: number; scalesWithTier?: boolean }[]
  onSuccess: string
  onFailure: string
  rewardTag?: string
}

export interface RolledSkillChallenge {
  title: string
  environment: ChallengeEnvironment
  tier: PartyTier
  situation: string
  checks: { skill: string; dc: number }[]
  onSuccess: string
  onFailure: string
  rewardTag?: string
  summaryLine: string
}

export interface SkillChallengeAttempt {
  character: string
  skill: string
  total: number
  dc: number
  success: boolean
  note?: string
}

export interface SkillChallengeState {
  name: string
  stakes: string
  baseDc: number
  targetSuccesses: number
  maxFailures: number
  successes: number
  failures: number
  allowedSkills?: string[]
  attempts: SkillChallengeAttempt[]
  status: "active" | "succeeded" | "failed"
  startedAt: string
}

const VALID_ENVIRONMENTS = new Set<string>(CHALLENGE_ENVIRONMENTS)

function isVignetteSpec(item: unknown): item is VignetteChallengeSpec {
  if (!item || typeof item !== "object") return false
  const e = item as Record<string, unknown>
  if (
    typeof e.title !== "string" ||
    !e.title.trim() ||
    typeof e.environment !== "string" ||
    !VALID_ENVIRONMENTS.has(e.environment) ||
    typeof e.situation !== "string" ||
    !e.situation.trim() ||
    !Array.isArray(e.checks) ||
    e.checks.length === 0 ||
    typeof e.onSuccess !== "string" ||
    !e.onSuccess.trim() ||
    typeof e.onFailure !== "string" ||
    !e.onFailure.trim()
  ) {
    return false
  }
  return e.checks.every(c => {
    if (!c || typeof c !== "object") return false
    const chk = c as Record<string, unknown>
    return (
      typeof chk.skill === "string" &&
      chk.skill.trim().length > 0 &&
      typeof chk.baseDc === "number" &&
      Number.isFinite(chk.baseDc) &&
      (chk.scalesWithTier === undefined || typeof chk.scalesWithTier === "boolean")
    )
  })
}

/** Rolls a tier-scaled non-combat skill challenge vignette matching the requested environment. */
export function rollSkillChallenge(
  options: { environment?: ChallengeEnvironment; partyLevel?: number; dataRoot?: string } = {},
  rng: Rng = Math.random,
): RolledSkillChallenge {
  const tier = partyTierForLevel(options.partyLevel ?? 1)
  const env = options.environment ?? "any"
  const pool = getToolboxList<VignetteChallengeSpec>("skillChallenges", "skill-challenges.json", {
    root: options.dataRoot,
    validate: isVignetteSpec,
  })
  const matching = env === "any" ? pool : pool.filter(c => c.environment === env || c.environment === "any")
  const chosen = uniformPick(matching.length ? matching : pool, rng)
  const checks = chosen.checks.map(c => ({
    skill: c.skill,
    dc: c.scalesWithTier === false ? c.baseDc : c.baseDc + tier,
  }))
  const checkSummary = checks.map(c => `${c.skill} DC ${c.dc}`).join(" or ")
  return {
    title: chosen.title,
    environment: chosen.environment,
    tier,
    situation: resolveTierFormulas(chosen.situation, tier),
    checks,
    onSuccess: resolveTierFormulas(chosen.onSuccess, tier),
    onFailure: resolveTierFormulas(chosen.onFailure, tier),
    ...(chosen.rewardTag ? { rewardTag: chosen.rewardTag } : {}),
    summaryLine: `Skill Challenge (${chosen.title}, Tier ${tier}): ${checkSummary}`,
  }
}

/** Creates a new persisted Extended Skill Challenge (X successes before Y failures). */
export function startExtendedSkillChallenge(input: {
  name: string
  stakes: string
  baseDc: number
  targetSuccesses?: number
  maxFailures?: number
  allowedSkills?: string[]
}): SkillChallengeState {
  const name = input.name.trim()
  if (!name) throw new Error("Skill challenge name can't be empty.")
  const stakes = input.stakes.trim()
  if (!stakes) throw new Error("Skill challenge stakes can't be empty.")
  if (!Number.isFinite(input.baseDc)) throw new Error(`Skill challenge baseDc must be a finite number, got ${input.baseDc}.`)
  if (input.targetSuccesses !== undefined && !Number.isFinite(input.targetSuccesses)) {
    throw new Error(`Skill challenge targetSuccesses must be a finite number, got ${input.targetSuccesses}.`)
  }
  if (input.maxFailures !== undefined && !Number.isFinite(input.maxFailures)) {
    throw new Error(`Skill challenge maxFailures must be a finite number, got ${input.maxFailures}.`)
  }
  const baseDc = Math.max(5, Math.min(35, Math.round(input.baseDc)))
  const targetSuccesses = Math.max(2, Math.min(12, Math.round(input.targetSuccesses ?? 3)))
  const maxFailures = Math.max(1, Math.min(6, Math.round(input.maxFailures ?? 3)))
  const allowedSkills = input.allowedSkills?.map(s => s.trim()).filter(Boolean)
  return {
    name,
    stakes,
    baseDc,
    targetSuccesses,
    maxFailures,
    successes: 0,
    failures: 0,
    ...(allowedSkills?.length ? { allowedSkills } : {}),
    attempts: [],
    status: "active",
    startedAt: new Date().toISOString(),
  }
}

/** Records one check result against an active Extended Skill Challenge and updates win/loss state. */
export function recordSkillChallengeCheck(
  state: SkillChallengeState,
  input: { character: string; skill: string; total: number; dc?: number; note?: string },
): {
  state: SkillChallengeState
  attempt: SkillChallengeAttempt
  repeatedSkillWarning?: string
  unlistedSkillWarning?: string
  suggestedXpDifficulty?: "easy" | "medium" | "hard"
  summaryLine: string
} {
  if (state.status !== "active") {
    throw new Error(`Skill challenge "${state.name}" has already ${state.status}.`)
  }
  const character = input.character.trim()
  const skill = input.skill.trim()
  if (!character) throw new Error("Skill challenge check requires a non-empty `character`.")
  if (!skill) throw new Error("Skill challenge check requires a non-empty `skill`.")
  if (!Number.isFinite(input.total)) throw new Error(`Skill challenge check total must be a finite number, got ${input.total}.`)
  if (input.dc !== undefined && !Number.isFinite(input.dc)) {
    throw new Error(`Skill challenge check dc must be a finite number, got ${input.dc}.`)
  }
  const dc = input.dc !== undefined ? Math.max(5, Math.min(35, Math.round(input.dc))) : state.baseDc
  const success = input.total >= dc
  const repeated = state.attempts.some(
    a => a.character.toLowerCase() === character.toLowerCase() && a.skill.toLowerCase() === skill.toLowerCase(),
  )
  const unlistedSkillWarning =
    state.allowedSkills?.length && !state.allowedSkills.some(s => s.trim().toLowerCase() === skill.toLowerCase())
      ? `${skill} is outside the suggested skills (${state.allowedSkills.join(", ")}); keep it if the narrative justifies a creative approach, or raise DC by +2.`
      : undefined
  const attempt: SkillChallengeAttempt = {
    character,
    skill,
    total: input.total,
    dc,
    success,
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
  }
  const successes = state.successes + (success ? 1 : 0)
  const failures = state.failures + (success ? 0 : 1)
  const status: SkillChallengeState["status"] =
    successes >= state.targetSuccesses ? "succeeded" : failures >= state.maxFailures ? "failed" : "active"

  const next: SkillChallengeState = {
    ...state,
    successes,
    failures,
    attempts: [...state.attempts, attempt],
    status,
  }

  const suggestedXpDifficulty =
    status === "succeeded"
      ? (next.targetSuccesses >= 6 ? "hard" : next.targetSuccesses >= 4 ? "medium" : "easy")
      : undefined

  const repeatedSkillWarning = repeated
    ? `${attempt.character} already used ${attempt.skill} in this challenge; consider raising DC by +2 or calling for a different approach next round.`
    : undefined

  const outcomeTag =
    status === "succeeded"
      ? ` -> CHALLENGE SUCCEEDED (${successes}/${next.targetSuccesses})`
      : status === "failed"
        ? ` -> CHALLENGE FAILED (${failures}/${next.maxFailures} failures)`
        : ` (${successes}/${next.targetSuccesses} successes, ${failures}/${next.maxFailures} failures)`

  return {
    state: next,
    attempt,
    ...(repeatedSkillWarning ? { repeatedSkillWarning } : {}),
    ...(unlistedSkillWarning ? { unlistedSkillWarning } : {}),
    ...(suggestedXpDifficulty ? { suggestedXpDifficulty } : {}),
    summaryLine: `Skill Challenge "${next.name}" · ${attempt.character} ${attempt.skill} ${attempt.total} vs DC ${dc} -> ${success ? "success" : "failure"}${outcomeTag}`,
  }
}

/** Cleans a saved SkillChallengeState on campaign load; returns undefined if invalid. */
export function normalizeSkillChallenge(raw: SkillChallengeState | undefined): SkillChallengeState | undefined {
  if (!raw || typeof raw !== "object" || typeof raw.name !== "string" || !raw.name.trim()) return undefined
  const status = raw.status === "succeeded" || raw.status === "failed" ? raw.status : "active"
  const allowedSkills = Array.isArray(raw.allowedSkills)
    ? raw.allowedSkills.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map(s => s.trim())
    : []
  const attempts: SkillChallengeAttempt[] = Array.isArray(raw.attempts)
    ? raw.attempts
        .filter((a): a is SkillChallengeAttempt => {
          if (!a || typeof a !== "object") return false
          const e = a as unknown as Record<string, unknown>
          return (
            typeof e.character === "string" &&
            e.character.trim().length > 0 &&
            typeof e.skill === "string" &&
            e.skill.trim().length > 0 &&
            typeof e.total === "number" &&
            Number.isFinite(e.total) &&
            typeof e.dc === "number" &&
            Number.isFinite(e.dc) &&
            typeof e.success === "boolean"
          )
        })
        .map(a => ({
          character: a.character.trim(),
          skill: a.skill.trim(),
          total: a.total,
          dc: a.dc,
          success: a.success,
          ...(typeof a.note === "string" && a.note.trim() ? { note: a.note.trim() } : {}),
        }))
    : []
  return {
    name: raw.name.trim(),
    stakes: typeof raw.stakes === "string" ? raw.stakes : "",
    baseDc: typeof raw.baseDc === "number" && Number.isFinite(raw.baseDc) ? Math.max(5, Math.min(35, Math.round(raw.baseDc))) : 13,
    targetSuccesses: typeof raw.targetSuccesses === "number" && Number.isFinite(raw.targetSuccesses) && raw.targetSuccesses >= 1 ? Math.round(raw.targetSuccesses) : 3,
    maxFailures: typeof raw.maxFailures === "number" && Number.isFinite(raw.maxFailures) && raw.maxFailures >= 1 ? Math.round(raw.maxFailures) : 3,
    successes: typeof raw.successes === "number" && Number.isFinite(raw.successes) && raw.successes >= 0 ? Math.round(raw.successes) : 0,
    failures: typeof raw.failures === "number" && Number.isFinite(raw.failures) && raw.failures >= 0 ? Math.round(raw.failures) : 0,
    ...(allowedSkills.length ? { allowedSkills } : {}),
    attempts,
    status,
    startedAt: typeof raw.startedAt === "string" && raw.startedAt.trim() ? raw.startedAt.trim() : new Date().toISOString(),
  }
}
