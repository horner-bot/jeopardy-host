import { validateBoard } from "./board-validate.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { importPastGame } from "./jarchive.js";

const json = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });
const wrap = (fn) => async (args) => {
  try { return json(await fn(args || {})); }
  catch (e) { return { isError: true, content: [{ type: "text", text: "Error: " + e.message }] }; }
};

export const TOOL_NAMES = ["create_game", "get_board", "select_clue", "buzz", "resolve_clue", "score", "advance_round", "get_state", "register_team", "set_buzzer", "submit_wager", "submit_answer", "fj_show_clue", "fj_timer", "fj_close", "fj_reveal_next", "fj_judge", "round_back", "reopen_clue", "set_dd_wager", "import_past_game", "reset_game", "clone_game", "set_alias", "remove_team"];

// MCP tools wrap the same Games/Room methods the REST layer uses.
export function buildMcpServer(games, { publicUrl } = {}) {
  const server = new McpServer({ name: "jeopardy-host", version: "0.2.0" });
  const game_code = z.string().min(3).max(8).describe("Game join code, e.g. ABCD (case-insensitive)");
  const moderator_token = z.string().describe("Optional. Ignored: friendly-game mode needs no moderator token.");
  const team = z.union([z.string(), z.number()]).describe("Team id, team name, or team token");
  const mod = (code, tok) => { const r = games.get(code); r.requireModerator(tok); return r; };

  server.registerTool("create_game", {
    description: "Create a new game room seeded with the example board. Returns the join code (and a moderator_token, kept only for compatibility: friendly-game mode needs no token).",
    inputSchema: { board: z.record(z.any()).optional().describe("Optional custom board, same JSON shape as SEED: {jeopardy:[{name, clues:[[value, clue, response] x5]}] x6, double:[...6], final:[{name, clues:[[value, clue, response]]}]}. Omit for the example board.") },
  }, wrap(({ board } = {}) => {
    let seed;
    if (board !== undefined) { const v = validateBoard(board); if (!v.ok) throw new Error("invalid board: " + v.errors.join("; ")); seed = v.board; }
    const g = games.create(seed ? { seed } : {});
    const base = publicUrl || "";
    return { ...g, urls: { join: base + "/join/" + g.code, tv: base + "/tv/" + g.code, moderator: base + "/mod/" + g.code } };
  }));

  server.registerTool("import_past_game", {
    description: "Pick a past game: import a real aired Jeopardy! game from J! Archive (j-archive.com) and create a new room from it. Give exactly one of game_id (J! Archive's showgame.php?game_id=N), date (YYYY-MM-DD air date), or random=true. Real Daily Doubles are pinned, values are normalized to $200-$1000 / $400-$2000, and clues never revealed on air become pre-played placeholder tiles. Returns code, urls and the game's title.",
    inputSchema: { game_id: z.number().int().positive().optional().describe("J! Archive game id (the N in showgame.php?game_id=N)"), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Air date YYYY-MM-DD"), random: z.boolean().optional().describe("Pick a random regular-season game") },
  }, wrap(({ game_id, date, random }) => importPastGame(games, { game_id, date, random }, { publicUrl: publicUrl || "" })));

  server.registerTool("reset_game", {
    description: "Moderator: reset THIS room in place, keeping its own board, title and code. Scores go to 0; buzz queue, open clue, Daily Double and Final Jeopardy state are cleared; back to round 1; tiles become unplayed except J! Archive never-aired placeholders. Random Daily Doubles are re-drawn, pinned ones (e.g. J! Archive imports) stay. wipe_teams=false (default) keeps team names; wipe_teams=true removes the teams (their phones go back to join).",
    inputSchema: { game_code, wipe_teams: z.boolean().optional().describe("true = remove all teams; false/omitted = keep teams with scores reset to 0") },
  }, wrap(({ game_code, wipe_teams }) => mod(game_code).resetGame({ wipeTeams: wipe_teams === true })));

  server.registerTool("clone_game", {
    description: "Moderator: play again in a new room. Copies this room's board (title, images, pinned Daily Doubles, placeholders) into a fresh room code with no teams. The old room is untouched except its TV shows a 'moved to new room' link. Returns the new code and URLs.",
    inputSchema: { game_code, alias: z.string().optional().describe("Optional custom code for the new room: 3-12 letters or digits, case-insensitive. Must not collide with an existing code or alias.") },
  }, wrap(({ game_code, alias }) => {
    const r = mod(game_code);
    const v = validateBoard(r.exportBoard());
    if (!v.ok) throw new Error("could not clone this room's board: " + v.errors.join("; "));
    const want = alias === undefined || alias === null ? "" : String(alias).trim().toUpperCase();
    if (want) {
      if (!/^[A-Z0-9]{3,12}$/.test(want)) throw new Error("custom code must be 3-12 letters or digits");
      if (games.db.prepare("SELECT 1 FROM games WHERE code=?").get(want) || games.aliasOwner(want)) throw new Error("custom code " + want + " is already used by another room");
    }
    const g = games.create({ seed: v.board });
    const display = want ? games.setAlias(g.code, want).display_code : g.code;
    r.setMeta("moved_to", display); r.changed("moved", { to: display });
    const base = publicUrl || "";
    return { ...g, display_code: display, from: r.code, name: v.board.name || null, urls: { join: base + "/join/" + display, tv: base + "/tv/" + display, moderator: base + "/mod/" + display } };
  }));

  server.registerTool("set_alias", {
    description: "Give a room a custom code (alias), e.g. ASHLEY for TJSL. The room keeps its original code; both work everywhere (pages, QR, API, MCP, websocket). 3-12 letters or digits, case-insensitive. Rejects collisions with existing codes or aliases.",
    inputSchema: { game_code, alias: z.string().describe("Custom code: 3-12 letters or digits") },
  }, wrap(({ game_code, alias }) => games.setAlias(game_code, alias)));

  server.registerTool("remove_team", {
    description: "Moderator: remove (kick) a team from a room. Drops it from the buzz queue and deletes its Final Jeopardy wager/answer; if it was the active buzzer the next queued team is promoted. Not a ban: the same name can rejoin. The team's phone shows 'You were removed from the game' with a rejoin button.",
    inputSchema: { game_code, team_id: z.number().int().describe("Team id (from get_state teams[].id)") },
  }, wrap(({ game_code, team_id }) => mod(game_code).removeTeam(team_id)));

  server.registerTool("get_board", {
    description: "A game's board for the current (or given) round: categories, values, used flags. With a valid moderator_token it also includes clue text and correct responses.",
    inputSchema: { game_code, moderator_token: moderator_token.optional(), round: z.enum(["jeopardy", "double", "final"]).optional() },
  }, wrap(({ game_code, moderator_token, round }) => { const r = games.get(game_code); return r.board({ round, answers: true, dd: true }); }));

  server.registerTool("select_clue", {
    description: "Moderator: open a clue for buzzing. category = name (case-insensitive, partial ok), id, or 0-based column; value = dollar value (omit both in Final Jeopardy). Returns the clue and its correct response.",
    inputSchema: { game_code, moderator_token: moderator_token.optional(), category: z.union([z.string(), z.number()]).optional(), value: z.number().int().optional() },
  }, wrap(({ game_code, moderator_token, category, value }) => { const r = mod(game_code, moderator_token); r.selectClue({ category, value }); return r.currentClue({ answers: true }); }));

  server.registerTool("buzz", {
    description: "Buzz for a team on the open clue (phones normally do this). Pass the team's token, or a team name/id together with moderator_token. Returns the server-timestamped buzz event.",
    inputSchema: { game_code, team, moderator_token: moderator_token.optional() },
  }, wrap(({ game_code, team, moderator_token }) => {
    const r = games.get(game_code);
    if (r.teamByToken(team)) return r.buzz({ token: team });
    r.requireModerator(moderator_token);
    return r.buzz({ team });
  }));

  server.registerTool("resolve_clue", {
    description: "Moderator: judge the active answer. correct = award value and close the clue; incorrect = deduct value and auto-promote the next team in the buzz queue; skip = close with no score change. Optional amount overrides value (wagers); optional team targets a specific team (Final Jeopardy).",
    inputSchema: { game_code, moderator_token: moderator_token.optional(), result: z.enum(["correct", "incorrect", "skip"]), amount: z.number().int().optional(), team: team.optional() },
  }, wrap(({ game_code, moderator_token, ...a }) => mod(game_code, moderator_token).resolveClue(a)));

  server.registerTool("score", {
    description: "Moderator: adjust a team's score by delta (positive or negative).",
    inputSchema: { game_code, moderator_token: moderator_token.optional(), team, delta: z.number().int() },
  }, wrap(({ game_code, moderator_token, team, delta }) => mod(game_code, moderator_token).score({ team, delta })));

  server.registerTool("advance_round", {
    description: "Moderator: advance Jeopardy -> Double Jeopardy -> Final Jeopardy (closes any clue in play).",
    inputSchema: { game_code, moderator_token: moderator_token.optional() },
  }, wrap(({ game_code, moderator_token }) => mod(game_code, moderator_token).advanceRound()));

  server.registerTool("get_state", {
    description: "Full snapshot of a game: round, board, current clue, buzzer/lockout, buzz queue, active team, scores, and fj (Final Jeopardy phase fj_category/fj_clue/fj_reveal/fj_done, timer, per-team wagered/answered flags). With moderator_token: moderator_token.optional(), includes clue text, correct responses, and hidden FJ wagers/answers.",
    inputSchema: { game_code, moderator_token: moderator_token.optional() },
  }, wrap(({ game_code, moderator_token }) => { const r = games.get(game_code); const st = r.state({ answers: true }); st.dd = r.ddInfo(true); st.daily_doubles = r.dailyDoubles(); return st; }));

  server.registerTool("register_team", {
    description: "Join a game as a team. Returns team_id and the team's session token.",
    inputSchema: { game_code, name: z.string().min(1).max(40) },
  }, wrap(({ game_code, name }) => games.get(game_code).registerTeam(name)));


  const team_token = z.string().describe("The team's session token (from register_team)");
  server.registerTool("submit_wager", {
    description: "Final Jeopardy: submit/replace a team's wager during fj_category. Capped at 0..max(score,0); teams at $0 or below wager 0.",
    inputSchema: { game_code, token: team_token, wager: z.number().int().min(0) },
  }, wrap(({ game_code, token, wager }) => games.get(game_code).submitWager({ token, wager })));
  server.registerTool("submit_answer", {
    description: "Final Jeopardy: submit/replace a team's written answer during fj_clue until answers close.",
    inputSchema: { game_code, token: team_token, answer: z.string().min(1).max(300) },
  }, wrap(({ game_code, token, answer }) => games.get(game_code).submitAnswer({ token, answer })));
  server.registerTool("fj_show_clue", {
    description: "Moderator, Final Jeopardy: lock wagers and show the clue (fj_clue). Starts a countdown (default 30 s; seconds: 0 = no timer).",
    inputSchema: { game_code, moderator_token: moderator_token.optional(), seconds: z.number().int().min(0).optional() },
  }, wrap(({ game_code, moderator_token, seconds }) => mod(game_code, moderator_token).fjShowClue({ seconds })));
  server.registerTool("fj_timer", {
    description: "Moderator, Final Jeopardy: (re)start the answer countdown (default 30 s) or, with extend=true, add seconds (default 10) and reopen answers.",
    inputSchema: { game_code, moderator_token: moderator_token.optional(), seconds: z.number().int().min(1).optional(), extend: z.boolean().optional() },
  }, wrap(({ game_code, moderator_token, seconds, extend }) => mod(game_code, moderator_token).fjTimer({ seconds, extend })));
  server.registerTool("fj_close", {
    description: "Moderator, Final Jeopardy: close answers and begin the reveal (fj_reveal), lowest score first.",
    inputSchema: { game_code, moderator_token: moderator_token.optional() },
  }, wrap(({ game_code, moderator_token }) => mod(game_code, moderator_token).fjClose()));
  server.registerTool("fj_reveal_next", {
    description: "Moderator, Final Jeopardy reveal: next step for the current team (answer -> wager -> [judge] -> new score), then the next team; after the last team shows final standings.",
    inputSchema: { game_code, moderator_token: moderator_token.optional() },
  }, wrap(({ game_code, moderator_token }) => mod(game_code, moderator_token).fjRevealNext()));
  server.registerTool("fj_judge", {
    description: "Moderator, Final Jeopardy: mark a team correct/incorrect; applies +/- that team's wager. team defaults to the team currently being revealed.",
    inputSchema: { game_code, moderator_token: moderator_token.optional(), result: z.enum(["correct", "incorrect"]), team: team.optional() },
  }, wrap(({ game_code, moderator_token, result, team }) => mod(game_code, moderator_token).fjJudge({ team, result })));

  server.registerTool("set_buzzer", {
    description: "Moderator: open or close the buzzer for the clue in play without resolving it.",
    inputSchema: { game_code, open: z.boolean() },
  }, wrap(({ game_code, open }) => mod(game_code).setBuzzer({ open })));

  server.registerTool("round_back", {
    description: "Moderator: go back one round (final -> double -> jeopardy). Scores and used flags are untouched; an open clue is closed without scoring. Leaving Final keeps FJ wagers/answers but resets the FJ phase.",
    inputSchema: { game_code },
  }, wrap(({ game_code }) => mod(game_code).backRound()));

  server.registerTool("reopen_clue", {
    description: "Moderator: mark a played or skipped clue unused again so it can be selected. No score change.",
    inputSchema: { game_code, clue_id: z.number().int() },
  }, wrap(({ game_code, clue_id }) => mod(game_code).unuseClue(clue_id)));

  server.registerTool("set_dd_wager", {
    description: "Moderator: for the Daily Double in play, set the responding team (optional; defaults to the team in control / previously chosen) and the wager (whole dollars, min $5, max = max(team score, round top value)). Reveals the DD clue. Then resolve_clue correct/incorrect applies +/- the wager to that team only; skip = no change.",
    inputSchema: { game_code, wager: z.number().int(), team: z.union([z.string(), z.number()]).optional() },
  }, wrap(({ game_code, wager, team }) => mod(game_code).setDDWager({ team, wager })));

  return server;
}

// Stateless Streamable HTTP handler (new server+transport per request).
export function mcpHandler(games, opts) {
  return async (req, res) => {
    try {
      const server = buildMcpServer(games, opts);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error("mcp error", e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  };
}
