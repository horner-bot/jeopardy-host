import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { seedGame, assignDailyDoubles } from "./db.js";

export const ROUNDS = ["jeopardy", "double", "final"];
export const LOCKOUT_MS = Number(process.env.LOCKOUT_MS || 800);
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I/O (look like 1/0)
const CODE_LEN = Number(process.env.GAME_CODE_LENGTH || 4);
const HOST_TOKEN = process.env.HOST_TOKEN || "";

export class GameError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const eq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Registry of game rooms. Emits "change" with {code, kind, ...} for per-game WebSocket fan-out.
export class Games extends EventEmitter {
  constructor(db) { super(); this.db = db; this.rooms = new Map(); }

  normalize(code) { return String(code ?? "").trim().toUpperCase(); }

  create({ seed } = {}) {
    const title = seed?.name || null;
    if (seed) { const { name, ...rounds } = seed; seed = rounds; }
    let code;
    for (let i = 0; i < 200; i++) {
      const len = i < 100 ? CODE_LEN : CODE_LEN + 1;
      code = Array.from(crypto.randomBytes(len), b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
      if (!this.db.prepare("SELECT 1 FROM games WHERE code=?").get(code) && !this.aliasOwner(code)) break;
    }
    const moderator_token = crypto.randomBytes(24).toString("base64url");
    const { lastInsertRowid } = this.db.prepare("INSERT INTO games (code, mod_token, created_at) VALUES (?,?,?)")
      .run(code, moderator_token, Date.now());
    seedGame(this.db, Number(lastInsertRowid), seed ? { seed } : {});
    if (title) this.db.prepare("INSERT OR REPLACE INTO game_meta (game_id, key, value) VALUES (?,?,?)").run(Number(lastInsertRowid), "title", title);
    const room = this.get(code);
    this.emit("created", { code });
    return { code, moderator_token, game_id: room.id };
  }

  aliasOwner(alias) { try { return this.db.prepare("SELECT game_id FROM game_aliases WHERE alias=?").get(this.normalize(alias))?.game_id ?? null; } catch { return null; } }
  aliasesOf(gameId) { return this.db.prepare("SELECT alias FROM game_aliases WHERE game_id=? ORDER BY created_at, alias").all(gameId).map(x => x.alias); }
  // Add an alias (custom code) for a room. 3-12 letters or digits, case-insensitive. Rejects collisions with any room code or alias.
  setAlias(code, alias) {
    const room = this.get(code);
    const a = this.normalize(alias);
    if (!/^[A-Z0-9]{3,12}$/.test(a)) throw new GameError("custom code must be 3-12 letters or digits", 400);
    if (a === room.code) return { game_code: room.code, alias: a, aliases: this.aliasesOf(room.id), display_code: this.displayCode(room), unchanged: true };
    const other = this.db.prepare("SELECT id FROM games WHERE code=?").get(a);
    if (other) throw new GameError(other.id === room.id ? "that is this room's own code" : "custom code " + a + " is already a room code", 409);
    const owner = this.aliasOwner(a);
    if (owner && owner !== room.id) throw new GameError("custom code " + a + " is already used by another room", 409);
    if (!owner) this.db.prepare("INSERT INTO game_aliases (alias, game_id, created_at) VALUES (?,?,?)").run(a, room.id, Date.now());
    room.changed("alias", { alias: a });
    return { game_code: room.code, alias: a, aliases: this.aliasesOf(room.id), display_code: this.displayCode(room) };
  }
  // The code shown on TV/mod and used in join URLs / QR: the room's alias if it has one, else its code.
  displayCode(room) { return this.aliasesOf(room.id)[0] || room.code; }

  get(code) {
    const c = this.normalize(code);
    if (!c) throw new GameError("game code required");
    let room = this.rooms.get(c);
    if (room) return room;
    let g = this.db.prepare("SELECT id, code, mod_token FROM games WHERE code=?").get(c);
    if (!g) { const id = this.aliasOwner(c); if (id) g = this.db.prepare("SELECT id, code, mod_token FROM games WHERE id=?").get(id); }
    if (!g) throw new GameError("no game with code " + c, 404);
    room = this.rooms.get(g.code); // looked up via an alias: reuse the canonical room instance
    if (room) return room;
    room = new Room(this.db, g.id, g.code, g.mod_token, (evt) => this.emit("change", { code: g.code, ...evt }));
    this.rooms.set(g.code, room);
    return room;
  }

  list() {
    return this.db.prepare("SELECT code, created_at, (SELECT COUNT(*) FROM teams WHERE teams.game_id=games.id) AS teams FROM games ORDER BY id DESC").all().map(x => ({ ...x }));
  }
}

// One game: board, teams, scores, buzz queue, round state.
export class Room {
  constructor(db, id, code, modToken, emit) {
    this.db = db; this.id = id; this.code = code; this.modToken = modToken; this.emitChange = emit; this.lockTimer = null;
    try { assignDailyDoubles(db, id); } catch (e) { console.error("daily double assignment failed", e); }
  }

  // ---------- auth ----------
  isModerator(token) { return !!token && (eq(token, this.modToken) || (HOST_TOKEN && eq(token, HOST_TOKEN))); }
  requireModerator(token) { /* friendly-game mode: moderator token gate removed; tokens are accepted but ignored */ }

  // ---------- meta ----------
  meta(key) { return this.db.prepare("SELECT value FROM game_meta WHERE game_id=? AND key=?").get(this.id, key)?.value ?? null; }
  setMeta(key, value) {
    if (value === null || value === undefined) this.db.prepare("DELETE FROM game_meta WHERE game_id=? AND key=?").run(this.id, key);
    else this.db.prepare("INSERT OR REPLACE INTO game_meta (game_id, key, value) VALUES (?,?,?)").run(this.id, key, String(value));
  }
  get round() { return this.meta("round") || "jeopardy"; }
  get currentClueId() { const v = this.meta("current_clue_id"); return v ? Number(v) : null; }
  changed(kind, extra = {}) { this.emitChange({ kind, ...extra }); }

