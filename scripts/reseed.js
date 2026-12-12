#!/usr/bin/env node
// Reset game boards to the seed data (src/seed-data.js).
//   node scripts/reseed.js CODE [--wipe-teams]   reseed one game
//   node scripts/reseed.js --all [--wipe-teams]  reseed every game
//   node scripts/reseed.js --delete-all          delete all games
// Stop the server first, or use POST /games/:code/reseed (moderator) on a running server.
import { openDb, seedGame } from "../src/db.js";
const db = openDb();
const args = process.argv.slice(2);
const wipeTeams = args.includes("--wipe-teams");
if (args.includes("--delete-all")) {
  db.exec("DELETE FROM games");
  console.log("Deleted all games");
} else {
  const code = args.find(a => !a.startsWith("--"));
  const games = args.includes("--all") ? db.prepare("SELECT id, code FROM games").all()
    : code ? db.prepare("SELECT id, code FROM games WHERE code=?").all(code.toUpperCase()) : [];
  if (!games.length) { console.error("No matching game. Usage: node scripts/reseed.js CODE|--all [--wipe-teams] | --delete-all"); process.exit(1); }
  for (const g of games) { seedGame(db, g.id, { wipeTeams }); console.log("Reseeded game", g.code); }
}
