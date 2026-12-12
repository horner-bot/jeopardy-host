import express from "express";
import http from "node:http";
import path from "node:path";
import { validateBoard } from "./board-validate.js";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import QRCode from "qrcode";
import { openDb } from "./db.js";
import { Games, GameError } from "./game.js";
import { mcpHandler, TOOL_NAMES } from "./mcp.js";
import { importPastGame, fetchPastGame } from "./jarchive.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(__dirname, "..", "public");
const PORT = Number(process.env.PORT || 3000);
const HOST_TOKEN = process.env.HOST_TOKEN || "";      // optional: gates /mcp and acts as a moderator key for every game
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");

const db = openDb();
const games = new Games(db);

const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "6mb" }));

const baseUrl = (req) => PUBLIC_URL || (req.protocol + "://" + req.get("host"));
const bearer = (req) => (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
const modToken = (req) => req.get("x-moderator-token") || req.body?.moderator_token || req.query.moderator_token || bearer(req) || "";

const h = (fn) => async (req, res) => {
  try { res.json(await fn(req, res)); }
  catch (e) { res.status(e instanceof GameError ? e.status : 500).json({ error: e.message }); if (!(e instanceof GameError)) console.error(e); }
};
const room = (req) => games.get(req.params.code);
const modRoom = (req) => { const r = room(req); r.requireModerator(modToken(req)); return r; };

app.get("/healthz", (req, res) => res.json({ ok: true }));

// ---- games ----
const create = h((req) => {
  const g = games.create(); const b = baseUrl(req);
  return { ...g, urls: { join: b + "/join/" + g.code, tv: b + "/tv/" + g.code, moderator: b + "/mod/" + g.code, mcp: b + "/mcp" } };
});
app.post("/game/create", create);
app.post("/games", create);
// Create a game from a custom board (same JSON shape as SEED in src/seed-data.js).
app.post("/api/games", h((req, res) => {
  const v = validateBoard(req.body);
  if (!v.ok) { res.status(400); return { error: "invalid board", errors: v.errors }; }
  const g = games.create({ seed: v.board }); const b = baseUrl(req);
  res.status(201);
  return { ...g, urls: { join: b + "/join/" + g.code, tv: b + "/tv/" + g.code, moderator: b + "/mod/" + g.code, mcp: b + "/mcp" } };
}));
// Pick a past game: import a real aired game from J! Archive (by game id, air date, or random) and create a room.
// Body: {game_id | date: "YYYY-MM-DD" | random: true, dry_run?: true}. dry_run returns the converted board without creating a room.
app.post("/api/games/past", h(async (req, res) => {
  const b = req.body || {};
  if (b.dry_run === true) { const pg = await fetchPastGame(b); return { dry_run: true, name: pg.title, source: { game_id: pg.gameId, show: pg.show, air_date: pg.airDate, cached: pg.cached }, stats: pg.stats, board: pg.board }; }
  const out = await importPastGame(games, b, { publicUrl: baseUrl(req) });
  res.status(201);
  return out;
}));
app.get("/games/:code", h((req) => { const r = room(req); return { game_code: r.code, name: r.meta("title"), round: r.round, teams: r.teams().length }; }));

// ---- team / public ----
app.post("/games/:code/register", h((req) => room(req).registerTeam(req.body?.name ?? req.body?.team)));
app.post("/games/:code/join", h((req) => room(req).registerTeam(req.body?.name ?? req.body?.team)));
app.get("/games/:code/board", h((req) => { const r = room(req); return r.board({ round: req.query.round || undefined, answers: true }); }));
app.post("/games/:code/buzz", h((req) => room(req).buzz({ token: req.body?.token || bearer(req) })));
app.get("/games/:code/buzz/queue", h((req) => { const r = room(req); return { game_code: r.code, clue_id: r.currentClueId, queue: r.buzzQueue() }; }));
app.get("/games/:code/state", h((req) => {
  const r = room(req); const st = r.state({ answers: true }); // friendly-game mode: host view for everyone
  const tok = req.query.token; const t = tok ? r.teamByToken(tok) : null;
  if (t && st.fj && !r.isModerator(modToken(req))) st.fj = r.fjPublic(false, t.id);
  if (req.query.mod === "1") { st.dd = r.ddInfo(true); st.daily_doubles = r.dailyDoubles(); }
  return st;
}));
app.get("/games/:code/me", h((req) => { const t = room(req).teamByToken(req.query.token || bearer(req)); if (!t) throw new GameError("unknown token", 404); return t; }));
// Clue image. Only served once the clue is showing (current), was shown (used), or is the Final clue once revealed.
app.get("/games/:code/clue/:id/image", (req, res) => { try {
  const r = room(req);
  const q = r.clueRow(Number(req.params.id));
  if (!q || !q.image) { return res.status(404).json({ error: "no image" }); }
  const isFinal = q.round === "final";
  const fjShown = isFinal && r.round === "final" && r.fjPhase !== "fj_category";
  const visible = isFinal ? fjShown : ((q.id === r.currentClueId && r.meta("clue_status") !== "dd_splash") || !!q.used);
  if (!visible) { return res.status(404).json({ error: "image not revealed yet" }); }
  res.set("Cache-Control", "no-store");
  const img = q.image;
  if (/^https:\/\//i.test(img)) { res.redirect(302, img); return undefined; }
  const m = /^data:(image\/[a-z+]+);base64,(.*)$/is.exec(img);
  if (!m) { return res.status(404).json({ error: "bad image" }); }
  res.set("Content-Type", m[1]).set("X-Content-Type-Options", "nosniff").set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  res.send(Buffer.from(m[2], "base64"));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.get("/games/:code/qr.svg", async (req, res) => {
  try {
    const r = room(req);
    const svg = await QRCode.toString(baseUrl(req) + "/join/" + r.code, { type: "svg", margin: 1, color: { dark: "#000000", light: "#ffffff" } });
    res.type("image/svg+xml").set("Cache-Control", "public, max-age=3600").send(svg);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ---- moderator (friendly-game mode: no token required; a moderator token is accepted but ignored) ----
app.post("/games/:code/score", h((req) => modRoom(req).score({ team: req.body?.team ?? req.body?.team_id, delta: req.body?.delta })));
app.post("/games/:code/clue/select", h((req) => { const r = modRoom(req); r.selectClue({ category: req.body?.category, value: req.body?.value }); return r.currentClue({ answers: true }); }));
app.post("/games/:code/clue/resolve", h((req) => {
  const b = req.body || {};
  const result = b.result ?? (b.correct === true ? "correct" : b.correct === false ? "incorrect" : undefined);
  return modRoom(req).resolveClue({ result, amount: b.amount, team: b.team ?? b.team_id });
}));
app.post("/games/:code/round/advance", h((req) => modRoom(req).advanceRound()));
// Daily Double: moderator sets responder + wager, then the clue is revealed.
app.post("/games/:code/dd/wager", h((req) => { const b = req.body || {}; return modRoom(req).setDDWager({ team: b.team ?? b.team_id, wager: b.wager }); }));
// Moderator-only view: Daily Double locations (never included in public state / board / WS pushes).
app.get("/games/:code/mod/daily-doubles", h((req) => ({ game_code: room(req).code, daily_doubles: room(req).dailyDoubles() })));
app.post("/games/:code/round/back", h((req) => modRoom(req).backRound()));
app.post("/games/:code/clues/:id/unuse", h((req) => modRoom(req).unuseClue(req.params.id)));
// ---- Final Jeopardy ----
app.get("/games/:code/fj/me", h((req) => {
  const r = room(req); const t = r.teamByToken(req.query.token || bearer(req));
  if (!t) throw new GameError("unknown token", 404);
  const fj = r.round === "final" ? r.fjPublic(false, t.id) : null;
  const mine = fj ? fj.teams.find(x => x.team_id === t.id) : null;
  return { team: r.resolveTeam(t.id), phase: fj ? fj.phase : null, wager: mine ? mine.wager ?? null : null, answer: mine ? mine.answer ?? null : null, max_wager: Math.max(t.score, 0) };
}));
app.post("/games/:code/fj/wager", h((req) => room(req).submitWager({ token: req.body?.token || bearer(req), wager: req.body?.wager })));
app.post("/games/:code/fj/answer", h((req) => room(req).submitAnswer({ token: req.body?.token || bearer(req), answer: req.body?.answer })));
app.post("/games/:code/fj/show_clue", h((req) => modRoom(req).fjShowClue({ seconds: req.body?.seconds })));
app.post("/games/:code/fj/timer", h((req) => modRoom(req).fjTimer({ seconds: req.body?.seconds, extend: !!req.body?.extend })));
app.post("/games/:code/fj/close", h((req) => modRoom(req).fjClose()));
app.post("/games/:code/fj/reveal_next", h((req) => modRoom(req).fjRevealNext()));
app.post("/games/:code/fj/judge", h((req) => { const b = req.body || {}; const result = b.result ?? (b.correct === true ? "correct" : b.correct === false ? "incorrect" : undefined); return modRoom(req).fjJudge({ team: b.team ?? b.team_id, result }); }));

app.post("/games/:code/buzzer", h((req) => modRoom(req).setBuzzer({ open: req.body?.open !== false && req.body?.open !== "false" })));
app.post("/games/:code/reseed", h((req, res) => {
  const body = req.body || {};
  const hasBoard = body && typeof body === "object" && Object.keys(body).some((k) => ["jeopardy", "double", "final", "board"].includes(k));
  let seed;
  if (hasBoard) { const v = validateBoard(body); if (!v.ok) { res.status(400); return { error: "invalid board", errors: v.errors }; } seed = v.board; }
  const r = modRoom(req).reseed({ wipeTeams: !!body.wipe_teams, seed });
  return { ...r, board: seed ? "custom" : "example" };
}));

// ---- MCP (Streamable HTTP, stateless) ----
app.use((err, req, res, next) => {
  if (err && (err.type === "entity.parse.failed" || err.type === "entity.too.large")) return res.status(err.type === "entity.too.large" ? 413 : 400).json({ error: err.type === "entity.too.large" ? "body too large (limit 6mb)" : "invalid JSON body" });
  next(err);
});
const mcpAuth = (req, res, next) => (!HOST_TOKEN || bearer(req) === HOST_TOKEN) ? next() : res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
app.post("/mcp", mcpAuth, (req, res) => mcpHandler(games, { publicUrl: baseUrl(req) })(req, res));
app.all("/mcp", (req, res) => res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server: POST only)" }, id: null }));

// ---- pages ----
const page = (f) => (req, res) => res.sendFile(path.join(PUB, f));
app.get("/join/:code", page("index.html"));
app.get(["/tv", "/tv/:code"], page("tv.html"));
app.get("/mod/:code", page("mod.html"));
app.use(express.static(PUB));

const srv = http.createServer(app);

// ---- WebSocket /ws?game=CODE : per-game {type:"state"} + {type:"event"} pushes ----
const wss = new WebSocketServer({ server: srv, path: "/ws" });
const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
wss.on("connection", (ws, req) => {
  const code = new URL(req.url, "http://x").searchParams.get("game");
  let r;
  try { r = games.get(code); } catch (e) { send(ws, { type: "error", error: e.message }); return ws.close(4404, "unknown game"); }
  ws.gameCode = r.code;
  send(ws, { type: "state", state: r.state() });
  ws.on("message", (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m?.type === "buzz") {
      try { send(ws, { type: "buzz_result", ok: true, buzz: r.buzz({ token: m.token }) }); }
      catch (e) { send(ws, { type: "buzz_result", ok: false, error: e.message }); }
    } else if (m?.type === "ping") send(ws, { type: "pong", t: Date.now() });
  });
});
games.on("change", (evt) => {
  let st = null;
  for (const ws of wss.clients) {
    if (ws.gameCode !== evt.code) continue;
    st ??= games.get(evt.code).state();
    send(ws, { type: "event", event: evt }); send(ws, { type: "state", state: st });
  }
});
setInterval(() => { for (const ws of wss.clients) if (ws.readyState === 1) ws.ping(); }, 25000).unref();

srv.listen(PORT, () => {
  console.log("jeopardy-host listening on :" + PORT + (HOST_TOKEN ? " (/mcp requires HOST_TOKEN)" : ""));
  console.log("MCP tools:", TOOL_NAMES.join(", "));
});