  // ---------- teams ----------
  registerTeam(name) {
    name = String(name ?? "").trim().slice(0, 40);
    if (!name) throw new GameError("team name required");
    if (this.db.prepare("SELECT 1 FROM teams WHERE game_id=? AND name=?").get(this.id, name))
      throw new GameError("team name already taken in this game", 409);
    const token = crypto.randomBytes(18).toString("base64url");
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO teams (game_id, name, token, created_at) VALUES (?,?,?,?)")
      .run(this.id, name, token, Date.now());
    const team = { game_code: this.code, team_id: Number(lastInsertRowid), name, token };
    this.changed("team_registered", { team_id: team.team_id, name });
    return team;
  }
  teams() { return this.db.prepare("SELECT id, name, score FROM teams WHERE game_id=? ORDER BY id").all(this.id).map(t => ({ ...t })); }
  teamByToken(token) {
    if (!token) return null;
    const t = this.db.prepare("SELECT id, name, score FROM teams WHERE game_id=? AND token=?").get(this.id, String(token));
    return t ? { ...t } : null;
  }
  resolveTeam(ref) {
    if (ref === undefined || ref === null || ref === "") throw new GameError("team required");
    let t = null;
    if (/^\d+$/.test(String(ref))) t = this.db.prepare("SELECT id, name, score FROM teams WHERE game_id=? AND id=?").get(this.id, Number(ref));
    if (!t) t = this.db.prepare("SELECT id, name, score FROM teams WHERE game_id=? AND name=?").get(this.id, String(ref));
    if (!t) t = this.db.prepare("SELECT id, name, score FROM teams WHERE game_id=? AND token=?").get(this.id, String(ref));
    if (!t) throw new GameError("team not found in game " + this.code + ": " + ref, 404);
    return { ...t };
  }

  // ---------- board ----------
  board({ round = this.round, answers = false, dd = false } = {}) {
    const cats = this.db.prepare("SELECT id, name, position FROM categories WHERE game_id=? AND round=? ORDER BY position").all(this.id, round);
    const clueStmt = this.db.prepare("SELECT id, value, clue, answer, used, daily_double FROM clues WHERE category_id=? ORDER BY value");
    const current = this.currentClueId;
    return {
      game_code: this.code, round,
      categories: cats.map(c => ({
        id: c.id, name: c.name, position: c.position,
        clues: clueStmt.all(c.id).map(q => {
          const o = { id: q.id, value: q.value, used: !!q.used, current: q.id === current };
          if (answers) { o.clue = q.clue; o.answer = q.answer; }
          if (dd && q.daily_double) o.daily_double = true;
          return o;
        }),
      })),
    };
  }
  clueRow(id) {
    const q = this.db.prepare(
      "SELECT clues.*, categories.name AS category, categories.round AS round FROM clues JOIN categories ON categories.id=clues.category_id WHERE clues.id=? AND categories.game_id=?"
    ).get(id, this.id);
    return q ? { ...q } : null;
  }
  currentClue({ answers = false } = {}) {
    const id = this.currentClueId; if (!id) return null;
    const q = this.clueRow(id); if (!q) return null;
    const status = this.meta("clue_status") || "open";
    const splash = status === "dd_splash";
    const o = { id: q.id, round: q.round, category: q.category, value: q.value, clue: splash ? "" : q.clue, status };
    if (q.daily_double) o.daily_double = true;
    if (splash) { o.hidden = true; return o; }
    if (q.image) o.image = "/games/" + this.code + "/clue/" + q.id + "/image";
    if (answers) o.answer = q.answer;
    return o;
  }

  // category: name (case-insensitive, partial ok), category id, or 0-based column; value: dollar value
  selectClue({ category, value }) {
    const round = this.round;
    if (this.currentClueId && this.meta("clue_status") !== "closed")
      throw new GameError("a clue is already in play; resolve or skip it first", 409);
    const cats = this.db.prepare("SELECT id, name, position FROM categories WHERE game_id=? AND round=? ORDER BY position").all(this.id, round);
    let cat = null;
    if (round === "final" && (category === undefined || category === null || category === "")) cat = cats[0];
    if (!cat && category !== undefined && category !== null) {
      const s = String(category).trim().toLowerCase();
      cat = cats.find(c => c.name.toLowerCase() === s)
        || (/^\d+$/.test(s) ? (cats.find(c => c.id === Number(s)) || cats[Number(s)]) : null)
        || cats.find(c => c.name.toLowerCase().includes(s));
    }
    if (!cat) throw new GameError("category not found in round " + round + ": " + category, 404);
    let q;
    if (round === "final") q = this.db.prepare("SELECT * FROM clues WHERE category_id=? LIMIT 1").get(cat.id);
    else {
      if (value === undefined || value === null || value === "") throw new GameError("value required");
      q = this.db.prepare("SELECT * FROM clues WHERE category_id=? AND value=?").get(cat.id, Number(value));
    }
    if (!q) throw new GameError("no clue for " + cat.name + " $" + value, 404);
    if (q.used) throw new GameError("that clue has already been played", 409);
    this.clearLock();
    this.setMeta("current_clue_id", q.id);
    this.setMeta("clue_status", "open");
    this.setMeta("lock_until", null);
    this.db.prepare("DELETE FROM buzzes WHERE clue_id=?").run(q.id);
    this.setMeta("last_outcome", null);
    for (const k of ["dd_team_id", "dd_wager"]) this.setMeta(k, null);
    if (q.daily_double && round !== "final") {
      // Daily Double: splash first, no buzzer; responder = team in control (mod can override)
      this.setMeta("clue_status", "dd_splash");
      const ctl = this.controlTeamId();
      if (ctl) this.setMeta("dd_team_id", ctl);
      this.changed("daily_double", { clue_id: q.id });
      return this.currentClue();
    }
    if (round === "final" && ["fj_category", null].includes(this.meta("fj_phase"))) {
      this.setMeta("fj_phase", "fj_clue");
      this.setMeta("fj_answers", "open");
      this.setMeta("fj_deadline", null);
    }
    this.changed("clue_selected", { clue_id: q.id });
    return this.currentClue();
  }

