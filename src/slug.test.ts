import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { slugifyName } from "./slug.js";

describe("slugifyName", () => {
  test("strips accents to their base letter instead of dropping them", () => {
    assert.equal(slugifyName("Zoë", "Character"), "zoe");
    assert.equal(slugifyName("Éowyn the Bold", "Character"), "eowyn_the_bold");
  });

  test("throws when nothing usable is left", () => {
    assert.throws(() => slugifyName("!?", "Campaign"), /Campaign name "!\?" doesn't produce a usable slug/);
  });

  test("keeps letters that have no ASCII base instead of dropping them", () => {
    assert.equal(slugifyName("Ægir", "Character"), "ægir");
    assert.equal(slugifyName("山田", "Character"), "山田");
    assert.notEqual(slugifyName("Ægir", "Character"), slugifyName("Gir", "Character"));
  });

  test("trims surrounding whitespace and rejects whitespace-only or symbol-only names", () => {
    assert.equal(slugifyName("  Mira  ", "Character"), "mira");
    assert.throws(() => slugifyName("   ", "Character"), /doesn't produce a usable slug/);
    assert.throws(() => slugifyName("___", "Character"), /doesn't produce a usable slug/);
    assert.throws(() => slugifyName("---", "Campaign"), /doesn't produce a usable slug/);
  });
});
