# jeopardy-host

Lean Jeopardy! game server built with **Node 24, Express, `ws`, SQLite (`node:sqlite`, no native deps) and MCP over Streamable HTTP**. Everything runs in one process and one container. Each game is a **room with a short join code** and has its own board, teams, scores, buzz queue and round state.

| Page | What it is |
| --- | --- |
| `/` | Landing page. Players enter a **game code + team name** and tap JOIN to get a full-screen buzz button. Anyone can tap **Start a new game** to create a room and become its moderator. |
| `/join/:code` | The same page with the code already filled in. The moderator and TV screens show this link and a QR code for it (`/games/:code/qr.svg`). |
| `/mod/:code` | Moderator view. Click a tile to open a clue, then use ✔ Correct, ✘ Incorrect or Skip. It also has the buzz queue, score ± buttons, Next round, an **Open TV display** button, and the join QR. It needs the moderator token, which the creating browser keeps in `localStorage`. `/mod/:code#<token>` also works and stores the token. |
| `/tv/:code` | TV board in the classic blue and gold. It has a 6×5 grid with used tiles blanked, the current clue full-screen, the answer shown for 6 s after a clue resolves, a buzz-order ticker, a score strip, the join code and a QR. It updates live over WebSocket. `/tv` asks for a code. |
| `/mcp` | MCP server. The AI host (Grok) uses it to create or moderate games. |

> Every new game is seeded from a **SILLY EXAMPLE** board (placeholder categories). Edit `src/seed-data.js` to change it.

Deployed (main): https://mieweb-jeopardy-host-main.os.mieweb.org

## Run locally
```sh
npm ci
npm start      # http://localhost:3000
npm test       # end-to-end smoke test on a temp DB
```

### Env vars
| Var | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP + WebSocket + MCP |
| `DB_PATH` | `./data/jeopardy.db` (container: `/var/lib/jeopardy-host/jeopardy.db`) | SQLite file |
| `HOST_TOKEN` | _(unset)_ | Optional. If set, `/mcp` requires `Authorization: Bearer <HOST_TOKEN>`, and the value also works as a moderator token for **every** game (an admin key). |
| `PUBLIC_URL` | _(derived from request)_ | Base URL used in join links and QR codes |
| `LOCKOUT_MS` | `800` | Buzz lockout window after the first buzz |
| `GAME_CODE_LENGTH` | `4` | Join code length (letters A–Z without I and O) |

## REST API

Moderator endpoints need that game's moderator token, sent as `x-moderator-token: <token>`, `Authorization: Bearer <token>`, or `"moderator_token"` in the body.

| Method | Path | Body | Who |
| --- | --- | --- | --- |
| POST | `/game/create` (alias `/games`) | | anyone. Returns `{code, moderator_token, game_id, urls:{join,tv,moderator,mcp}}` |
| GET | `/games/:code` | | Does the game exist? Returns round and team count |
| POST | `/games/:code/register` (alias `/join`) | `{"name":"Team"}` | Returns `{game_code, team_id, name, token}`. Names are unique per game. |
| GET | `/games/:code/board` | | Current round (`?round=double`). Clue text and answers are included only for the moderator. |
| POST | `/games/:code/buzz` | `{"token":"…"}` | team. Returns the server-timestamped event `{buzz_id, clue_id, team, ts, at, position, status, first, in_lockout, lockout_until}` |
| GET | `/games/:code/buzz/queue` | | Arrival-ordered queue (`active` / `queued` / `wrong` / `correct`) |
| GET | `/games/:code/state` | | Full snapshot. Answers are included only for the moderator. |
| POST | `/games/:code/clue/select` | `{"category":"Dad Jokes","value":400}` | moderator. Category = name (case-insensitive, partial ok), id, or 0-based column. Final Jeopardy: `{}` |
| POST | `/games/:code/clue/resolve` | `{"result":"correct"\|"incorrect"\|"skip"}` | moderator. correct: +value and the clue closes. incorrect: −value and the **next team in the queue is auto-promoted**. Optional `amount` (wagers) and `team` (Final Jeopardy). |
| POST | `/games/:code/score` | `{"team":"Team"\|id,"delta":-200}` | moderator |
| POST | `/games/:code/round/advance` | | moderator. jeopardy → double → final |
| POST | `/games/:code/reseed` | `{"wipe_teams":true}` | moderator. Reload the example board |
| GET | `/games/:code/qr.svg` | | QR code for `/join/:code` |
| GET | `/healthz` | | liveness |

