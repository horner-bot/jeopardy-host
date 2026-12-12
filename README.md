# jeopardy-host

Lean Jeopardy! game server built with **Node 24, Express, `ws`, SQLite (`node:sqlite`, no native deps) and MCP over Streamable HTTP**. Everything runs in one process and one container. Each game is a **room with a short join code** and has its own board, teams, scores, buzz queue and round state.

| Page | What it is |
| --- | --- |
| `/` | Landing page. Players enter a **game code + team name** and tap JOIN to get a full-screen buzz button. Anyone can tap **Start a new game** to create a room and become its moderator. |
| `/join/:code` | The same page with the code already filled in. The moderator and TV screens show this link and a QR code for it (`/games/:code/qr.svg`). |
| `/mod/:code` | Moderator view. Click a tile to open a clue, then use ✔ Correct, ✘ Incorrect or Skip. It also has the buzz queue, score ± buttons, Next round, an **Open TV display** button, and the join QR. It needs the moderator token, which the creating browser keeps in `localStorage`. `/mod/:code#<token>` also works and stores the token. |
| `/tv/:code` | TV board in the classic blue and gold. It has a 6×5 grid with used tiles blanked, the current clue full-screen, the answer shown for 6 s after a clue resolves, a buzz-order ticker, a score strip, the join code and a QR. It updates live over WebSocket. `/tv` asks for a code. |
| `/mcp` | MCP server. The AI host (Grok) uses it to create or moderate games. |