  // ---------- buzzing ----------
  buzzQueue(clueId = this.currentClueId) {
    if (!clueId) return [];
    return this.db.prepare(
      "SELECT buzzes.id, buzzes.team_id, teams.name AS team, buzzes.ts, buzzes.status, buzzes.in_lockout FROM buzzes JOIN teams ON teams.id=buzzes.team_id WHERE buzzes.game_id=? AND clue_id=? ORDER BY ts, buzzes.id"
    ).all(this.id, clueId).map((b, i) => ({ position: i + 1, id: b.id, team_id: b.team_id, team: b.team, ts: b.ts, at: new Date(b.ts).toISOString(), status: b.status, in_lockout: !!b.in_lockout }));
  }
  activeBuzz() { return this.buzzQueue().find(b => b.status === "active") || null; }
  clearLock() { if (this.lockTimer) { clearTimeout(this.lockTimer); this.lockTimer = null; } }

  buzz({ token, team }) {
    const t = token ? this.teamByToken(token) : (team !== undefined && team !== null && team !== "" ? this.resolveTeam(team) : null);
    if (!t) throw new GameError("unknown team token for game " + this.code + " — join first", 401);
    const ts = Date.now();
    const clueId = this.currentClueId;
    if (clueId && String(this.meta("clue_status") || "").startsWith("dd_")) throw new GameError("Daily Double: no buzzing", 409);
    if (!clueId || this.meta("clue_status") !== "open") throw new GameError("buzzer closed: no clue is open", 409);
    const prior = this.db.prepare("SELECT status FROM buzzes WHERE clue_id=? AND team_id=?").get(clueId, t.id);
    if (prior) throw new GameError(prior.status === "wrong" ? "you already answered this one wrong" : "already buzzed for this clue", 409);

    const lockUntil = Number(this.meta("lock_until") || 0);
    const hasActive = !!this.db.prepare("SELECT 1 FROM buzzes WHERE clue_id=? AND status='active'").get(clueId);
    const inLockout = ts < lockUntil;
    const status = hasActive ? "queued" : "active";
    this.db.prepare("INSERT INTO buzzes (game_id, clue_id, team_id, ts, status, in_lockout) VALUES (?,?,?,?,?,?)")
      .run(this.id, clueId, t.id, ts, status, inLockout ? 1 : 0);

    let lockout_until = lockUntil > ts ? lockUntil : null;
    const isFirst = this.db.prepare("SELECT COUNT(*) AS n FROM buzzes WHERE clue_id=?").get(clueId).n === 1;
    if (isFirst) {
      lockout_until = ts + LOCKOUT_MS;
      this.setMeta("lock_until", lockout_until);
      this.clearLock();
      this.lockTimer = setTimeout(() => {
        this.lockTimer = null;
        this.setMeta("lock_until", null);
        this.changed("lockout_reopened", { clue_id: clueId });
      }, LOCKOUT_MS);
    }
    const me = this.buzzQueue(clueId).find(b => b.team_id === t.id);
    const event = {
      game_code: this.code, buzz_id: me.id, clue_id: clueId, team_id: t.id, team: t.name, ts, at: new Date(ts).toISOString(),
      position: me.position, status: me.status, first: isFirst, in_lockout: inLockout, lockout_until,
    };
    this.changed("buzz", { buzz: event });
    return event;
  }

  // ---------- resolving ----------
  // result: correct | incorrect | skip. amount overrides clue value (wagers). team targets a team explicitly (Final Jeopardy).
  resolveClue({ result, amount, team }) {
    const clueId = this.currentClueId;
    if (!clueId) throw new GameError("no clue in play", 409);
    const q = this.clueRow(clueId);
    if (!["correct", "incorrect", "skip"].includes(result)) throw new GameError("result must be correct, incorrect or skip");
    if (q.daily_double && q.round !== "final" && String(this.meta("clue_status") || "").startsWith("dd_")) return this.resolveDD(q, result);
    if (result === "skip") { const c = this.closeClue(clueId, "skipped"); return { result, clue_closed: true, ...c }; }

    const active = this.activeBuzz();
    const teamRow = team !== undefined && team !== null && team !== "" ? this.resolveTeam(team) : (active ? { id: active.team_id, name: active.team } : null);
    if (!teamRow) throw new GameError("nobody has buzzed in; pass team explicitly or skip", 409);
    const value = amount !== undefined && amount !== null && amount !== "" ? Math.abs(Number(amount)) : q.value;
    if (!Number.isFinite(value)) throw new GameError("bad amount");

    if (result === "correct") {
      this.setMeta("control_team_id", teamRow.id);
      this.applyScore(teamRow.id, value, "correct", clueId);
      this.db.prepare("UPDATE buzzes SET status='correct' WHERE clue_id=? AND team_id=?").run(clueId, teamRow.id);
      this.setMeta("last_outcome", JSON.stringify({ clue_id: clueId, team_id: teamRow.id, result: "correct", ts: Date.now() }));
      if (q.round === "final") {
        this.changed("resolved", { result, team_id: teamRow.id });
        return { result, team_id: teamRow.id, team: teamRow.name, delta: value, clue_closed: false, next: null };
      }
      const closed = this.closeClue(clueId, "answered", false);
      this.changed("resolved", { result, team_id: teamRow.id });
      return { result, team_id: teamRow.id, team: teamRow.name, delta: value, clue_closed: true, next: null, ...closed };
    }

    this.applyScore(teamRow.id, -value, "incorrect", clueId);
    if (this.db.prepare("SELECT 1 FROM buzzes WHERE clue_id=? AND team_id=?").get(clueId, teamRow.id))
      this.db.prepare("UPDATE buzzes SET status='wrong' WHERE clue_id=? AND team_id=?").run(clueId, teamRow.id);
    else this.db.prepare("INSERT INTO buzzes (game_id, clue_id, team_id, ts, status) VALUES (?,?,?,?, 'wrong')").run(this.id, clueId, teamRow.id, Date.now());
    let next = null;
    if (!this.activeBuzz()) {
      const n = this.db.prepare("SELECT id FROM buzzes WHERE clue_id=? AND status='queued' ORDER BY ts, id LIMIT 1").get(clueId);
      if (n) { this.db.prepare("UPDATE buzzes SET status='active' WHERE id=?").run(n.id); next = this.activeBuzz(); }
    }
    this.changed("resolved", { result, team_id: teamRow.id, next });
    return { result, team_id: teamRow.id, team: teamRow.name, delta: -value, clue_closed: false, next, queue: this.buzzQueue(clueId) };
  }