**WebSocket** `/ws?game=CODE` is scoped to one game. The server pushes `{"type":"state","state":…}` on connect and after each change, plus `{"type":"event","event":{kind,…}}`. Phones may also send `{"type":"buzz","token":"…"}`. An unknown code gets close code 4404.

### Buzz rules
- Buzzes are accepted only while a clue is open. Each team gets one buzz per clue, and a team that answered wrong can't buzz again on that clue.
- The first valid buzz becomes the **active** answerer and starts an 800 ms lockout. Buzzes during the lockout are buffered (`in_lockout: true`). After the lockout the buzzer reopens, and every buzz joins one queue ordered by server timestamp.
- `resolve incorrect` promotes the next queued team. If the queue runs out, the clue stays open for teams that haven't buzzed.

### Quick test (curl)
```sh
U=https://mieweb-jeopardy-host-main.os.mieweb.org
# create a game (prints code + moderator token)
curl -s -XPOST $U/game/create
CODE=ABCD; MOD=<moderator_token>
# join a test team
curl -s -XPOST $U/games/$CODE/register -H 'content-type: application/json' -d '{"name":"Test Team"}'
TOKEN=<token>
# open a clue (moderator), buzz, check queue
curl -s -XPOST $U/games/$CODE/clue/select -H "x-moderator-token: $MOD" -H 'content-type: application/json' -d '{"category":"Things That Are Wet","value":200}'
curl -s -XPOST $U/games/$CODE/buzz -H 'content-type: application/json' -d "{\"token\":\"$TOKEN\"}"
curl -s $U/games/$CODE/buzz/queue
```

## MCP

Stateless Streamable HTTP at `POST https://mieweb-jeopardy-host-main.os.mieweb.org/mcp`. Add `Authorization: Bearer $HOST_TOKEN` if `HOST_TOKEN` is set. The tools wrap the same `Room` methods as REST, and every game tool takes `game_code`:

| Tool | Args |
| --- | --- |
| `create_game` | — (returns `code`, `moderator_token` and urls; the caller becomes moderator) |
| `register_team` | `game_code, name` |
| `get_board` | `game_code, moderator_token?, round?` (answers only with the token) |
| `get_state` | `game_code, moderator_token?` |
| `select_clue` | `game_code, moderator_token, category, value`. Returns the clue and its answer. |
| `buzz` | `game_code, team` (a team token, or a name/id plus `moderator_token`) |
| `resolve_clue` | `game_code, moderator_token, result, amount?, team?` |
| `score` | `game_code, moderator_token, team, delta` |
| `advance_round` | `game_code, moderator_token` |

The Grok host can create its own game, or moderate a game started from the web UI if it is given that game's moderator token (the browser keeps it in `localStorage["jeopardy_mod_<CODE>"]`).

## Reset / reseed
```sh
npm run reseed -- ABCD               # reload one game's board, zero scores, keep teams
npm run reseed -- ABCD --wipe-teams
npm run reseed -- --all              # every game
npm run reseed -- --delete-all       # drop all games
# running server: curl -XPOST $U/games/$CODE/reseed -H "x-moderator-token: $MOD"
```
Each game is seeded once when it is created.

## Deploy (MIE Opensource cluster, os.mieweb.org)

`.github/workflows/deploy.yml` runs on push to `main` and on manual dispatch. It runs the tests, builds the image (base `ghcr.io/mieweb/opensource-server/nodejs`, systemd unit `deploy/jeopardy-host.service`), pushes `ghcr.io/mieweb/jeopardy-host:sha-<sha>` and `:latest`, then uses [Launchpad](https://github.com/mieweb/launchpad) to create the container `mieweb-jeopardy-host-main` (→ https://mieweb-jeopardy-host-main.os.mieweb.org).

One-time setup:
1. Repository secrets `LAUNCHPAD_API_KEY` (create one at https://manager.os.mieweb.org → API Keys) and `LAUNCHPAD_API_URL` = `https://manager.os.mieweb.org`.
2. Make the GHCR package `ghcr.io/mieweb/jeopardy-host` **public**, because Launchpad pulls anonymously.
3. Optional: set `HOST_TOKEN` as a container environment variable in Manager.

Launchpad recreates the container on each deploy, so SQLite game data resets when you redeploy.
