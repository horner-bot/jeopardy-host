// J! Archive importer: "pick a past game".
// Fetches ONE game page from https://j-archive.com (plus, for date / random lookups, a cached season list and
// season page), converts it to this app's board JSON and creates a room through the same path as POST /api/games.
//
// Conversion rules (documented in README "Past games"):
//  * values are normalized by ROW: Jeopardy! round $200..$1000, Double Jeopardy! round $400..$2000
//    (J! Archive shows $100..$500 / $200..$1000 for games before Nov 2001; Daily Double tiles show the wager, not the row value)
//  * aired Daily Doubles are pinned (daily_double: true) so the DD flow triggers on exactly those tiles
//  * clues that were never revealed on air (time ran out) get a placeholder clue + response and are pre-marked
//    "used" so the tile shows as already played on the board (the moderator can still tap it to reopen)
//  * HTML is stripped from clues/responses; the first picture link in a clue becomes the clue image (hotlinked from
//    j-archive.com); audio/video links can't be played, so the clue text gets a short note
//  * Final Jeopardy response is turned into "Who is ...?" / "What is ...?"
import fs from "node:fs";
import path from "node:path";
import { GameError } from "./game.js";
import { validateBoard } from "./board-validate.js";

const BASE = "https://j-archive.com";
const UA = "JeopardyHostBot/1.0 (private party game; one page per import, cached; +https://jeopardy-host.os.mieweb.org)";
const PARSER_VERSION = 1;
const MIN_GAP_MS = 1500;        // never hit j-archive more than once per 1.5 s
const MAX_FETCHES_PER_MIN = 20; // hard ceiling on outbound requests
const MAX_BYTES = 3 * 1024 * 1024;

export const PLACEHOLDER_CLUE = "(This clue was never revealed on the air. Moderator's call: make one up, or skip it.)";
export const PLACEHOLDER_RESPONSE = "Moderator's call";

// ---------- text helpers ----------
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  eacute: "é", egrave: "è", ecirc: "ê", euml: "ë", aacute: "á", agrave: "à", acirc: "â", auml: "ä", aring: "å", atilde: "ã", iacute: "í", igrave: "ì", icirc: "î", iuml: "ï",
  oacute: "ó", ograve: "ò", ocirc: "ô", ouml: "ö", otilde: "õ", oslash: "ø", uacute: "ú", ugrave: "ù", ucirc: "û", uuml: "ü", ccedil: "ç", ntilde: "ñ", szlig: "ß",
  Eacute: "É", Egrave: "È", Aacute: "Á", Agrave: "À", Ccedil: "Ç", Ntilde: "Ñ", Ouml: "Ö", Uuml: "Ü", Auml: "Ä", Oacute: "Ó", Iacute: "Í", Uacute: "Ú", Aring: "Å", Oslash: "Ø",
  deg: "°", frac12: "½", frac14: "¼", frac34: "¾", times: "×", divide: "÷", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", yen: "¥", cent: "¢", sect: "§", para: "¶",
  middot: "·", bull: "•", laquo: "«", raquo: "»", iexcl: "¡", iquest: "¿", plusmn: "±", micro: "µ", sup2: "²", sup3: "³", shy: "" };