  closeClue(clueId = this.currentClueId, reason = "closed", emit = true) {
    if (!clueId) throw new GameError("no clue in play", 409);
    this.clearLock();
    this.db.prepare("UPDATE clues SET used=1 WHERE id=?").run(clueId);
    this.setMeta("clue_status", "closed");
    this.setMeta("last_clue_id", clueId);
    this.setMeta("current_clue_id", null);
    this.setMeta("lock_until", null);
    const q = this.clueRow(clueId);
    if (emit) this.changed("clue_closed", { clue_id: clueId, reason });
    return { closed_clue: { id: q.id, category: q.category, value: q.value, clue: q.clue, answer: q.answer }, reason };
  }

  // ---------- Daily Doubles ----------
  // Team in control = last team to answer correctly (in this game).
  controlTeamId() {
    const v = Number(this.meta("control_team_id") || 0);
    return v && this.db.prepare("SELECT 1 FROM teams WHERE id=? AND game_id=?").get(v, this.id) ? v : null;
  }
  ddMaxWager(teamId) {
    const top = this.db.prepare("SELECT MAX(clues.value) AS m FROM clues JOIN categories ON categories.id=clues.category_id WHERE categories.game_id=? AND categories.round=?").get(this.id, this.round)?.m || 0;
    const score = teamId ? (this.db.prepare("SELECT score FROM teams WHERE id=?").get(teamId)?.score || 0) : 0;
    return Math.max(score, top, 5);
  }
  // Moderator sets the DD responder and wager; the clue is then revealed.
  setDDWager({ team, wager }) {
    const clueId = this.currentClueId;
    const q = clueId ? this.clueRow(clueId) : null;
    if (!q || !q.daily_double || q.round === "final") throw new GameError("no Daily Double in play", 409);
    if (this.meta("clue_status") === "closed") throw new GameError("Daily Double already closed", 409);
    let teamId = this.meta("dd_team_id") ? Number(this.meta("dd_team_id")) : null;
    if (team !== undefined && team !== null && team !== "") teamId = this.resolveTeam(team).id;
    if (!teamId) throw new GameError("pick the team playing the Daily Double", 400);
    const w = Number(wager);
    if (!Number.isInteger(w)) throw new GameError("wager must be a whole number of dollars");
    const max = this.ddMaxWager(teamId);
    if (w < 5 || w > max) throw new GameError("wager must be between $5 and $" + max, 400);
    this.setMeta("dd_team_id", teamId);
    this.setMeta("dd_wager", w);
    this.setMeta("clue_status", "dd_clue");
    this.changed("dd_wager_set", { clue_id: clueId, team_id: teamId, wager: w });
    return { game_code: this.code, clue: this.currentClue({ answers: true }), dd: this.ddInfo(true) };
  }
  resolveDD(q, result) {
    const clueId = q.id;
    if (result === "skip") { const c = this.closeClue(clueId, "skipped"); return { result, daily_double: true, delta: 0, clue_closed: true, ...c }; }
    if (this.meta("clue_status") !== "dd_clue") throw new GameError("enter the Daily Double wager first (or skip)", 409);
    const teamId = Number(this.meta("dd_team_id"));
    const t = this.db.prepare("SELECT id, name FROM teams WHERE id=?").get(teamId);
    if (!t) throw new GameError("Daily Double team missing", 409);
    const w = Number(this.meta("dd_wager") || 0);
    const delta = result === "correct" ? w : -w;
    this.applyScore(t.id, delta, "daily_double_" + result, clueId);
    if (result === "correct") this.setMeta("control_team_id", t.id);
    this.setMeta("last_outcome", JSON.stringify({ clue_id: clueId, team_id: t.id, result, daily_double: true, ts: Date.now() }));
    const closed = this.closeClue(clueId, "daily_double", false);
    this.changed("resolved", { result, team_id: t.id });
    return { result, daily_double: true, team_id: t.id, team: t.name, wager: w, delta, clue_closed: true, ...closed };
  }
  ddInfo(host = false) {
    const id = this.currentClueId; if (!id) return null;
    const q = this.clueRow(id);
    if (!q || !q.daily_double || q.round === "final") return null;
    const st = this.meta("clue_status") || "";
    if (!st.startsWith("dd_")) return null;
    const teamId = this.meta("dd_team_id") ? Number(this.meta("dd_team_id")) : null;
    const t = teamId ? this.db.prepare("SELECT id, name, score FROM teams WHERE id=?").get(teamId) : null;
    const wager = this.meta("dd_wager") !== null ? Number(this.meta("dd_wager")) : null;
    const o = { phase: st === "dd_splash" ? "splash" : "clue", team_id: t ? t.id : null, team: t ? t.name : null, wager };
    if (host) {
      const ctl = this.controlTeamId();
      o.control_team_id = ctl;
      o.min_wager = 5;
      o.max_wager = this.ddMaxWager(teamId || ctl);
      o.teams = this.teams().map(x => ({ id: x.id, name: x.name, score: x.score, max_wager: this.ddMaxWager(x.id) }));
    }
    return o;
  }
  // Moderator-only: where the Daily Doubles are.
  dailyDoubles() {
    return this.db.prepare("SELECT clues.id, categories.round, categories.position, categories.name AS category, clues.value, clues.used, clues.daily_double FROM clues JOIN categories ON categories.id=clues.category_id WHERE categories.game_id=? AND clues.daily_double>0 ORDER BY categories.round, categories.position, clues.value").all(this.id)
      .map(x => ({ clue_id: x.id, round: x.round, category: x.category, column: x.position, value: x.value, used: !!x.used, pinned: x.daily_double === 2 }));
  }

