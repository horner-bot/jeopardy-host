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
    const insClue = db.prepare("INSERT INTO clues (category_id, value, clue, answer, image) VALUES (?,?,?,?,?)");
    for (const [round, cats] of Object.entries(seed)) {
      cats.forEach((c, i) => {
        const { lastInsertRowid } = insCat.run(gameId, round, i, c.name);
        for (const row of c.clues) {
          const [v, clue, ans] = row;
          const image = row.length > 3 ? row[3] : null;
          insClue.run(Number(lastInsertRowid), v, clue ?? "", ans, image || null);
        }
      });
    }
    const setMeta = db.prepare("INSERT OR REPLACE INTO game_meta (game_id, key, value) VALUES (?,?,?)");
    setMeta.run(gameId, "round", "jeopardy");
    setMeta.run(gameId, "seeded", String(Date.now()));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}
