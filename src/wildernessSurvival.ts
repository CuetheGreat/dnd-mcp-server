/**
 * Seasonal Weather, Wilderness Camping, Foraging & Rest Disturbance Procedures.
 *
 * Ties directly into the Forgotten Realms Calendar of Harptos seasons (calendar.ts):
 * - Rolls season + climate weather with mechanical visibility, camp, and travel notes
 *   so weather keeps its own schedule rather than mirroring scene mood.
 * - Resolves campsite Survival quality -> disturbance risk modifier -> watch-based
 *   rest disturbance roll (drawing from toolboxStore so optional personal packs enrich it).
 *
 * Pure module: no MCP or transport imports.
 */

import type { HarptosSeason } from "./calendar.js"
import { rollDie, uniformPick, type Rng } from "./dice.js"
import { getToolboxList, type CampDisturbanceEntry } from "./toolboxStore.js"

export const CLIMATES = ["temperate", "arid", "arctic", "mountain", "coastal", "fen", "underdark"] as const
export type Climate = (typeof CLIMATES)[number]

export const CAMP_TERRAINS = [
  "inn",
  "town",
  "road",
  "plains",
  "forest",
  "hills",
  "swamp",
  "desert",
  "mountains",
  "arctic",
  "underdark",
  "dungeon",
] as const
export type CampTerrain = (typeof CAMP_TERRAINS)[number]

export const SHELTERS = ["inn", "building", "tent", "bivouac", "none"] as const
export type ShelterKind = (typeof SHELTERS)[number]

export const POPULATION_DENSITIES = ["uninhabited", "sparse", "settled", "dense"] as const
export type PopulationDensity = (typeof POPULATION_DENSITIES)[number]

export interface WeatherRollResult {
  roll: number
  climateMod: number
  total: number
  season: HarptosSeason
  climate: Climate
  label: string
  severity: "mild" | "inclement" | "severe"
  visibility: "clear" | "lightly_obscured" | "heavily_obscured"
  campSurvivalMod: number
  travelNote: string
  battleMapHint?: string
}

const CLIMATE_MOD: Record<Climate, number> = {
  temperate: 0,
  arid: 5,
  arctic: -5,
  mountain: -4,
  coastal: -1,
  fen: -1,
  underdark: 0,
}

interface WeatherBand {
  max: number
  label: string
  severity: WeatherRollResult["severity"]
  visibility: WeatherRollResult["visibility"]
  campSurvivalMod: number
  travelNote: string
  battleMapHint?: string
}

