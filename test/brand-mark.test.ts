import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { icons } from "../src/dashboard/console/icons.js";
import { MARK_PATH, MARK_RED } from "../src/dashboard/console/mark.js";
import { flatten } from "./dashboard-helpers.js";

// The console shows one mark in two places, the browser tab and the brand
// block at the top of the menu (#79): the Mental Roger, in its own red.

const ROOT = join(import.meta.dirname, "..");
const ARTWORK_SIDE = 793.7;

test("the brand block draws the Mental Roger in its own red", () => {
  const markup = flatten(icons.mark());
  assert.match(markup, /viewBox="0 0 793\.7 793\.7"/);
  assert.ok(markup.includes(`fill=${MARK_RED}`), "the mark is filled with its red");
  assert.ok(markup.includes(`d=${MARK_PATH}`), "the mark draws the artwork's path");
  assert.doesNotMatch(markup, /currentColor/, "the mark does not take the ink around it");
  assert.match(markup, /aria-hidden="true"/, "the wordmark beside it names the console");
});

test("the favicon draws the same mark, in the same red, on a dark tile", () => {
  const favicon = readFileSync(join(ROOT, "console", "public", "favicon.svg"), "utf8");
  const paths = [...favicon.matchAll(/<path\b[^>]*\bd="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(paths, [MARK_PATH], "the favicon's one path is the mark's");
  assert.match(favicon, new RegExp(`<path fill="${MARK_RED}"`), "the favicon's mark is the mark's red");

  // A dark tile behind it, so the red reads on a light tab strip as on a dark one.
  const viewBox = /<svg\b[^>]*viewBox="0 0 (\d+) (\d+)"/.exec(favicon);
  assert.ok(viewBox, "the favicon has a square viewBox");
  const side = Number(viewBox[1]);
  assert.equal(Number(viewBox[2]), side);
  const tile = /<rect width="(\d+)" height="(\d+)"[^>]*fill="#([0-9a-f]{6})"/.exec(favicon);
  assert.ok(tile, "the favicon has a tile behind the mark");
  assert.equal(Number(tile[1]), side);
  assert.equal(Number(tile[2]), side);
  const channels = [0, 2, 4].map((i) => parseInt(tile[3]!.slice(i, i + 2), 16));
  assert.ok(Math.max(...channels) < 0x30, `the tile is dark, not #${tile[3]}`);

  // The mark sits wholly on the tile.
  const place = /<g transform="translate\(([\d.]+) ([\d.]+)\) scale\(([\d.]+)\)">/.exec(favicon);
  assert.ok(place, "the mark is placed on the tile");
  const [x, y, scale] = place.slice(1).map(Number) as [number, number, number];
  assert.ok(x >= 0 && y >= 0, "the mark starts on the tile");
  assert.ok(x + ARTWORK_SIDE * scale <= side, "the mark ends on the tile across");
  assert.ok(y + ARTWORK_SIDE * scale <= side, "the mark ends on the tile down");
});

test("the console page links the favicon", () => {
  const page = readFileSync(join(ROOT, "console", "index.html"), "utf8");
  assert.match(page, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml">/);
});
