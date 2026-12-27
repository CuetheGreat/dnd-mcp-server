import { describe, test } from "node:test"
import assert from "node:assert/strict"
import fs from "fs"
import os from "os"
import path from "path"
import { getToolboxList, listInstalledToolboxPacks, loadToolboxDefaults, readLocalToolboxFile, toolboxDir } from "./toolboxStore.js"

describe("toolboxStore", () => {
  test("loads clean built-in defaults without requiring any local toolbox directory", () => {
    const defaults = loadToolboxDefaults()
    assert.ok(defaults.verbs.length >= 100)
    assert.ok(defaults.keywords.length >= 100)
    assert.ok(defaults.whatNoticed.length >= 15)
    assert.ok(defaults.campDisturbances.length >= 15)
    assert.ok(defaults.terrainFeatures.stone.length >= 5)
    assert.ok(defaults.terrainFeatures.forest.length >= 5)
  })

  test("falls back to defaults when local dir is missing or JSON is malformed", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dnd-tb-"))
    try {
      const defaults = getToolboxList<string>("verbs", "verbs.json", { root: tmp })
      assert.ok(defaults.length >= 100)
      assert.deepEqual(listInstalledToolboxPacks(tmp), [])

      fs.mkdirSync(toolboxDir(tmp), { recursive: true })
      fs.writeFileSync(path.join(toolboxDir(tmp), "verbs.json"), "{ not valid json")
      assert.equal(readLocalToolboxFile("verbs.json", tmp), undefined)
      const fallback = getToolboxList<string>("verbs", "verbs.json", { root: tmp })
      assert.equal(fallback.length, defaults.length)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("supports replace and merge modes when a local pack exists", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dnd-tb-"))
    try {
      fs.mkdirSync(toolboxDir(tmp), { recursive: true })
      fs.writeFileSync(path.join(toolboxDir(tmp), "verbs.json"), JSON.stringify(["CustomVerbOne", "CustomVerbTwo"]))
      assert.deepEqual(listInstalledToolboxPacks(tmp), ["verbs.json"])

      const replaced = getToolboxList<string>("verbs", "verbs.json", { mode: "replace", root: tmp })
      assert.deepEqual(replaced, ["CustomVerbOne", "CustomVerbTwo"])

      const merged = getToolboxList<string>("verbs", "verbs.json", { mode: "merge", root: tmp })
      assert.ok(merged.includes("CustomVerbOne"))
      assert.ok(merged.length > 100)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("returns defensive copies so mutating a list never corrupts cached defaults, and ignores blank/directory filenames", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dnd-tb-safe-"))
    try {
      const listA = getToolboxList<string>("verbs", "verbs.json", { root: tmp })
      const originalLen = listA.length
      listA.push("MutatedEntry")
      const listB = getToolboxList<string>("verbs", "verbs.json", { root: tmp })
      assert.equal(listB.length, originalLen)

      assert.equal(readLocalToolboxFile("", tmp), undefined)
      assert.equal(readLocalToolboxFile(".", tmp), undefined)
      fs.mkdirSync(path.join(toolboxDir(tmp), "verbs.json"), { recursive: true })
      assert.equal(readLocalToolboxFile("verbs.json", tmp), undefined)
      assert.deepEqual(listInstalledToolboxPacks(tmp), [])
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