> Every new game is seeded from a **SILLY EXAMPLE** board (placeholder categories) unless you supply your own board. Board content is **data**: send a JSON board to `POST /api/games` and no redeploy is needed. See [Custom boards](#custom-boards-board-content-is-data).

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

## Custom boards (board content is data)

`POST /api/games` takes a JSON board in the same shape as `SEED` in `src/seed-data.js`:

```
{
  "jeopardy": [
    { "name": "Category 1", "clues": [
      [200, "Clue text", "What is the response?"],
      [400, "…", "…"], [600, "…", "…"], [800, "…", "…"], [1000, "…", "…"] ] }
    // … exactly 6 categories
  ],
  "double": [ /* exactly 6 categories, 5 clues each, same shape */ ],
  "final":  [ { "name": "Final category", "clues": [ [0, "Final clue", "Final response"] ] } ]
}
```

Rules (anything else is a `400` listing every problem):
- `jeopardy`, `double` and `final` are all required.
- `jeopardy` and `double` have exactly 6 categories, each with exactly 5 clues.
- `final` has exactly 1 category with exactly 1 clue.
- Each clue is `[value, clue, response]`: `value` is a number, and `clue` and `response` are non-empty strings. Category names are non-empty strings.
- An optional top-level `"name"` (string, up to 120 characters) sets the game title, e.g. `"Ashley's Birthday Roast"`. It is stored with the game, returned as `name` by `GET /games/:code/state`, and shown in the TV header, the moderator header and on the phone join page. It is stripped before the rounds are seeded.
- Other unknown top-level keys are rejected. A wrapper `{"board": {…}}` is also accepted.
- Request bodies may be up to 1 MB.

```sh
U=https://jeopardy-host.os.mieweb.org
# new game from a board file
curl -s -X POST $U/api/games -H 'content-type: application/json' --data @my-board.json
# replace an existing game's board in place (same code`
curl -s -X POST $U/games/ABCD/reseed -H 'content-type: application/json' --data @my-board.json
# back to the example board
curl -s -X POST $U/games/ABCD/reseed
```

`POST /game/create` (and `/games`` with no body still creates a game with the example board. The MCP `create_game` tool takes an optional `board` argument with the same shape.

### Moderator view modes

`/mod/:code` has a mode switch (Controls | Combined | Board focus), saved in `localStorage` as `jeopardy_view`. The default is Combined.
- **Controls**: the original moderator controls.
- **Combined**: the TV board (embedded `/tv/:code?embed=1`, which makes no sound of its own) beside the controls on wide screens, stacked above them on narrow screens.
- **Board focus**: the TV board fills the screen. A compact bar at the bottom has Correct, Incorrect, Skip/close, Open/Close buzzer and the answer. A small bar at the top holds the mode switch, a Panels drawer (join QR, buzz queue, scores) and Tap to reveal answer.
- In Combined and Board focus, tapping an unused tile on the embedded board opens that clue.

The correct answer is hidden behind **Tap to reveal answer** in every mode and is hidden again when the next clue starts. It never appears in the board area.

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
| POST | `/api/games` | board JSON (see below) | anyone. Creates a new game seeded from the supplied board. `201` with `{code, moderator_token, game_id, urls}`; `400 {error:"invalid board", errors:[…]}` if invalid |
| POST | `/games/:code/reseed` | `{"wipe_teams":true}` and/or a board JSON | moderator. Reload the example board, or replace this game board in place with the supplied board (scores reset) |
| POST | `/games/:code/buzzer` | `{"open":true\|false}` | moderator. Open or close the buzzer for the clue in play without resolving it |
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

## Past games (import a real aired show from J! Archive)

Home page → **Past game** → enter a J! Archive game id, pick an air date, or tap **Random game**. The server fetches the
game page from j-archive.com, converts it to the board JSON above, creates a room the same way `POST /api/games` does and
the browser goes straight to `/mod/<CODE>`.

```bash
curl -XPOST $U/api/games/past -H 'content-type: application/json' -d '{"game_id": 7000}'          # showgame.php?game_id=7000
curl -XPOST $U/api/games/past -H 'content-type: application/json' -d '{"date": "2019-05-14"}'      # air date
curl -XPOST $U/api/games/past -H 'content-type: application/json' -d '{"random": true}'            # random regular-season game
curl -XPOST $U/api/games/past -H 'content-type: application/json' -d '{"game_id": 7000, "dry_run": true}'  # just return the converted board
```

Response (201): `{code, name, urls:{join,tv,moderator,mcp}, source:{game_id, show, air_date, url, cached}, stats}`.
MCP tool: `import_past_game {game_id? | date? | random?}`. Errors are plain JSON `{error}` (404 unknown id / no show on that
date, with the nearest air date suggested; 422 board isn't a standard 6x5 + Final; 429/502 J! Archive trouble).

Conversion rules:

- **Values** are set by row: Jeopardy! round $200-$1000, Double Jeopardy! round $400-$2000 (games before Nov 2001 showed
  $100-$500 / $200-$1000, and Daily Double tiles show the wager rather than the row value).
- **Daily Doubles** are the aired ones, pinned (`daily_double: true`, 1 in round 1, 2 in Double Jeopardy).
- **Never-revealed clues** (time ran out): the tile gets the placeholder clue "(This clue was never revealed on the air...)" with
  the response "Moderator's call" and is pre-marked *used* (a board clue row can carry `"used": true`, or a 6th array
  element `true`), so it shows as already played, like on the show. Tap the tile on the mod board to reopen it.
- **Final Jeopardy** response is `Who is ...?` / `What is ...?` (taken from a correct contestant response when there is one, else guessed from the clue).
- **Pictures**: the first picture link in a clue becomes the clue `image` (hotlinked from j-archive.com; many old pictures are
  gone, in which case TV/mod/phones show "(picture unavailable)"). Audio/video clues can't play here, so a note is appended
  and the moderator reads them. Category comments/notes from the show are not imported. HTML is stripped.
- Title: `Jeopardy! Show #8123 (2019-05-14)`.

Fetching is polite: one page per import (date/random lookups also use a cached season list + season page), a descriptive
User-Agent, requests spaced >= 1.5 s, at most 20 per minute. Converted boards and season lists are cached on disk in
`$JARCHIVE_CACHE` (default: `jarchive-cache/` next to `DB_PATH`), so repeat imports make no request at all.
Clues remain the property of Jeopardy Productions: use this for private games, not public ones.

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

## Moderator "Game" menu, reset, play again, aliases, removing teams

- **Game menu** (⚙ Game in the header, or in the board-focus bar): **Reset · keep teams**, **Reset · clear teams**, **Play again in a new room**
  (optional custom code for the new room) and **Custom code for this room**. Every action needs a second tap within 5 s (in-page, no dialogs).
- `POST /games/:code/reset {wipe_teams}` / MCP `reset_game`: resets this room in place, keeping its own board, title and code. Scores go to 0, buzz queue,
  open clue, Daily Double and Final Jeopardy state are cleared, back to round 1. Tiles become unplayed except tiles pre-marked played when the board was
  loaded (J! Archive never-aired placeholders, `pre_used`). Randomly placed Daily Doubles are re-drawn; pinned ones stay. `wipe_teams: true` removes the teams.
- `POST /games/:code/clone {alias?}` / MCP `clone_game`: copies the board (title, images, pinned DDs, placeholders) into a fresh room with no teams.
  The old room is unchanged except its TV shows a "moved to new room" link.
- `POST /games/:code/alias {alias}`, `GET /games/:code/alias` / MCP `set_alias`: adds a custom code (3-12 letters or digits, case-insensitive) that resolves to the
  same room everywhere (pages, QR, API, MCP, websocket). The original code keeps working. Collisions with any code or alias are rejected (409).
  TV/mod show the alias as the code, and join URLs/QR use it. Aliases live in the `game_aliases` table.
- `POST /games/:code/teams/:id/remove` / MCP `remove_team {game_code, team_id}`: removes a team, drops it from the buzz queue (the next queued team is promoted
  if it was the active buzzer) and deletes its Final Jeopardy wager/answer. Not a ban: the phone shows "You were removed from the game" with a Rejoin button.