  // Moderator opens/closes the buzzer for the clue in play without resolving it.
  setBuzzer({ open }) {
    if (!this.currentClueId) throw new GameError("no clue in play", 409);
    if (String(this.meta("clue_status") || "").startsWith("dd_")) throw new GameError("Daily Double: the buzzer stays closed", 409);
    this.setMeta("clue_status", open ? "open" : "locked");
    this.changed(open ? "buzzer_opened" : "buzzer_closed", {});
    return { buzzer_open: !!open, clue: this.currentClue({ answers: true }) };
  }

  // ---------- scoring ----------
  applyScore(teamId, delta, reason, clueId = null) {
    this.db.prepare("UPDATE teams SET score=score+? WHERE id=? AND game_id=?").run(delta, teamId, this.id);
    this.db.prepare("INSERT INTO score_events (game_id, team_id, delta, reason, clue_id, ts) VALUES (?,?,?,?,?,?)").run(this.id, teamId, delta, reason, clueId, Date.now());
  }
  score({ team, delta }) {
    const t = this.resolveTeam(team);
    const d = Number(delta);
    if (!Number.isInteger(d)) throw new GameError("delta must be an integer");
    this.applyScore(t.id, d, "manual");
    this.changed("score", { team_id: t.id, delta: d });
    return this.resolveTeam(t.id);
  }

  // ---------- rounds ----------
  advanceRound() {
    const i = ROUNDS.indexOf(this.round);
    if (i >= ROUNDS.length - 1) throw new GameError("already in Final Jeopardy", 409);
    if (this.currentClueId) this.closeClue(this.currentClueId, "round_advanced", false);
    this.setMeta("clue_status", null);
    this.setMeta("last_clue_id", null);
    this.setMeta("round", ROUNDS[i + 1]);
    if (ROUNDS[i + 1] === "final") this.fjInit({ keepEntries: true });
    this.changed("round_advanced", { round: ROUNDS[i + 1] });
    return { game_code: this.code, round: ROUNDS[i + 1] };
  }


  // Go back one round (final -> double -> jeopardy). Scores and used flags untouched;
  // an open clue is closed without scoring. Leaving Final keeps FJ wagers/answers but resets the FJ phase.
  backRound() {
    const i = ROUNDS.indexOf(this.round);
    if (i <= 0) throw new GameError("already in the first round", 409);
    if (this.currentClueId) this.closeClue(this.currentClueId, "round_back", false);
    this.setMeta("clue_status", null);
    this.setMeta("last_clue_id", null);
    if (this.round === "final") {
      for (const k of ["fj_deadline", "fj_order", "fj_idx", "fj_step", "fj_answers"]) this.setMeta(k, null);
      this.setMeta("fj_phase", "fj_category");
    }
    this.setMeta("round", ROUNDS[i - 1]);
    this.changed("round_back", { round: ROUNDS[i - 1] });
    return { game_code: this.code, round: ROUNDS[i - 1] };
  }

  // Mark a played/skipped clue unused again. No score change.
  unuseClue(clueId) {
    const q = this.clueRow(Number(clueId));
    if (!q) throw new GameError("clue not found in game " + this.code, 404);
    if (q.id === this.currentClueId) throw new GameError("clue is in play", 409);
    this.db.prepare("UPDATE clues SET used=0 WHERE id=?").run(q.id);
    this.changed("clue_reopened", { clue_id: q.id });
    return { game_code: this.code, clue_id: q.id, used: false, category: q.category, value: q.value };
  }

