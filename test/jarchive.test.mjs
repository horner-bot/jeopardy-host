// Offline parser test for the J! Archive importer (synthetic page in J! Archive's markup, no network).
import assert from "node:assert/strict";
import { parseGamePage, cleanText, PLACEHOLDER_CLUE } from "../src/jarchive.js";

const cell = (tag, c, r, o) => {
  if (o.skip) return '<td class="clue">\n    </td>';
  const id = "clue_" + tag + "_" + c + "_" + r;
  return '<td class="clue"><table><tr><td><div><table class="clue_header"><tr><td id="' + id + '_stuck"></td>' +
    '<td class="' + (o.dd ? "clue_value_daily_double" : "clue_value") + '">' + (o.dd ? "DD: $1,234" : "$" + o.v) + '</td></tr></table></div></td></tr>' +
    '<tr><td id="' + id + '" class="clue_text">' + o.text + '</td>' +
    '<td id="' + id + '_r" class="clue_text" style="display:none;"><em class="correct_response">' + o.resp + '</em><br /><br /><table><tr><td class="right">Bob</td></tr></table></td></tr></table></td>';
};
function round(id, tag, step, over = {}) {
  let h = '<div id="' + id + '"><table class="round"><tr>';
  for (let c = 1; c <= 6; c++) h += '<td class="category"><table><tr><td class="category_name">' + tag + " CAT " + c + '</td></tr></table></td>';
  h += "</tr>";
  for (let r = 1; r <= 5; r++) { h += "<tr>"; for (let c = 1; c <= 6; c++) h += cell(tag, c, r, { v: (step / 2) * r, text: "Clue " + tag + c + "-" + r + " &amp; <i>more</i>", resp: "Resp " + c + r, ...(over[c + "," + r] || {}) }); h += "</tr>"; }
  return h + "</table></div>";
}
const page = (j, d, f) => '<html><head><title>J! Archive - Show #1234, aired 1996-02-03</title></head><body><div id="game_title"><h1>Show #1234 - Saturday, February 3, 1996</h1></div>' + j + d + f + "</body></html>";
const fin = '<div id="final_jeopardy_round"><table class="final_round"><tr><td class="category"><div><table><tr><td class="category_name">POETS</td></tr></table></div></td></tr><tr><td class="clue"><table><tr><td id="clue_FJ" class="clue_text">He wrote it, and so did his wife</td><td id="clue_FJ_r" class="clue_text"><table><tr><td class="right">Ann</td><td rowspan="2">Who is Dylan Thomas?</td></tr></table><em class="correct_response">Dylan Thomas</em></td></tr></table></td></tr></table></div>';

const j = round("jeopardy_round", "J", 200, { "2,3": { dd: true, v: 300, text: "dd", resp: "ddr" }, "1,1": { skip: true }, "3,2": { text: 'See <a href="http://www.j-archive.com/media/1996-02-03_J_02.jpg">this</a> &amp; hear <a href="https://www.j-archive.com/media/x.mp3">that</a>' } });
const d = round("double_jeopardy_round", "DJ", 400, { "4,4": { dd: true, text: "x", resp: "y" }, "5,5": { dd: true, text: "x", resp: "y" } });
const r = parseGamePage(page(j, d, fin));
assert.equal(r.title, "Jeopardy! Show #1234 (1996-02-03)");
assert.deepEqual(r.board.jeopardy[0].clues.map(c => c[0]), [200, 400, 600, 800, 1000], "1990s $100-$500 normalized to $200-$1000 by row");
assert.deepEqual(r.board.double[0].clues.map(c => c[0]), [400, 800, 1200, 1600, 2000]);
assert.equal(r.board.jeopardy[0].clues[0][1], PLACEHOLDER_CLUE);
assert.equal(r.board.jeopardy[0].clues[0][5], true, "unrevealed clue pre-marked used");
assert.equal(r.board.jeopardy[1].clues[2][4], true, "Daily Double pinned (col 2 row 3 => value 600)");
assert.equal(r.board.jeopardy[1].clues[2][0], 600);
assert.deepEqual(r.stats, { daily_doubles: { jeopardy: 1, double: 2 }, unrevealed: { jeopardy: 1, double: 0 } });
const cl = r.board.jeopardy[2].clues[1];
assert.equal(cl[3], "https://www.j-archive.com/media/1996-02-03_J_02.jpg", "picture link -> https image");
assert.match(cl[1], /^See this & hear that \[audio\/video clue/, "html stripped, audio noted");
assert.equal(r.board.jeopardy[3].clues[0][1], "Clue J4-1 & more");
assert.equal(r.board.final[0].clues[0][2], "Who is Dylan Thomas?");
assert.equal(cleanText("Tom &amp; Jerry&#8217;s <i>caf&eacute;</i><br />x&nbsp;y"), "Tom & Jerry’s café x y");
assert.throws(() => parseGamePage("<html>nope</html>"), /J! Archive game page/);
assert.throws(() => parseGamePage(page(j.replace(/<tr>(<td class="clue">.*?<\/tr>)/s, ""), d, fin)), /standard 6x5/);
console.log("jarchive parser tests OK");