export function decodeEntities(s) {
  return s.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([A-Za-z][A-Za-z0-9]*));/g, (m, dec, hex, name) => {
    try {
      if (dec) return String.fromCodePoint(Number(dec));
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
    } catch { return m; }
    return Object.prototype.hasOwnProperty.call(NAMED, name) ? NAMED[name] : m;
  });
}
export function cleanText(html) {
  let s = String(html ?? "");
  s = s.replace(/<br\s*\/?>/gi, " ").replace(/<\/(p|div|tr|li)>/gi, " ").replace(/<[^>]*>/g, "");
  s = decodeEntities(s);
  return s.replace(/[\u00a0\u2007\u202f]/g, " ").replace(/\s+/g, " ").trim();
}
const IMG_RE = /\.(jpe?g|png|gif|webp)(\?[^"'\s]*)?$/i;
const MEDIA_RE = /\.(mp3|mp4|wav|wmv|avi|mov|m4a|ogg|mpg|mpeg|flv|swf|webm)(\?[^"'\s]*)?$/i;
function mediaOf(html) {
  let image = null, other = false;
  for (const m of String(html).matchAll(/<a\s[^>]*href\s*=\s*"([^"]+)"/gi)) {
    let u = decodeEntities(m[1]).trim();
    if (/^http:\/\//i.test(u)) u = "https://" + u.slice(7);
    if (u.startsWith("//")) u = "https:" + u;
    if (!/^https:\/\//i.test(u)) continue;
    if (IMG_RE.test(u) && !image && u.length <= 2000) image = u;
    else if (MEDIA_RE.test(u)) other = true;
  }
  return { image, other };
}

// ---------- parser ----------
const bad = (msg, status = 422) => new GameError(msg, status);

function section(html, startId, endIds) {
  const i = html.indexOf('id="' + startId + '"');
  if (i < 0) return null;
  let end = html.length;
  for (const e of endIds) { const j = html.indexOf('id="' + e + '"', i + 10); if (j >= 0 && j < end) end = j; }
  return html.slice(i, end);
}

function parseRound(roundHtml, label, valueStep) {
  if (!roundHtml) throw bad("This game has no " + label + " round on J! Archive (it may be incomplete).");
  const firstClue = roundHtml.indexOf('<td class="clue">');
  if (firstClue < 0) throw bad("No clues found in the " + label + " round.");
  const names = [...roundHtml.slice(0, firstClue).matchAll(/class="category_name"[^>]*>([\s\S]*?)<\/td>/g)].map(m => cleanText(m[1]));
  if (names.length !== 6 || names.some(n => !n)) throw bad("The " + label + " round doesn't have the standard 6 categories (found " + names.length + ").");
  const cells = roundHtml.slice(firstClue).split('<td class="clue">').slice(1);
  if (cells.length !== 30) throw bad("The " + label + " round doesn't have the standard 6x5 board (found " + cells.length + " cells).");
  const grid = Array.from({ length: 6 }, () => Array(5).fill(null));
  let unrevealed = 0, dd = 0;
  cells.forEach((seg, idx) => {
    let col = idx % 6, row = Math.floor(idx / 6);
    const idm = /<td id="clue_(?:J|DJ)_(\d+)_(\d+)" class="clue_text">/.exec(seg);
    if (idm) { col = Number(idm[1]) - 1; row = Number(idm[2]) - 1; }
    if (col < 0 || col > 5 || row < 0 || row > 4 || grid[col][row]) throw bad("Unexpected clue position in the " + label + " round.");
    const value = valueStep * (row + 1);
    const textm = /<td id="clue_(?:J|DJ)_\d+_\d+" class="clue_text">([\s\S]*?)<\/td>/.exec(seg);
    const respm = /<em class="correct_response">([\s\S]*?)<\/em>/.exec(seg);
    const clue = textm ? cleanText(textm[1]) : "";
    const response = respm ? cleanText(respm[1]) : "";
    const isDD = /clue_value_daily_double/.test(seg);
    if (!clue || !response) {
      unrevealed++;
      grid[col][row] = { value, clue: PLACEHOLDER_CLUE, response: PLACEHOLDER_RESPONSE, used: true };
      return;
    }
    const media = textm ? mediaOf(textm[1]) : { image: null, other: false };
    const o = { value, clue: media.other ? clue + " [audio/video clue: the media can't play here, moderator reads it]" : clue, response };
    if (media.image) o.image = media.image;
    if (isDD) { o.daily_double = true; dd++; }
    grid[col][row] = o;
  });
  const categories = names.map((name, c) => ({ name, clues: grid[c] }));
  if (categories.some(c => c.clues.some(x => !x))) throw bad("Incomplete " + label + " board.");
  return { categories, unrevealed, dd };
}

function finalPrefix(seg, clue) {
  // Prefer the interrogative a contestant who was right used ("Who is Dylan Thomas?"), else guess from the clue.
  for (const m of seg.matchAll(/<td class="right">[^<]*<\/td><td[^>]*>([^<]*)<\/td>/g)) {
    const p = /^\s*(who|what|where|when)\s+(is|are|was|were)\b/i.exec(decodeEntities(m[1]));
    if (p) return p[1][0].toUpperCase() + p[1].slice(1).toLowerCase() + " " + p[2].toLowerCase();
  }
  const PERSON = /^(man|men|woman|women|person|people|poet|poets|author|authors|writer|writers|president|presidents|actor|actors|actress|actresses|composer|composers|artist|artists|singer|singers|general|king|queen|emperor|senator|inventor|painter|playwright|novelist|explorer|scientist|philosopher|leader|athlete|player|director|comedian|ruler|couple|duo|brothers|sisters|group|band|team|physician|doctor|first|former|british|american|french|german|italian|irish|russian|u\.s\.|english|scottish|spanish|canadian|chinese|japanese|famed|famous|legendary|brilliant|noted|real|fictional)$/i;
  const nm = /\b(?:this|these)\s+(?:[\w.'-]+\s+){0,2}?([\w.'-]+)(?=[\s,.;:!?]|$)/i.exec(clue);
  const firstWord = /\b(?:this|these)\s+([\w.'-]+)/i.exec(clue);
  let who;
  if (firstWord && PERSON.test(firstWord[1])) who = true;
  else if (nm && PERSON.test(nm[1])) who = true;
  else if (firstWord) who = false;
  else who = /\b(he|she|who|whose)\b/i.test(clue);
  const plural = /\b(these|they)\b/i.test(clue);
  return (who ? "Who " : "What ") + (plural ? "are" : "is");
}
function finalResponse(seg, clue, answer) {
  const a = answer.replace(/[?!\s]+$/, "");
  if (/^(who|what|where|when)\s+(is|are|was|were)\b/i.test(a)) return a + "?";
  return finalPrefix(seg, clue) + " " + a + "?";
}

// Returns { gameId?, show, airDate, title, board, stats } or throws GameError.
export function parseGamePage(html) {
  const tm = /<title>[^<]*Show #(\S+?),\s*aired\s+(\d{4}-\d{2}-\d{2})/i.exec(html);
  const hm = /<div id="game_title"><h1>Show #(\S+?) - ([^<]*)<\/h1>/i.exec(html);
  if (!tm && !hm) throw bad("That doesn't look like a J! Archive game page.", 404);
  const show = (tm || hm)[1];
  const airDate = tm ? tm[2] : (() => { const d = new Date(hm[2] + " UTC"); return isNaN(d) ? "" : d.toISOString().slice(0, 10); })();
  const jSec = section(html, "jeopardy_round", ["double_jeopardy_round", "final_jeopardy_round"]);
  const dSec = section(html, "double_jeopardy_round", ["final_jeopardy_round"]);
  const fSec = section(html, "final_jeopardy_round", []);
  const j = parseRound(jSec, "Jeopardy!", 200);
  const d = parseRound(dSec, "Double Jeopardy!", 400);
  if (!fSec) throw bad("This game has no Final Jeopardy! round on J! Archive.");
  const fcat = /class="category_name"[^>]*>([\s\S]*?)<\/td>/.exec(fSec);
  const ftext = /<td id="clue_FJ" class="clue_text">([\s\S]*?)<\/td>/.exec(fSec);
  const fresp = /<em class="correct_response">([\s\S]*?)<\/em>/.exec(fSec);
  const fname = fcat ? cleanText(fcat[1]) : "";
  const fclue = ftext ? cleanText(ftext[1]) : "";
  const fans = fresp ? cleanText(fresp[1]) : "";
  if (!fname || !fclue || !fans) throw bad("Final Jeopardy! is missing its category, clue or response on J! Archive.");
  const fmedia = mediaOf(ftext[1]);
  const fl = { value: 0, clue: fmedia.other ? fclue + " [audio/video clue: the media can't play here, moderator reads it]" : fclue, response: finalResponse(fSec, fclue, fans) };
  if (fmedia.image) fl.image = fmedia.image;
  const title = "Jeopardy! Show #" + show + (airDate ? " (" + airDate + ")" : "");
  const board = { name: title, jeopardy: j.categories, double: d.categories, final: [{ name: fname, clues: [fl] }] };
  const v = validateBoard(board);
  if (!v.ok) throw bad("Converted board failed validation: " + v.errors.slice(0, 3).join("; "));
  return { show, airDate, title, board: v.board, stats: { daily_doubles: { jeopardy: j.dd, double: d.dd }, unrevealed: { jeopardy: j.unrevealed, double: d.unrevealed } } };
}

// ---------- polite fetching + disk cache ----------
let chain = Promise.resolve(), lastAt = 0; const recent = [];
function politeFetchText(url) {
  const run = async () => {
    const now = Date.now();
    while (recent.length && now - recent[0] > 60000) recent.shift();
    if (recent.length >= MAX_FETCHES_PER_MIN) throw new GameError("Too many J! Archive requests right now; wait a minute and retry.", 429);
    const wait = lastAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastAt = Date.now(); recent.push(lastAt);
    let res;
    try { res = await fetch(url, { headers: { "user-agent": UA, accept: "text/html" }, redirect: "follow", signal: AbortSignal.timeout(20000) }); }
    catch (e) { throw new GameError("Couldn't reach J! Archive (" + (e.name === "TimeoutError" ? "timed out" : e.message) + ").", 502); }
    if (res.status === 404) throw new GameError("J! Archive says that page doesn't exist.", 404);
    if (!res.ok) throw new GameError("J! Archive answered HTTP " + res.status + ".", 502);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new GameError("J! Archive page too large.", 502);
    return buf.toString("utf8");
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}

const cacheDir = () => process.env.JARCHIVE_CACHE || path.join(path.dirname(path.resolve(process.env.DB_PATH || "./data/jeopardy.db")), "jarchive-cache");
function cacheGet(name, maxAgeMs) {
  try {
    const f = path.join(cacheDir(), name);
    const st = fs.statSync(f);
    if (maxAgeMs && Date.now() - st.mtimeMs > maxAgeMs) return null;
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    return j && j.v === PARSER_VERSION ? j.data : null;
  } catch { return null; }
}
function cachePut(name, data) {
  try {
    fs.mkdirSync(cacheDir(), { recursive: true });
    const f = path.join(cacheDir(), name), tmp = f + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ v: PARSER_VERSION, data })); fs.renameSync(tmp, f);
  } catch (e) { console.error("jarchive cache write failed:", e.message); }
}
const DAY = 86400000;

// ---------- lookups ----------
async function loadSeasons() {
  const hit = cacheGet("seasons.json", 7 * DAY); if (hit) return hit;
  const html = await politeFetchText(BASE + "/listseasons.php");
  const out = [];
  for (const m of html.matchAll(/<a href="showseason\.php\?season=([^"]+)">([\s\S]*?)<\/a><\/td>\s*<td[^>]*>(\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})<\/td>\s*<td[^>]*>\((\d+) games? archived\)/g))
    out.push({ id: m[1], name: cleanText(m[2]), from: m[3], to: m[4], games: Number(m[5]), regular: /^\d+$/.test(m[1]) });
  if (!out.length) throw new GameError("Couldn't read J! Archive's season list.", 502);
  cachePut("seasons.json", out); return out;
}
async function loadSeason(s) {
  const done = s.to < new Date(Date.now() - 45 * DAY).toISOString().slice(0, 10);
  const hit = cacheGet("season-" + s.id + ".json", done ? 0 : DAY); if (hit) return hit;
  const html = await politeFetchText(BASE + "/showseason.php?season=" + encodeURIComponent(s.id));
  const out = [];
  for (const m of html.matchAll(/<a href="showgame\.php\?game_id=(\d+)"[^>]*>\s*(?:&#35;|#)([^,<]+),\s*aired(?:&#160;|&nbsp;|\s)+(\d{4}-\d{2}-\d{2})<\/a>/g))
    out.push({ id: Number(m[1]), show: m[2].trim(), date: m[3] });
  if (!out.length) throw new GameError("Couldn't read J! Archive's list of games for " + s.name + ".", 502);
  cachePut("season-" + s.id + ".json", out); return out;
}

export function parseGameId(x) {
  if (typeof x === "number" && Number.isInteger(x)) return x;
  const s = String(x ?? "").trim();
  const m = /^(?:\d+)$/.exec(s) || /game_id=(\d+)/.exec(s);
  return m ? Number(m[1] ?? m[0]) : null;
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function gameIdForDate(date) {
  const seasons = await loadSeasons();
  const cands = seasons.filter(s => s.from <= date && date <= s.to).sort((a, b) => Number(b.regular) - Number(a.regular)).slice(0, 3);
  if (!cands.length) throw new GameError("No J! Archive season covers " + date + ".", 404);
  let nearest = null;
  for (const s of cands) {
    const games = await loadSeason(s);
    const hit = games.find(g => g.date === date); if (hit) return hit.id;
    for (const g of games) if (!nearest || Math.abs(Date.parse(g.date) - Date.parse(date)) < Math.abs(Date.parse(nearest.date) - Date.parse(date))) nearest = g;
  }
  throw new GameError("J! Archive has no game aired on " + date + "." + (nearest ? " Closest is " + nearest.date + " (Show #" + nearest.show + ", game id " + nearest.id + ")." : ""), 404);
}
async function randomGameId(exclude = new Set()) {
  const today = new Date().toISOString().slice(0, 10);
  const seasons = (await loadSeasons()).filter(s => s.regular && s.games > 0 && s.from <= today);
  const total = seasons.reduce((n, s) => n + s.games, 0);
  let r = Math.random() * total, s = seasons[0];
  for (const x of seasons) { r -= x.games; if (r < 0) { s = x; break; } }
  const games = (await loadSeason(s)).filter(g => g.date <= today && !exclude.has(g.id));
  if (!games.length) throw new GameError("No games found in " + s.name + ".", 502);
  return games[Math.floor(Math.random() * games.length)].id;
}

async function loadGame(gameId) {
  if (!Number.isInteger(gameId) || gameId < 1 || gameId > 9999999) throw new GameError("Invalid J! Archive game id.", 400);
  const hit = cacheGet("game-" + gameId + ".json", 0);
  if (hit) return { ...hit, gameId, cached: true };
  const html = await politeFetchText(BASE + "/showgame.php?game_id=" + gameId);
  let parsed;
  try { parsed = parseGamePage(html); }
  catch (e) { if (e instanceof GameError && e.status === 404) throw new GameError("J! Archive has no game with id " + gameId + ".", 404); throw e; }
  cachePut("game-" + gameId + ".json", parsed);
  return { ...parsed, gameId, cached: false };
}

// spec: { game_id | id | date | random }  ->  { gameId, show, airDate, title, board, stats, cached }
export async function fetchPastGame(spec = {}) {
  const idRaw = spec.game_id ?? spec.id;
  const hasId = idRaw !== undefined && idRaw !== null && String(idRaw).trim() !== "";
  const date = spec.date ? String(spec.date).trim() : "";
  if (hasId) {
    const id = parseGameId(idRaw);
    if (id === null) throw new GameError("game_id must be a J! Archive game id number (the game_id=N in a showgame.php link).", 400);
    return loadGame(id);
  }
  if (date) {
    if (!DATE_RE.test(date) || isNaN(Date.parse(date))) throw new GameError("date must look like YYYY-MM-DD.", 400);
    return loadGame(await gameIdForDate(date));
  }
  if (spec.random === true || spec.random === "true" || spec.random === 1) {
    const tried = new Set(); let lastErr;
    for (let i = 0; i < 3; i++) {
      const id = await randomGameId(tried); tried.add(id);
      try { return await loadGame(id); } catch (e) { lastErr = e; if (!(e instanceof GameError) || e.status !== 422) throw e; }
    }
    throw lastErr;
  }
  throw new GameError("Give a game_id, a date (YYYY-MM-DD), or random: true.", 400);
}

// Create the room via the same Games.create path POST /api/games uses.
export async function importPastGame(games, spec, { publicUrl = "" } = {}) {
  const pg = await fetchPastGame(spec);
  const g = games.create({ seed: pg.board });
  return {
    ...g, name: pg.title,
    source: { site: "j-archive.com", game_id: pg.gameId, show: pg.show, air_date: pg.airDate, url: BASE + "/showgame.php?game_id=" + pg.gameId, cached: pg.cached },
    stats: pg.stats,
    urls: { join: publicUrl + "/join/" + g.code, tv: publicUrl + "/tv/" + g.code, moderator: publicUrl + "/mod/" + g.code, mcp: publicUrl + "/mcp" },
  };
}