  // ---------- Final Jeopardy ----------
  fjInit({ keepEntries = false } = {}) {
    if (!keepEntries) this.db.prepare("DELETE FROM fj_entries WHERE game_id=?").run(this.id);
    for (const k of ["fj_deadline", "fj_order", "fj_idx", "fj_step", "fj_answers"]) this.setMeta(k, null);
    this.setMeta("fj_phase", "fj_category");
  }
  // Phase, migrating games that were already in Final Jeopardy before this feature existed.
  get fjPhase() {
    if (this.round !== "final") return null;
    let p = this.meta("fj_phase");
    if (!p) {
      p = this.currentClueId ? "fj_clue" : "fj_category";
      this.setMeta("fj_phase", p);
      if (p === "fj_clue") this.setMeta("fj_answers", "open");
    }
    return p;
  }
  fjClueRow() {
    return this.db.prepare("SELECT clues.*, categories.name AS category FROM clues JOIN categories ON categories.id=clues.category_id WHERE categories.game_id=? AND categories.round='final' LIMIT 1").get(this.id);
  }
  fjEntry(teamId) {
    return this.db.prepare("SELECT * FROM fj_entries WHERE game_id=? AND team_id=?").get(this.id, teamId) || null;
  }
  fjUpsert(teamId, field, value) {
    this.db.prepare("INSERT INTO fj_entries (game_id, team_id) VALUES (?,?) ON CONFLICT DO NOTHING").run(this.id, teamId);
    this.db.prepare("UPDATE fj_entries SET " + field + "=? WHERE game_id=? AND team_id=?").run(value, this.id, teamId);
  }
  fjTeamFromToken(token) {
    const t = token ? this.teamByToken(token) : null;
    if (!t) throw new GameError("unknown team token for game " + this.code, 401);
    return t;
  }
  submitWager({ token, wager }) {
    const t = this.fjTeamFromToken(token);
    if (this.fjPhase !== "fj_category") throw new GameError("wagers are closed", 409);
    const max = Math.max(t.score, 0);
    let w = Math.floor(Number(wager));
    if (!Number.isFinite(w)) throw new GameError("wager must be a number");
    if (max === 0) w = 0;
    if (w < 0 || w > max) throw new GameError("wager must be between 0 and " + max);
    this.fjUpsert(t.id, "wager", w);
    this.changed("fj_wager", { team_id: t.id });
    return { game_code: this.code, team_id: t.id, wager: w, max };
  }
  submitAnswer({ token, answer }) {
    const t = this.fjTeamFromToken(token);
    if (this.fjPhase !== "fj_clue") throw new GameError("answers are not open", 409);
    if (this.fjAnswersClosed()) throw new GameError("time's up: answers are closed", 409);
    const a = String(answer ?? "").trim().slice(0, 300);
    if (!a) throw new GameError("answer required");
    this.fjUpsert(t.id, "answer", a);
    this.changed("fj_answer", { team_id: t.id });
    return { game_code: this.code, team_id: t.id, submitted: true };
  }
  fjAnswersClosed() {
    if (this.meta("fj_answers") === "closed") return true;
    const dl = Number(this.meta("fj_deadline") || 0);
    return !!dl && Date.now() >= dl;
  }
  fjShowClue({ seconds } = {}) {
    if (this.round !== "final") throw new GameError("not in Final Jeopardy", 409);
    if (this.fjPhase !== "fj_category") throw new GameError("Final Jeopardy clue already shown", 409);
    if (!this.currentClueId) {
      const q = this.fjClueRow();
      this.setMeta("current_clue_id", q.id);
      this.setMeta("clue_status", "open");
    }
    this.setMeta("fj_phase", "fj_clue");
    this.setMeta("fj_answers", "open");
    this.setMeta("fj_deadline", null);
    this.changed("fj_clue", {});
    if (seconds !== 0 && seconds !== "0") this.fjTimer({ seconds: seconds || 30 });
    return this.fjPublic(true);
  }
  fjTimer({ seconds, extend = false } = {}) {
    if (this.fjPhase !== "fj_clue") throw new GameError("timer only runs while the Final Jeopardy clue is shown", 409);
    const now = Date.now();
    const dl = Number(this.meta("fj_deadline") || 0);
    let next;
    if (extend) next = Math.max(dl, now) + (Number(seconds) || 10) * 1000;
    else next = now + (Number(seconds) || 30) * 1000;
    this.setMeta("fj_answers", "open");
    this.setMeta("fj_deadline", next);
    this.fjSchedule();
    this.changed(extend ? "fj_extend" : "fj_timer", {});
    return this.fjPublic(true);
  }
  fjSchedule() {
    if (this.fjTimerHandle) clearTimeout(this.fjTimerHandle);
    const dl = Number(this.meta("fj_deadline") || 0);
    if (!dl || this.fjPhase !== "fj_clue") return;
    const wait = dl - Date.now();
    if (wait <= 0) { if (!this.fjExpiredSent) { this.fjExpiredSent = true; this.changed("fj_time_up", {}); } return; }
    this.fjExpiredSent = false;
    this.fjTimerHandle = setTimeout(() => { this.fjTimerHandle = null; this.fjSchedule(); }, wait + 50);
  }
  fjClose() {
    if (this.fjPhase !== "fj_clue") throw new GameError("no Final Jeopardy clue in play", 409);
    if (this.fjTimerHandle) clearTimeout(this.fjTimerHandle);
    this.setMeta("fj_answers", "closed");
    for (const t of this.teams()) { const e = this.fjEntry(t.id); if (!e || e.wager === null) this.fjUpsert(t.id, "wager", 0); }
    const order = this.teams().slice().sort((a, b) => a.score - b.score || a.id - b.id).map(t => t.id);
    this.setMeta("fj_order", JSON.stringify(order));
    this.setMeta("fj_idx", 0);
    this.setMeta("fj_step", 0);
    this.setMeta("fj_phase", "fj_reveal");
    this.changed("fj_close", {});
    return this.fjPublic(true);
  }
  fjOrder() { try { return JSON.parse(this.meta("fj_order") || "[]"); } catch { return []; } }
  // Steps: 0 = team announced, 1 = answer shown, 2 = wager shown, 3 = judged + new score shown.
  fjRevealNext() {
    if (this.fjPhase === "fj_clue") this.fjClose();
    if (this.fjPhase !== "fj_reveal") throw new GameError("not in the Final Jeopardy reveal", 409);
    const order = this.fjOrder();
    let idx = Number(this.meta("fj_idx") || 0), step = Number(this.meta("fj_step") || 0);
    if (idx >= order.length) throw new GameError("reveal complete", 409);
    const e = this.fjEntry(order[idx]);
    if (step < 2) step++;
    else if (step === 2) {
      if (!e || !e.result) throw new GameError("judge this team (correct/incorrect) before moving on", 409);
      step = 3;
    } else { idx++; step = 0; }
    if (idx >= order.length) {
      this.setMeta("fj_phase", "fj_done");
      if (this.currentClueId) this.closeClue(this.currentClueId, "fj_done", false);
    } else { this.setMeta("fj_idx", idx); this.setMeta("fj_step", step); }
    this.changed("fj_reveal", { idx, step });
    return this.fjPublic(true);
  }
  fjJudge({ team, result }) {
    if (!["correct", "incorrect"].includes(result)) throw new GameError("result must be correct or incorrect");
    if (!["fj_reveal", "fj_clue"].includes(this.fjPhase)) throw new GameError("Final Jeopardy is not being judged", 409);
    let t;
    if (team !== undefined && team !== null && team !== "") t = this.resolveTeam(team);
    else {
      const order = this.fjOrder(); const idx = Number(this.meta("fj_idx") || 0);
      if (this.fjPhase !== "fj_reveal" || idx >= order.length) throw new GameError("team required", 400);
      t = this.resolveTeam(order[idx]);
    }
    const e = this.fjEntry(t.id) || {};
    const w = Math.abs(Number(e.wager || 0));
    const prevDelta = e.delta || 0;
    const delta = result === "correct" ? w : -w;
    this.applyScore(t.id, delta - prevDelta, "final_" + result);
    this.fjUpsert(t.id, "result", result);
    this.fjUpsert(t.id, "delta", delta);
    if (this.fjPhase === "fj_reveal") {
      const order = this.fjOrder();
      if (order[Number(this.meta("fj_idx") || 0)] === t.id && Number(this.meta("fj_step") || 0) < 2) this.setMeta("fj_step", 2);
    }
    this.changed("fj_judge", { team_id: t.id, result });
    return { team_id: t.id, team: t.name, result, delta, score: this.resolveTeam(t.id).score, fj: this.fjPublic(true) };
  }
  fjPublic(host = false, viewerTeamId = null) {
    const phase = this.fjPhase;
    if (!phase) return null;
    const q = this.fjClueRow();
    const now = Date.now();
    const dl = Number(this.meta("fj_deadline") || 0);
    const order = this.fjOrder();
    const idx = Number(this.meta("fj_idx") || 0), step = Number(this.meta("fj_step") || 0);
    const teams = this.teams();
    const rows = teams.map(t => {
      const e = this.fjEntry(t.id) || {};
      const pos = order.indexOf(t.id);
      const revealed = phase === "fj_done" || (phase === "fj_reveal" && pos >= 0 && (pos < idx || (pos === idx && step >= 1)));
      const wagerShown = phase === "fj_done" || (phase === "fj_reveal" && pos >= 0 && (pos < idx || (pos === idx && step >= 2)));
      const judgedShown = phase === "fj_done" || (phase === "fj_reveal" && pos >= 0 && (pos < idx || (pos === idx && step >= 3)));
      const own = viewerTeamId === t.id;
      const r = { team_id: t.id, name: t.name, score: t.score, wagered: e.wager !== null && e.wager !== undefined, answered: !!e.answer, judged: !!e.result, max_wager: Math.max(t.score, 0) };
      if (host || own || wagerShown) r.wager = e.wager ?? null;
      if (host || own || revealed) r.answer = e.answer ?? null;
      if (host || judgedShown) { r.result = e.result ?? null; r.delta = e.delta ?? null; }
      return r;
    });
    const out = {
      phase,
      category: q ? q.category : null,
      clue: phase === "fj_category" ? null : (q ? q.clue : null),
      image: phase === "fj_category" || !q || !q.image ? null : "/games/" + this.code + "/clue/" + q.id + "/image",
      answers_closed: phase === "fj_clue" ? this.fjAnswersClosed() : phase !== "fj_category",
      deadline: dl || null,
      remaining_ms: dl ? Math.max(0, dl - now) : null,
      timer_running: !!dl && dl > now && phase === "fj_clue" && this.meta("fj_answers") !== "closed",
      teams: rows,
    };
    if (phase !== "fj_category" && (host || phase === "fj_reveal" || phase === "fj_done")) out.answer = q ? q.answer : null;
    if (phase === "fj_reveal" || phase === "fj_done") {
      out.reveal = { order, index: phase === "fj_done" ? order.length : idx, step: phase === "fj_done" ? 3 : step, team_id: phase === "fj_done" ? null : (order[idx] ?? null), total: order.length };
    }
    if (phase === "fj_done") {
      const sorted = teams.slice().sort((a, b) => b.score - a.score);
      out.standings = sorted;
      out.winners = sorted.length ? sorted.filter(t => t.score === sorted[0].score).map(t => t.name) : [];
    }
    return out;
  }

