// End-to-end smoke test: boots the server on a temp DB, creates a game, and exercises
// join -> select -> buzz x3 (800ms lockout) -> resolve incorrect (auto-promotion) -> correct,
// moderator-token enforcement, per-game isolation, rounds, and the MCP tool list.
import { spawn } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import assert from "node:assert/strict";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jeop-"));
const PORT = 3900 + Math.floor(Math.random() * 90);
const base = "http://127.0.0.1:" + PORT;
const env = { ...process.env, PORT: String(PORT), DB_PATH: path.join(dir, "t.db") }; delete env.HOST_TOKEN;
const proc = spawn(process.execPath, ["src/server.js"], { env, stdio: "inherit" });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const j = async (method, p, body, headers = {}) => { const r = await fetch(base + p, { method, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
const mcp = async (id, method, params) => (await j("POST", "/mcp", { jsonrpc: "2.0", id, method, params })).body;
const tool = async (name, args) => { const r = await mcp(9, "tools/call", { name, arguments: args }); if (r.result.isError) throw new Error(r.result.content[0].text); return JSON.parse(r.result.content[0].text); };

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(base + "/healthz")).ok) break; } catch {} await sleep(100); }
  const g = (await j("POST", "/game/create")).body;
  assert.match(g.code, /^[A-Z]{4}$/); assert.ok(g.moderator_token);
  const C = "/games/" + g.code, M = { "x-moderator-token": g.moderator_token };
  const g2 = (await j("POST", "/game/create")).body; assert.notEqual(g2.code, g.code);

  const b = (await j("GET", C + "/board")).body;
  assert.equal(b.categories.length, 6); assert.deepEqual(b.categories[0].clues.map(c => c.value), [200,400,600,800,1000]);
  assert.ok(b.categories[0].clues[0].clue, "friendly-game mode: clue text visible without token");
  assert.ok((await j("GET", C + "/board", null, M)).body.categories[0].clues[0].answer, "moderator sees answers");

  const t1 = (await j("POST", C + "/register", { name: "Team One" })).body;
  const t2 = (await j("POST", C + "/register", { name: "Team Two" })).body;
  const t3 = (await j("POST", C + "/register", { name: "Team Three" })).body;
  assert.ok(t1.token && t1.team_id);
  assert.equal((await j("POST", C + "/register", { name: "team one" })).status, 409);
  assert.equal((await j("POST", "/games/" + g2.code + "/register", { name: "Team One" })).status, 200, "same name ok in another game");
  assert.equal((await j("POST", "/games/" + g2.code + "/buzz", { token: t1.token })).status, 401, "token scoped to its game");
  assert.equal((await j("POST", "/games/ZZZZZ/register", { name: "x" })).status, 404);

  assert.equal((await j("POST", C + "/buzz", { token: t1.token })).status, 409, "no buzz without open clue");
  assert.equal((await j("POST", C + "/clue/select", { category: "Things That Are Wet", value: 400 })).status, 200, "friendly-game mode: no moderator token needed");
  assert.equal((await j("POST", C + "/clue/resolve", { result: "skip" })).status, 200, "resolve without token");
  const sel = await j("POST", C + "/clue/select", { category: "Things That Are Wet", value: 200 }, M);
  assert.equal(sel.status, 200); assert.equal(sel.body.clue, "A duck's preferred seating");

  const bz1 = (await j("POST", C + "/buzz", { token: t1.token })).body;
  const bz2 = (await j("POST", C + "/buzz", { token: t2.token })).body;
  assert.equal(bz1.position, 1); assert.equal(bz1.status, "active"); assert.ok(bz1.first);
  assert.equal(bz2.position, 2); assert.equal(bz2.status, "queued"); assert.ok(bz2.in_lockout, "second buzz inside 800ms lockout");
  assert.equal((await j("POST", C + "/buzz", { token: t1.token })).status, 409, "one buzz per team");
  await sleep(900);
  const bz3 = (await j("POST", C + "/buzz", { token: t3.token })).body;
  assert.equal(bz3.position, 3); assert.equal(bz3.in_lockout, false, "lockout reopened");
  assert.deepEqual((await j("GET", C + "/buzz/queue")).body.queue.map(x => x.team), ["Team One", "Team Two", "Team Three"]);

  const r1 = (await j("POST", C + "/clue/resolve", { result: "incorrect" }, M)).body;
  assert.equal(r1.delta, -200); assert.equal(r1.next.team, "Team Two", "team 2 auto-promoted");
  const r2 = (await j("POST", C + "/clue/resolve", { result: "correct" }, M)).body;
  assert.equal(r2.team, "Team Two"); assert.equal(r2.clue_closed, true);
  const st = (await j("GET", C + "/state")).body;
  assert.equal(st.teams.find(t => t.name === "Team One").score, -200);
  assert.equal(st.teams.find(t => t.name === "Team Two").score, 200);
  assert.equal(st.board.categories[0].clues[0].used, true);
  assert.equal((await j("GET", "/games/" + g2.code + "/state")).body.board.categories[0].clues[0].used, false, "games isolated");
  assert.equal((await j("POST", C + "/clue/select", { category: 0, value: 200 }, M)).status, 409, "used clue");
  assert.equal((await j("POST", C + "/score", { team: "Team Three", delta: 50 }, M)).body.score, 50);
  assert.equal((await j("POST", C + "/round/advance", {}, M)).body.round, "double");
  const dj = (await j("GET", C + "/board")).body; assert.equal(dj.categories.length, 6); assert.equal(dj.categories[0].clues[4].value, 2000);
  assert.equal((await j("POST", C + "/round/advance", {}, { authorization: "Bearer " + g.moderator_token })).body.round, "final");
  assert.equal((await j("POST", C + "/clue/select", {}, M)).body.category, "Regret");
  for (const p of ["/", "/tv", "/tv/" + g.code, "/join/" + g.code, "/mod/" + g.code, C + "/qr.svg"]) assert.equal((await fetch(base + p)).status, 200, p);

  // MCP
  const init = await mcp(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
  assert.ok(init.result.serverInfo);
  const names = (await mcp(2, "tools/list", {})).result.tools.map(t => t.name).sort();
  for (const n of ["reset_game","clone_game","set_alias","import_past_game"]) assert.ok(names.includes(n), "tool " + n);
  assert.equal(names.length, 25);
  const mg = await tool("create_game", {});
  const mt = await tool("register_team", { game_code: mg.code, name: "Bots" });
  await assert.rejects(tool("select_clue", { game_code: mg.code, moderator_token: "nope", category: "Dad Jokes" }));
  const mc = await tool("select_clue", { game_code: mg.code, moderator_token: mg.moderator_token, category: "doug", value: 1000 });
  if (mc.daily_double && !mc.answer) { const dd = await j("POST", "/games/" + mg.code + "/dd/wager", { team: mt.team_id, wager: 100 }); Object.assign(mc, { answer: dd.body.clue?.answer ?? (await j("GET", "/games/" + mg.code + "/state")).body.current_clue?.answer }); }
  assert.equal(mc.answer, "What is a Tuesday instrument?");
  assert.equal((await tool("buzz", { game_code: mg.code, team: mt.token })).status, "active");
  assert.equal((await tool("resolve_clue", { game_code: mg.code, moderator_token: mg.moderator_token, result: "correct" })).delta, 1000);
  assert.equal((await tool("get_state", { game_code: mg.code })).teams[0].score, 1000);
  console.log("SMOKE OK (game " + g.code + ") — MCP tools:", names.join(", "));
} catch (e) { console.error("SMOKE FAILED:", e); process.exitCode = 1; }
finally { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
