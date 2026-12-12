import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const json = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });
const wrap = (fn) => async (args) => {
  try { return json(await fn(args || {})); }
  catch (e) { return { isError: true, content: [{ type: "text", text: "Error: " + e.message }] }; }
};

export const TOOL_NAMES = ["create_game", "get_board", "select_clue", "buzz", "resolve_clue", "score", "advance_round", "get_state", "register_team"];

// MCP tools wrap the same Games/Room methods the REST layer uses.
export function buildMcpServer(games, { publicUrl } = {}) {
  const server = new McpServer({ name: "jeopardy-host", version: "0.2.0" });
  const game_code = z.string().min(3).max(8).describe("Game join code, e.g. ABCD (case-insensitive)");
  const moderator_token = z.string().describe("Moderator token returned by create_game");
  const team = z.union([z.string(), z.number()]).describe("Team id, team name, or team token");
  const mod = (code, tok) => { const r = games.get(code); r.requireModerator(tok); return r; };

  server.registerTool("create_game", {
    description: "Create a new game room seeded with the example board. Returns the join code and the moderator token (keep it; it is required for select/resolve/score/advance). The caller becomes the moderator.",
    inputSchema: {},
  }, wrap(() => {
    const g = games.create();
    const base = publicUrl || "";
    return { ...g, urls: { join: base + "/join/" + g.code, tv: base + "/tv/" + g.code, moderator: base + "/mod/" + g.code + "#" + g.moderator_token } };
  }));

  server.registerTool("get_board", {
    description: "A game's board for the current (or given) round: categories, values, used flags. With a valid moderator_token it also includes clue text and correct responses.",
    inputSchema: { game_code, moderator_token: moderator_token.optional(), round: z.enum(["jeopardy", "double", "final"]).optional() },
  }, wrap(({ game_code, moderator_token, round }) => { const r = games.get(game_code); return r.board({ round, answers: r.isModerator(moderator_token) }); }));

  server.registerTool("select_clue", {
    description: "Moderator: open a clue for buzzing. category = name (case-insensitive, partial ok), id, or 0-based column; value = dollar value (omit both in Final Jeopardy). Returns the clue and its correct response.",
    inputSchema: { game_code, moderator_token, category: z.union([z.string(), z.number()]).optional(), value: z.number().int().optional() },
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
    inputSchema: { game_code, moderator_token, result: z.enum(["correct", "incorrect", "skip"]), amount: z.number().int().optional(), team: team.optional() },
  }, wrap(({ game_code, moderator_token, ...a }) => mod(game_code, moderator_token).resolveClue(a)));

  server.registerTool("score", {
    description: "Moderator: adjust a team's score by delta (positive or negative).",
    inputSchema: { game_code, moderator_token, team, delta: z.number().int() },
  }, wrap(({ game_code, moderator_token, team, delta }) => mod(game_code, moderator_token).score({ team, delta })));

  server.registerTool("advance_round", {
    description: "Moderator: advance Jeopardy -> Double Jeopardy -> Final Jeopardy (closes any clue in play).",
    inputSchema: { game_code, moderator_token },
  }, wrap(({ game_code, moderator_token }) => mod(game_code, moderator_token).advanceRound()));

  server.registerTool("get_state", {
    description: "Full snapshot of a game: round, board, current clue, buzzer/lockout, buzz queue, active team, scores. With moderator_token, includes clue text and correct responses.",
    inputSchema: { game_code, moderator_token: moderator_token.optional() },
  }, wrap(({ game_code, moderator_token }) => { const r = games.get(game_code); return r.state({ answers: r.isModerator(moderator_token) }); }));

  server.registerTool("register_team", {
    description: "Join a game as a team. Returns team_id and the team's session token.",
    inputSchema: { game_code, name: z.string().min(1).max(40) },
  }, wrap(({ game_code, name }) => games.get(game_code).registerTeam(name)));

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