  // Moderator removes a team. Buzzes and FJ entries cascade away; if it was the active buzzer the next queued
  // team is promoted; control / Daily Double references to it are cleared. Not a ban: the same name can rejoin.
  removeTeam(id) {
    const t = this.db.prepare("SELECT id, name, score FROM teams WHERE game_id=? AND id=?").get(this.id, Number(id));
    if (!t) throw new GameError("team not found in game " + this.code, 404);
    const wasActive = this.activeBuzz()?.team_id === t.id;
    this.db.prepare("DELETE FROM teams WHERE id=?").run(t.id);
    this.db.prepare("DELETE FROM buzzes WHERE game_id=? AND team_id=?").run(this.id, t.id);
    this.db.prepare("DELETE FROM fj_entries WHERE game_id=? AND team_id=?").run(this.id, t.id);
    for (const k of ["control_team_id", "dd_team_id"]) if (Number(this.meta(k)) === t.id) this.setMeta(k, null);
    let next = null;
    if (wasActive && this.currentClueId) {
      next = this.db.prepare("SELECT b.team_id FROM buzzes b WHERE b.clue_id=? AND b.status='queued' ORDER BY b.ts, b.id LIMIT 1").get(this.currentClueId);
      if (next) this.db.prepare("UPDATE buzzes SET status='active' WHERE clue_id=? AND team_id=?").run(this.currentClueId, next.team_id);
    }
    this.changed("team_removed", { team_id: t.id, name: t.name });
    return { game_code: this.code, removed: { team_id: t.id, name: t.name }, promoted_team_id: next ? next.team_id : null, teams: this.teams() };
  }

