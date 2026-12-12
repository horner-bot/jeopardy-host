import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { SEED } from "./seed-data.js";

const SCHEMA_VERSION = "2"; // v2 = multi-game rooms

export function openDb(file = process.env.DB_PATH || "./data/jeopardy.db") {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_info (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS games (
      id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, mod_token TEXT NOT NULL,
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS game_meta (
      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE, key TEXT NOT NULL, value TEXT,
      PRIMARY KEY (game_id, key));
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY, game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      round TEXT NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS clues (
      id INTEGER PRIMARY KEY, category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      value INTEGER NOT NULL, clue TEXT NOT NULL, answer TEXT, used INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS teams (
      id INTEGER PRIMARY KEY, game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE, token TEXT NOT NULL UNIQUE,
      score INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE (game_id, name));
    CREATE TABLE IF NOT EXISTS buzzes (
      id INTEGER PRIMARY KEY, game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      clue_id INTEGER NOT NULL, team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      ts INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'queued', in_lockout INTEGER NOT NULL DEFAULT 0,
      UNIQUE (clue_id, team_id));
    CREATE TABLE IF NOT EXISTS score_events (
      id INTEGER PRIMARY KEY, game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      team_id INTEGER NOT NULL, delta INTEGER NOT NULL, reason TEXT, clue_id INTEGER, ts INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_cat_game ON categories(game_id, round);
    CREATE INDEX IF NOT EXISTS idx_team_game ON teams(game_id);
    CREATE INDEX IF NOT EXISTS idx_buzz_clue ON buzzes(clue_id, ts);
    CREATE TABLE IF NOT EXISTS fj_entries (
      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      wager INTEGER, answer TEXT, result TEXT, delta INTEGER,
      PRIMARY KEY (game_id, team_id));
  `);
  // migration: optional clue image (https URL or data:image URL)
  if (!db.prepare("PRAGMA table_info(clues)").all().some(c => c.name === "image")) db.exec("ALTER TABLE clues ADD COLUMN image TEXT");
  // migration: Daily Doubles (0 = none, 1 = assigned, 2 = pinned in board JSON)
  if (!db.prepare("PRAGMA table_info(clues)").all().some(c => c.name === "daily_double")) db.exec("ALTER TABLE clues ADD COLUMN daily_double INTEGER NOT NULL DEFAULT 0");

  // migration: pre-marked played tiles (J! Archive clues never revealed on air). Reset keeps these used.
  if (!db.prepare("PRAGMA table_info(clues)").all().some(c => c.name === "pre_used")) {
    db.exec("ALTER TABLE clues ADD COLUMN pre_used INTEGER NOT NULL DEFAULT 0");
    db.prepare("UPDATE clues SET pre_used=1 WHERE used=1 AND clue=?").run("(This clue was never revealed on the air. Moderator's call: make one up, or skip it.)");
  }

  // aliases: custom codes (3-12 letters/digits, stored uppercase) that resolve to an existing room
  db.exec("CREATE TABLE IF NOT EXISTS game_aliases (alias TEXT PRIMARY KEY, game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE, created_at INTEGER NOT NULL)");

  db.prepare("INSERT OR REPLACE INTO schema_info (key, value) VALUES ('version', ?)").run(SCHEMA_VERSION);
  return db;
}

// (Re)load the example board into one game. Clears that game's buzzes and round state.
// Keeps teams (scores zeroed) unless wipeTeams.
export function seedGame(db, gameId, { wipeTeams = false, seed = SEED } = {}) {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM buzzes WHERE game_id=?").run(gameId);
    db.prepare("DELETE FROM fj_entries WHERE game_id=?").run(gameId);
    db.prepare("DELETE FROM categories WHERE game_id=?").run(gameId); // cascades to clues
    db.prepare("DELETE FROM game_meta WHERE game_id=?").run(gameId);
    db.prepare("DELETE FROM score_events WHERE game_id=?").run(gameId);
    if (wipeTeams) db.prepare("DELETE FROM teams WHERE game_id=?").run(gameId);
    else db.prepare("UPDATE teams SET score=0 WHERE game_id=?").run(gameId);
    const insCat = db.prepare("INSERT INTO categories (game_id, round, position, name) VALUES (?,?,?,?)");
    const insClue = db.prepare("INSERT INTO clues (category_id, value, clue, answer, image, daily_double, used, pre_used) VALUES (?,?,?,?,?,?,?,?)");
    for (const [round, cats] of Object.entries(seed)) {
      cats.forEach((c, i) => {
        const { lastInsertRowid } = insCat.run(gameId, round, i, c.name);
        for (const row of c.clues) {
          const [v, clue, ans] = row;
          const image = row.length > 3 && typeof row[3] === "string" ? row[3] : null;
          const pinned = row.length > 4 && row[4] === true;
          const used = row.length > 5 && row[5] === true && round !== "final"; // pre-marked played (e.g. clue never revealed on air)
          insClue.run(Number(lastInsertRowid), v, clue ?? "", ans, image || null, pinned ? 2 : 0, used ? 1 : 0, used ? 1 : 0);
        }
      });
    }
    const setMeta = db.prepare("INSERT OR REPLACE INTO game_meta (game_id, key, value) VALUES (?,?,?)");
    setMeta.run(gameId, "round", "jeopardy");
    assignDailyDoubles(db, gameId);
    setMeta.run(gameId, "seeded", String(Date.now()));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

// Daily Doubles: 1 in Jeopardy (rows $400+), 2 in Double Jeopardy (rows $800+, different categories).
// Pinned clues (daily_double=2) always count. Missing ones are chosen at random among UNPLAYED eligible tiles,
// so this is safe to run on existing games mid-play. A round that already has any DD is left alone.
export function assignDailyDoubles(db, gameId) {
  const want = { jeopardy: 1, double: 2 };
  const minRow = { jeopardy: 400, double: 800 };
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  for (const round of ["jeopardy", "double"]) {
    const cats = db.prepare("SELECT id FROM categories WHERE game_id=? AND round=? ORDER BY position").all(gameId, round);
    const all = [];
    for (const c of cats) {
      const rows = db.prepare("SELECT id, value, used, daily_double FROM clues WHERE category_id=? ORDER BY value").all(c.id);
      rows.forEach((q, i) => all.push({ ...q, cat: c.id, row: i }));
    }
    if (!all.length) continue;
    const have = all.filter(q => q.daily_double);
    // assigned already, or a pinned tile was already played before DDs existed: leave the round alone
    if (have.some(q => q.daily_double === 1) || have.some(q => q.used) || have.length >= want[round]) continue;
    const chosen = [];
    for (let n = have.length; n < want[round]; n++) {
      const usedCats = new Set([...have, ...chosen].map(q => q.cat));
      const free = all.filter(q => !q.used && !q.daily_double && !chosen.includes(q));
      let pool = free.filter(q => q.value >= minRow[round] && !usedCats.has(q.cat));
      if (!pool.length) pool = free.filter(q => q.value >= minRow[round]);
      if (!pool.length) pool = free.filter(q => q.row >= 1 && !usedCats.has(q.cat));
      if (!pool.length) pool = free.filter(q => q.row >= 1);
      if (!pool.length) pool = free;
      if (!pool.length) break;
      const q = pick(pool); chosen.push(q);
      db.prepare("UPDATE clues SET daily_double=1 WHERE id=?").run(q.id);
    }
  }
}
