// Validates a board definition in the same shape as SEED (src/seed-data.js).
// Returns { ok: true, board } with a normalized copy, or { ok: false, errors: [...] }.
const isStr = (s) => typeof s === "string" && s.trim().length > 0;

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const isImage = (x) => typeof x === "string" && !imageError(x);
// Optional clue image: https:// URL or data:image/(png|jpeg|gif|webp|svg+xml);base64,... up to ~2 MB.
function imageError(x) {
  if (typeof x !== "string") return "must be a string (https URL or data:image/...;base64 URL)";
  const t = x.trim();
  if (/^https:\/\/[^\s"'<>]+$/i.test(t)) return t.length > 2048 ? "URL is too long" : null;
  const m = /^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);base64,([A-Za-z0-9+\/=\s]+)$/i.exec(t);
  if (!m) return "must be an https:// URL or a data:image/(png|jpeg|gif|webp|svg+xml);base64,... URL";
  const bytes = Math.floor(m[2].replace(/\s/g, "").length * 3 / 4);
  if (bytes > MAX_IMAGE_BYTES) return "is too large (" + Math.round(bytes / 1024) + " KB, max 2 MB)";
  return null;
}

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
        let ddFlag, usedFlag = false;
        if (row && typeof row === "object" && !Array.isArray(row)) {
          // object form: {value, clue, response, image?, daily_double?}
          for (const k of Object.keys(row)) if (!["value", "clue", "response", "image", "daily_double", "used"].includes(k)) errors.push(w + ': unknown key "' + k + '"');
          if (row.used !== undefined && typeof row.used !== "boolean") errors.push(w + ".used must be true or false");
          usedFlag = row.used === true;
          if (row.daily_double !== undefined && typeof row.daily_double !== "boolean") errors.push(w + ".daily_double must be true or false");
          ddFlag = row.daily_double === true;
          row = [row.value, row.clue, row.response, row.image];
        }
        if (!Array.isArray(row) || row.length < 3) { errors.push(w + " must be [value, clue, response] or {value, clue, response}"); return; }
        const [v, clue, resp] = row;
        if (row.length > 5) { if (typeof row[5] === "boolean") usedFlag = row[5]; else errors.push(w + "[5] used must be true or false"); }
        if (row.length > 4) {
          const f = row[4];
          if (typeof f === "boolean") ddFlag = f;
          else if (f && typeof f === "object" && !Array.isArray(f) && typeof f.daily_double === "boolean") ddFlag = f.daily_double;
          else if (f !== undefined && f !== null) errors.push(w + "[4] must be a boolean or {daily_double: true|false}");
        }
        if (ddFlag && round === "final") errors.push(w + ": Final Jeopardy cannot be a Daily Double");
        if (typeof v !== "number" || !Number.isFinite(v)) errors.push(w + "[0] value must be a number");
        let img = row.length > 3 ? row[3] : undefined;
        if (typeof img === "boolean" && row.length === 4) { ddFlag = ddFlag || img; img = undefined; row = row.slice(0, 3); } // [value, clue, response, daily_double]
        if (!(isStr(clue) || (typeof clue === "string" && isImage(img)))) errors.push(w + "[1] clue must be a non-empty string (may be empty only when the clue has an image)");
        if (row.length > 6) errors.push(w + " has too many elements (max 6: [value, clue, response, image, daily_double, used])");
        if (usedFlag && round === "final") errors.push(w + ": Final Jeopardy cannot be pre-marked used");
        if (img !== undefined && img !== null && img !== "") { const e = imageError(img); if (e) errors.push(w + "[3] image " + e); }
        if (!isStr(resp)) errors.push(w + "[2] response must be a non-empty string");
        const outRow = [v, typeof clue === "string" ? clue.trim() : clue, typeof resp === "string" ? resp.trim() : resp];
        if (typeof img === "string" && img.trim()) outRow.push(img.trim());
        if (ddFlag || usedFlag) { while (outRow.length < 4) outRow.push(null); outRow.push(!!ddFlag); if (usedFlag) outRow.push(true); }
        clues.push(outRow);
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