  // Reset THIS room in place, keeping its own board, title and code (unlike reseed, which reloads a board).
  // Scores -> 0, buzz queue / open clue / DD / FJ state cleared, round 1. Tiles become unplayed except tiles that were
  // pre-marked played at seeding (J! Archive never-aired placeholders). Randomly placed Daily Doubles are re-drawn;
  // pinned ones (daily_double=2, e.g. J! Archive imports) stay. wipeTeams removes the teams (phones go back to join).
  resetGame({ wipeTeams = false } = {}) {
    this.clearLock();
    const db = this.db;
    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM buzzes WHERE game_id=?").run(this.id);
      db.prepare("DELETE FROM fj_entries WHERE game_id=?").run(this.id);
      db.prepare("DELETE FROM score_events WHERE game_id=?").run(this.id);
      if (wipeTeams) db.prepare("DELETE FROM teams WHERE game_id=?").run(this.id);
      else db.prepare("UPDATE teams SET score=0 WHERE game_id=?").run(this.id);
      db.prepare("UPDATE clues SET used=pre_used WHERE category_id IN (SELECT id FROM categories WHERE game_id=?)").run(this.id);
      db.prepare("UPDATE clues SET daily_double=0 WHERE daily_double=1 AND category_id IN (SELECT id FROM categories WHERE game_id=?)").run(this.id);
      assignDailyDoubles(db, this.id);
      const title = this.meta("title"), moved = this.meta("moved_to");
      db.prepare("DELETE FROM game_meta WHERE game_id=?").run(this.id);
      const set = db.prepare("INSERT OR REPLACE INTO game_meta (game_id, key, value) VALUES (?,?,?)");
      if (title) set.run(this.id, "title", title);
      if (moved) set.run(this.id, "moved_to", moved);
      set.run(this.id, "round", "jeopardy");
      set.run(this.id, "seeded", String(Date.now()));
      set.run(this.id, "reset_at", String(Date.now()));
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    this.changed("reset", { wipe_teams: !!wipeTeams });
    return { game_code: this.code, ok: true, wipe_teams: !!wipeTeams, round: this.round, teams: this.teams(), daily_doubles: this.dailyDoubles() };
  }

  // The room's board as board JSON (title, images, pinned Daily Doubles, pre-used placeholders preserved).
  exportBoard() {
    const board = {};
    for (const round of ["jeopardy", "double", "final"]) {
      board[round] = this.db.prepare("SELECT id, name FROM categories WHERE game_id=? AND round=? ORDER BY position").all(this.id, round).map(c => ({
        name: c.name,
        clues: this.db.prepare("SELECT value, clue, answer, image, daily_double, pre_used FROM clues WHERE category_id=? ORDER BY value, id").all(c.id).map(q => {
          const row = [q.value, q.clue, q.answer ?? ""];
          if (q.image) row.push(q.image);
          if (q.daily_double === 2 || q.pre_used) { while (row.length < 4) row.push(null); row.push(q.daily_double === 2); }
          if (q.pre_used) row.push(true);
          return row;
        }),
      }));
    }
    const title = this.meta("title");
    return title ? { name: title, ...board } : board;
  }

  reseed({ wipeTeams = false, seed } = {}) {
    const title = seed?.name || null;
    if (seed) { const { name, ...rounds } = seed; seed = rounds; }
    this.clearLock();
    seedGame(this.db, this.id, seed ? { wipeTeams, seed } : { wipeTeams });
    this.setMeta("title", title);
    this.changed("reseeded");
    return { game_code: this.code, ok: true };
  }

  // ---------- snapshot ----------
  state({ answers = false } = {}) {
    const lockUntil = Number(this.meta("lock_until") || 0);
    const now = Date.now();
    const lastId = this.meta("last_clue_id");
    const last = lastId && !this.currentClueId ? this.clueRow(Number(lastId)) : null;
    return {
      game_code: this.code,
      display_code: (() => { try { return this.db.prepare("SELECT alias FROM game_aliases WHERE game_id=? ORDER BY created_at, alias LIMIT 1").get(this.id)?.alias || this.code; } catch { return this.code; } })(),
      name: this.meta("title"),
      moved_to: this.meta("moved_to"),
      round: this.round,
      round_label: { jeopardy: "Jeopardy!", double: "Double Jeopardy!", final: "Final Jeopardy!" }[this.round],
      board: this.board({ answers }),
      dd: this.ddInfo(false),
      control_team_id: this.controlTeamId(),
      current_clue: this.currentClue({ answers }),
      buzzer: { open: !!this.currentClueId && this.meta("clue_status") === "open", locked: lockUntil > now, lockout_until: lockUntil > now ? lockUntil : null, lockout_ms: LOCKOUT_MS },
      buzz_queue: this.buzzQueue(),
      active_team: this.activeBuzz(),
      teams: this.teams(),
      last_outcome: (() => { try { return JSON.parse(this.meta("last_outcome") || "null"); } catch { return null; } })(),
      last_clue: last ? { category: last.category, value: last.value, clue: last.clue, answer: last.answer, ...(last.image ? { image: "/games/" + this.code + "/clue/" + last.id + "/image" } : {}) } : null,
      server_time: now,
      fj: this.round === "final" ? this.fjPublic(answers) : null,
    };
  }
}
