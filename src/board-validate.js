// Validates a board definition in the same shape as SEED (src/seed-data.js).
// Returns { ok: true, board } with a normalized copy, or { ok: false, errors: [...] }.
const isStr = (s) => typeof s === "string" && s.trim().length > 0;

export function validateBoard(input) {
  const errors = [];
  let b = input;
  if (b && typeof b === "object" && !Array.isArray(b) && b.board && typeof b.board === "object" && !b.jeopardy) b = b.board;
  if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false, errors: ["body must be a JSON object with jeopardy, double and final rounds"] };
  const out = {};
  for (const k of Object.keys(b)) if (!["jeopardy", "double", "final", "name"].includes(k)) errors.push('unknown top-level key "' + k + '" (allowed: name, jeopardy, double, final)');
  for (const round of ["jeopardy", "double", "final"]) {
    const cats = b[round];
    if (cats === undefined) { errors.push('missing required round "' + round + '"'); continue; }
    if (!Array.isArray(cats)) { errors.push(round + " must be an array of categories"); continue; }
    if (round === "final") {
      if (cats.length !== 1) errors.push("final must contain exactly 1 category (got " + cats.length + ")");
    } else if (cats.length !== 6) errors.push(round + " must contain exactly 6 categories (got " + cats.length + ")");
    out[round] = [];
    cats.forEach((c, i) => {
      const where = round + "[" + i + "]";
      if (!c || typeof c !== "object" || Array.isArray(c)) { errors.push(where + " must be an object {name, clues}"); return; }
      if (!isStr(c.name)) errors.push(where + ".name must be a non-empty string");
      if (!Array.isArray(c.clues)) { errors.push(where + ".clues must be an array"); return; }
      const want = round === "final" ? 1 : 5;
      if (c.clues.length !== want) errors.push(where + ".clues must have exactly " + want + " clue" + (want > 1 ? "s" : "") + " (got " + c.clues.length + ")");
      const clues = [];
      c.clues.forEach((row, j) => {
        const w = where + ".clues[" + j + "]";
        if (!Array.isArray(row) || row.length !== 3) { errors.push(w + " must be [value, clue, response]"); return; }
        const [v, clue, resp] = row;
        if (typeof v !== "number" || !Number.isFinite(v)) errors.push(w + "[0] value must be a number");
        if (!isStr(clue)) errors.push(w + "[1] clue must be a non-empty string");
        if (!isStr(resp)) errors.push(w + "[2] response must be a non-empty string");
        clues.push([v, typeof clue === "string" ? clue.trim() : clue, typeof resp === "string" ? resp.trim() : resp]);
      });
      out[round].push({ name: typeof c.name === "string" ? c.name.trim() : c.name, clues });
    });
  }
  if (b.name !== undefined && b.name !== null) {
    if (!isStr(b.name)) errors.push("name (game title) must be a non-empty string when given");
    else if (b.name.trim().length > 120) errors.push("name (game title) must be at most 120 characters");
    else out.name = b.name.trim();
  }
  return errors.length ? { ok: false, errors } : { ok: true, board: out };
}