const SEASONAL_BANDS: Record<HarptosSeason, WeatherBand[]> = {
  Winter: [
    { max: 2, label: "Blizzard and driving gale", severity: "severe", visibility: "heavily_obscured", campSurvivalMod: -4, travelNote: "Half travel pace; DC 12 CON save per hour without cold-weather gear or gain Exhaustion.", battleMapHint: "fogEnabled: true (15-20 ft vision)" },
    { max: 5, label: "Heavy snowfall and biting wind", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -3, travelNote: "Tracks bury within an hour; fires require extra kindling." },
    { max: 9, label: "Freezing sleet and grey overcast", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -2, travelNote: "Slick roads and chilled fingers; disadvantage on distant sight checks." },
    { max: 14, label: "Crisp frost under pale winter sky", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Hard frozen ground makes good walking; breath steams visibly." },
    { max: 18, label: "Bright cold sun and light breeze", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Clear sightlines; snow glare on open flats." },
    { max: 99, label: "Unseasonably mild thaw and drifting mist", severity: "mild", visibility: "lightly_obscured", campSurvivalMod: -1, travelNote: "Slushy trails and dripping eaves; tracks show clearly in soft mud." },
  ],
  Spring: [
    { max: 2, label: "Violent squall with thunder and hail", severity: "severe", visibility: "heavily_obscured", campSurvivalMod: -4, travelNote: "Flash runoff swells streams; disadvantage on ranged attacks beyond 30 ft.", battleMapHint: "fogEnabled: true (20-30 ft vision)" },
    { max: 6, label: "Steady cold rain and mud", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -2, travelNote: "Low trails turn boggy; open flames struggle to stay lit." },
    { max: 10, label: "Low mist and intermittent drizzle", severity: "mild", visibility: "lightly_obscured", campSurvivalMod: -1, travelNote: "Damp air carries voices far; damp bowstrings and packs." },
    { max: 15, label: "Brisk clouds and cool sunshine", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Good travel weather; clear visibility across open terrain." },
    { max: 18, label: "Warm breeze under high clouds", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Comfortable march; foraging is plentiful." },
    { max: 99, label: "Bright, dry early-summer warmth", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Dry footing and sharp horizons." },
  ],
  Summer: [
    { max: 2, label: "Sudden tempest with lightning and wind", severity: "severe", visibility: "heavily_obscured", campSurvivalMod: -4, travelNote: "Seek shelter from open ridges and tall trees; heavy rain drowns sound.", battleMapHint: "fogEnabled: true (20-30 ft vision)" },
    { max: 5, label: "Warm downpour and humid haze", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -2, travelNote: "Slick turf and steamy air; insects swarm once rain pauses." },
    { max: 9, label: "Muggy overcast with distant thunderheads", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Heavy air; armor feels twice as warm by afternoon." },
    { max: 14, label: "Clear warm day with gentle wind", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Ideal travel conditions and long sightlines." },
    { max: 18, label: "Dry sun and high bright skies", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Dust kicks up on roads; double water intake during forced marches." },
    { max: 99, label: "Blistering heat wave under cloudless sky", severity: "severe", visibility: "clear", campSurvivalMod: -2, travelNote: "Extreme heat: require double water or DC 10 CON save per travel watch to avoid Exhaustion." },
  ],
  Autumn: [
    { max: 2, label: "Howling autumn gale and driving rain", severity: "severe", visibility: "heavily_obscured", campSurvivalMod: -4, travelNote: "Falling branches in woods; extinguished torches; halved ranged visibility.", battleMapHint: "fogEnabled: true (20 ft vision)" },
    { max: 6, label: "Chill rain and thick clinging fog", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -2, travelNote: "Visibility drops past 60 ft; damp chills through cloaks quickly." },
    { max: 10, label: "Raw wind and scudding grey clouds", severity: "mild", visibility: "clear", campSurvivalMod: -1, travelNote: "Leaves swirl across paths; wind masks quiet footsteps." },
    { max: 15, label: "Cool crisp air and pale amber sun", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Brisk, comfortable walking weather." },
    { max: 18, label: "Still morning mist clearing to bright afternoon", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Clear trails; early twilight arrives swiftly." },
    { max: 99, label: "Unusually dry, warm Indian-summer breeze", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Dry tinder everywhere; camp smoke rises high and visible." },
  ],
}

const UNDERDARK_BANDS: WeatherBand[] = [
  { max: 3, label: "Choking mineral draft and falling dust", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -2, travelNote: "Drafts snuff open candles and carry echoes from distant tunnels." },
  { max: 8, label: "Cold condensation dripping down stone", severity: "mild", visibility: "clear", campSurvivalMod: -1, travelNote: "Slick rock ledges; steady dripping masks soft movement." },
  { max: 15, label: "Dead subterranean stillness", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Sounds carry sharply along corridors; air tastes of wet stone." },
  { max: 18, label: "Warm geothermal updraft and drifting spores", severity: "mild", visibility: "lightly_obscured", campSurvivalMod: -1, travelNote: "Faint phosphorescence clings to damp walls." },
  { max: 99, label: "Subterranean tremor and rolling rubble", severity: "severe", visibility: "lightly_obscured", campSurvivalMod: -3, travelNote: "Unstable ceilings; watch for shifted passages and loose shale." },
]

const ARCTIC_BANDS: Record<HarptosSeason, WeatherBand[]> = {
  Winter: SEASONAL_BANDS.Winter,
  Spring: [
    { max: 2, label: "Howling polar gale and whiteout drift", severity: "severe", visibility: "heavily_obscured", campSurvivalMod: -4, travelNote: "Half travel pace; DC 12 CON save per hour without cold-weather gear or gain Exhaustion.", battleMapHint: "fogEnabled: true (15-20 ft vision)" },
    { max: 6, label: "Driving sleet and biting tundra wind", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -3, travelNote: "Crusty snowpack and wet chill; open flames struggle to stay lit." },
    { max: 10, label: "Low freezing mist and grey ice-clouds", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -2, travelNote: "Slick ice patches along trails; muffled distant sounds." },
    { max: 15, label: "Crisp sub-zero sun under pale blue sky", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Firm frozen footing; bright snow glare across open flats." },
    { max: 99, label: "Brief arctic thaw with icy meltwater gusts", severity: "mild", visibility: "clear", campSurvivalMod: -1, travelNote: "Slushy low ground and cold dripping overhangs." },
  ],
  Summer: [
    { max: 2, label: "Sudden polar squall with sleet and razor wind", severity: "severe", visibility: "heavily_obscured", campSurvivalMod: -4, travelNote: "Seek shelter from open ridges; chilling spray imposes DC 11 CON save if soaked.", battleMapHint: "fogEnabled: true (20 ft vision)" },
    { max: 6, label: "Cold coastal sleet and low glacial fog", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -2, travelNote: "Damp cold cuts through cloaks quickly; limited sightlines." },
    { max: 10, label: "Chilly overcast with biting northern breeze", severity: "mild", visibility: "clear", campSurvivalMod: -1, travelNote: "Cool marching weather; permafrost softens into boggy turf." },
    { max: 15, label: "Bright cool tundra sun and crisp air", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Clear long sightlines and long daylight hours." },
    { max: 99, label: "Still pale sun and swarming tundra midges", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Surprisingly mild day over thawed moss; insects cluster near water." },
  ],
  Autumn: [
    { max: 2, label: "Early blizzard and freezing gale", severity: "severe", visibility: "heavily_obscured", campSurvivalMod: -4, travelNote: "Half travel pace; DC 12 CON save per hour without cold-weather gear or gain Exhaustion.", battleMapHint: "fogEnabled: true (15-20 ft vision)" },
    { max: 6, label: "Heavy early snowfall and bitter wind", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -3, travelNote: "Tracks fill quickly; campfires require sheltered windbreaks." },
    { max: 10, label: "Iron-grey sky with sharp frost squalls", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -2, travelNote: "Streams skim with ice; fingers numb quickly without gloves." },
    { max: 15, label: "Hard dry frost and low amber horizon", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Crisp frozen ground; twilight arrives swiftly." },
    { max: 99, label: "Calm cold twilight under shimmering northern sky", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Clear visibility and quiet air; deep chill after dusk." },
  ],
}

const ARID_BANDS: Record<HarptosSeason, WeatherBand[]> = {
  Winter: [
    { max: 4, label: "Freezing desert windstorm and stinging grit", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -3, travelNote: "Cold sand blasts exposed skin; shelter behind dunes or rock faces." },
    { max: 9, label: "Sharp dry chill under pale winter sky", severity: "mild", visibility: "clear", campSurvivalMod: -1, travelNote: "Crisp marching by day, near-freezing cold once the sun drops." },
    { max: 15, label: "Cool bright sun and dry breeze", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Ideal desert travel weather with clear long sightlines." },
    { max: 20, label: "Warm dry afternoon with distant dust haze", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Comfortable pace; keep waterskins topped off." },
    { max: 99, label: "Unseasonably hot dry sirocco wind", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -2, travelNote: "Parched wind dries throats quickly; increase water consumption." },
  ],
  Spring: [
    { max: 5, label: "Brief violent flash-squall and churning sand", severity: "severe", visibility: "heavily_obscured", campSurvivalMod: -4, travelNote: "Dry wadis can flood without warning; blowing grit cuts visibility.", battleMapHint: "fogEnabled: true (20 ft vision)" },
    { max: 9, label: "Gusty dry wind kicking up alkali dust", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -2, travelNote: "Fine dust clogs gear and obscures distant tracks." },
    { max: 15, label: "Clear warm sun and light desert breeze", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Good dry footing and clear horizons." },
    { max: 20, label: "Hot cloudless sky and shimmering flats", severity: "mild", visibility: "clear", campSurvivalMod: -1, travelNote: "Heat rises fast past midday; shade is scarce." },
    { max: 99, label: "Scorching dry gale under brass-bright sky", severity: "severe", visibility: "clear", campSurvivalMod: -2, travelNote: "Extreme heat: double water intake or DC 10 CON save per watch to avoid Exhaustion." },
  ],
  Summer: [
    { max: 6, label: "Rolling haboob sandstorm and choking dust", severity: "severe", visibility: "heavily_obscured", campSurvivalMod: -4, travelNote: "Half travel pace; unprotected eyes/lungs risk Exhaustion without shelter.", battleMapHint: "fogEnabled: true (15-20 ft vision)" },
    { max: 10, label: "Dry scorching wind and hazy copper sky", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -2, travelNote: "Heat haze blurs distant figures past 100 ft." },
    { max: 16, label: "Relentless desert sun and parched stillness", severity: "mild", visibility: "clear", campSurvivalMod: -1, travelNote: "Double water intake during daylight travel; travel at dawn or dusk if possible." },
    { max: 18, label: "Dry sun and high bright skies", severity: "mild", visibility: "clear", campSurvivalMod: -1, travelNote: "Dust kicks up on roads; double water intake during forced marches." },
    { max: 99, label: "Blistering heat wave under cloudless sky", severity: "severe", visibility: "clear", campSurvivalMod: -2, travelNote: "Extreme heat: require double water or DC 10 CON save per travel watch to avoid Exhaustion." },
  ],
  Autumn: [
    { max: 5, label: "Howling sandstorm and lashing dry gusts", severity: "severe", visibility: "heavily_obscured", campSurvivalMod: -4, travelNote: "Tracks erase in minutes; seek leeward rock shelter.", battleMapHint: "fogEnabled: true (15-20 ft vision)" },
    { max: 10, label: "Dusty wind and low ochre haze", severity: "inclement", visibility: "lightly_obscured", campSurvivalMod: -2, travelNote: "Stinging grit and cool gusts after sundown." },
    { max: 16, label: "Warm dry sun and crisp desert evening", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Prime caravan weather; sharp horizons." },
    { max: 20, label: "Hot dry afternoon with clear starry night", severity: "mild", visibility: "clear", campSurvivalMod: 0, travelNote: "Steady water needs; cool relief once night falls." },
    { max: 99, label: "Late-season heat wave and parching glare", severity: "severe", visibility: "clear", campSurvivalMod: -2, travelNote: "Extreme heat: require double water or DC 10 CON save per watch." },
  ],
}

/** Rolls Harptos seasonal weather adjusted by local climate. */
export function rollSeasonalWeather(
  season: HarptosSeason,
  climate: Climate = "temperate",
  rng: Rng = Math.random,
): WeatherRollResult {
  const roll = rollDie(20, rng)
  const climateMod = CLIMATE_MOD[climate]
  const total = roll + climateMod
  const table =
    climate === "underdark"
      ? UNDERDARK_BANDS
      : climate === "arctic"
        ? ARCTIC_BANDS[season]
        : climate === "arid"
          ? ARID_BANDS[season]
          : SEASONAL_BANDS[season]
  const band = table.find(b => total <= b.max) ?? table[table.length - 1]
  return {
    roll,
    climateMod,
    total,
    season,
    climate,
    label: band.label,
    severity: band.severity,
    visibility: band.visibility,
    campSurvivalMod: band.campSurvivalMod,
    travelNote: band.travelNote,
    ...(band.battleMapHint ? { battleMapHint: band.battleMapHint } : {}),
  }
}

const TERRAIN_CAMP_DC: Record<CampTerrain, number> = {
  inn: 0,
  town: 8,
  road: 10,
  plains: 10,
  forest: 12,
  hills: 12,
  swamp: 15,
  desert: 15,
  mountains: 15,
  arctic: 17,
  underdark: 17,
  dungeon: 17,
}

const SHELTER_DC_MOD: Record<ShelterKind, number> = {
  inn: -8,
  building: -2,
  tent: 0,
  bivouac: 2,
  none: 4,
}

const TERRAIN_BASE_DISTURBANCE: Record<CampTerrain, number> = {
  inn: 1,
  town: 3,
  road: 5,
  plains: 5,
  forest: 6,
  hills: 6,
  swamp: 8,
  desert: 6,
  mountains: 7,
  arctic: 7,
  underdark: 9,
  dungeon: 10,
}

const DENSITY_DISTURBANCE_MOD: Record<PopulationDensity, number> = {
  uninhabited: -1,
  sparse: 0,
  settled: 1,
  dense: 2,
}

const FORAGE_DC: Record<CampTerrain, number> = {
  inn: 0,
  town: 0,
  road: 12,
  plains: 12,
  forest: 10,
  hills: 12,
  swamp: 14,
  desert: 20,
  mountains: 16,
  arctic: 20,
  underdark: 18,
  dungeon: 20,
}

export interface CampProcedureInput {
  terrain: CampTerrain
  shelter?: ShelterKind
  survivalTotal?: number
  populationDensity?: PopulationDensity
  weatherSurvivalMod?: number
  questPull?: number
  foragingTotal?: number
  foragerWisMod?: number
  dataRoot?: string
}

export interface CampProcedureResult {
  terrain: CampTerrain
  shelter: ShelterKind
  campDc: number
  survivalTotal?: number
  survivalMargin?: number
  campQuality: "secure_shelter" | "well_hidden" | "adequate" | "exposed" | "compromised"
  disturbanceChanceOutOf20: number
  disturbanceRoll: number
  disturbed: boolean
  watch?: "1st watch (early night)" | "2nd watch (deep night)" | "3rd watch (pre-dawn)"
  disturbance?: CampDisturbanceEntry
  foraging?: { dc: number; total: number; success: boolean; poundsFood: number; gallonsWater: number }
  restWarning?: string
  summaryLine: string
}

function isCampDisturbanceEntry(item: unknown): item is CampDisturbanceEntry {
  if (!item || typeof item !== "object") return false
  const e = item as Record<string, unknown>
  return typeof e.text === "string" && e.text.trim().length > 0 && typeof e.category === "string"
}

/**
 * Resolves a wilderness, road, dungeon, or town camp setup:
 * 1) Evaluates camp Survival DC (terrain + shelter + weather penalty) -> concealment tier & disturbance shift.
 * 2) Rolls watch disturbance (out of 20) factoring terrain danger, population density, and quest pull.
 * 3) Optionally resolves foraging for food and water.
 */
export function resolveCampProcedure(input: CampProcedureInput, rng: Rng = Math.random): CampProcedureResult {
  const shelter: ShelterKind = input.shelter ?? (input.terrain === "inn" ? "inn" : "tent")
  const density: PopulationDensity = input.populationDensity ?? "sparse"
  const weatherPenalty = Math.max(0, -(input.weatherSurvivalMod ?? 0))
  const campDc = input.terrain === "inn" || shelter === "inn" ? 0 : Math.max(5, TERRAIN_CAMP_DC[input.terrain] + SHELTER_DC_MOD[shelter] + weatherPenalty)

  let campQuality: CampProcedureResult["campQuality"]
  let qualityDisturbanceMod = 0
  let survivalMargin: number | undefined
  let restWarning: string | undefined

  if (input.terrain === "inn" || shelter === "inn") {
    campQuality = "secure_shelter"
    qualityDisturbanceMod = -3
  } else if (input.survivalTotal === undefined) {
    campQuality = "adequate"
    qualityDisturbanceMod = 0
  } else {
    survivalMargin = input.survivalTotal - campDc
    if (survivalMargin >= 5) {
      campQuality = "well_hidden"
      qualityDisturbanceMod = -4
    } else if (survivalMargin >= 0) {
      campQuality = "adequate"
      qualityDisturbanceMod = -1
    } else if (survivalMargin >= -4) {
      campQuality = "exposed"
      qualityDisturbanceMod = 2
    } else {
      campQuality = "compromised"
      qualityDisturbanceMod = 4
      restWarning = "Poorly sited camp (margin -5 or worse): sleepers face damp, chill, or poor cover; consider a CON save if weather is inclement."
    }
  }

  const rawChance =
    TERRAIN_BASE_DISTURBANCE[input.terrain] +
    DENSITY_DISTURBANCE_MOD[density] +
    qualityDisturbanceMod +
    (input.questPull ?? 0)
  const disturbanceChanceOutOf20 = Math.max(1, Math.min(18, rawChance))
  const disturbanceRoll = rollDie(20, rng)
  const disturbed = disturbanceRoll <= disturbanceChanceOutOf20

  const watches: NonNullable<CampProcedureResult["watch"]>[] = [
    "1st watch (early night)",
    "2nd watch (deep night)",
    "3rd watch (pre-dawn)",
  ]
  const watch = disturbed ? watches[rollDie(3, rng) - 1] : undefined
  let disturbance: CampDisturbanceEntry | undefined
  if (disturbed) {
    const pool = getToolboxList<CampDisturbanceEntry>("campDisturbances", "camp-disturbances.json", {
      root: input.dataRoot,
      validate: isCampDisturbanceEntry,
    })
    disturbance = uniformPick(pool, rng)
  }

  let foraging: CampProcedureResult["foraging"]
  if (input.foragingTotal !== undefined && FORAGE_DC[input.terrain] > 0) {
    const dc = FORAGE_DC[input.terrain]
    const success = input.foragingTotal >= dc
    const wisBonus = Math.max(0, input.foragerWisMod ?? 0)
    const poundsFood = success ? rollDie(6, rng) + wisBonus : 0
    const gallonsWater = success ? Math.max(1, Math.floor((rollDie(6, rng) + wisBonus) / 2)) : 0
    foraging = { dc, total: input.foragingTotal, success, poundsFood, gallonsWater }
  }

  const campPart = campDc > 0 && input.survivalTotal !== undefined
    ? `Camp (${input.terrain}, ${shelter}): Survival ${input.survivalTotal} vs DC ${campDc} -> ${campQuality.replace("_", " ")}`
    : `Camp (${input.terrain}, ${shelter}): ${campQuality.replace("_", " ")}`
  const watchPart = disturbed
    ? `Disturbance d20 ${disturbanceRoll} <= ${disturbanceChanceOutOf20}/20 (${watch})`
    : `Quiet night (d20 ${disturbanceRoll} > ${disturbanceChanceOutOf20}/20)`
  const foragePart = foraging
    ? `; Forage ${foraging.total} vs DC ${foraging.dc} -> ${foraging.success ? `${foraging.poundsFood} lb food, ${foraging.gallonsWater} gal water` : "nothing found"}`
    : ""

  return {
    terrain: input.terrain,
    shelter,
    campDc,
    ...(input.survivalTotal !== undefined ? { survivalTotal: input.survivalTotal } : {}),
    ...(survivalMargin !== undefined ? { survivalMargin } : {}),
    campQuality,
    disturbanceChanceOutOf20,
    disturbanceRoll,
    disturbed,
    ...(watch ? { watch } : {}),
    ...(disturbance ? { disturbance } : {}),
    ...(foraging ? { foraging } : {}),
    ...(restWarning ? { restWarning } : {}),
    summaryLine: `${campPart}; ${watchPart}${foragePart}`,
  }
}
