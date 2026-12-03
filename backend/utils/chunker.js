// Two chunkers live in this file.
//
//   fixed  40-line windows with 10 lines of overlap. This is what production uses today.
//   smart  splits at top-level declarations (functions, classes, route handlers), so a chunk is
//          usually one complete piece of code. Small neighbours are packed together, and units
//          that are too long are split at blank lines.
//
// The default export is still `fixed`. Once eval/run.js shows `smart` is better, change the
// export line at the bottom of this file to chunkSmart.

function chunkFixed(content, linesPerChunk = 40, overlap = 10) {
  const lines = content.split('\n');
  const chunks = [];
  const step = linesPerChunk - overlap;

  for (let i = 0; i < lines.length; i += step) {
    const chunkLines = lines.slice(i, i + linesPerChunk);
    if (chunkLines.length === 0) break;
    const endLine = Math.min(i + linesPerChunk, lines.length);
    chunks.push({
      content: chunkLines.join('\n'),
      label: `lines ${i + 1}-${endLine}`,
      startLine: i + 1,
      endLine,
    });
    if (i + linesPerChunk >= lines.length) break;
  }

  return chunks;
}

// ---------- smart chunker ----------
const MAX_LINES = 60;
const SPLIT_OVERLAP = 5;

// A line at column 0 that begins a new top-level unit (JS/TS, Python, Java, Go, ...).
const UNIT_START = new RegExp(
  '^(?:' +
    '(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?(?:function\\b|class\\b|const\\s+\\w+\\s*=|let\\s+\\w+\\s*=|var\\s+\\w+\\s*=|interface\\s|type\\s+\\w+\\s*=|enum\\s)' +
    '|(?:def|class|func|fn)\\s' +
    '|(?:public|private|protected|abstract|final)\\s' +
    '|@\\w+' +
    '|(?:router|app)\\.' +
    '|module\\.exports' +
  ')'
);
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#|@)/;

// Returns [start, endExclusive) line ranges, one per top-level unit.
function splitUnits(lines) {
  const starts = new Set([0]);
  for (let i = 1; i < lines.length; i++) {
    if (!UNIT_START.test(lines[i])) continue;
    let b = i;
    while (b > 0 && COMMENT_LINE.test(lines[b - 1])) b--; // keep a comment with the code it describes
    starts.add(b);
  }
  const bounds = [...starts].sort((a, b) => a - b);
  return bounds.map((s, k) => [s, bounds[k + 1] ?? lines.length]);
}

// Splits an oversized unit into pieces of at most MAX_LINES, preferring to cut at a blank line.
function splitLong(lines, s, e) {
  const parts = [];
  let a = s;
  while (e - a > MAX_LINES) {
    let cut = a + MAX_LINES;
    for (let i = cut; i > a + Math.floor((MAX_LINES * 2) / 3); i--) {
      if (lines[i - 1].trim() === '') { cut = i; break; }
    }
    parts.push([a, cut]);
    a = cut - SPLIT_OVERLAP;
  }
  parts.push([a, e]);
  return parts;
}

function chunkSmart(content) {
  if (!content.trim()) return [];
  const lines = content.split('\n');
  const units = splitUnits(lines);
  // No recognisable declarations (CSS, JSON, HTML, ...): fall back to fixed windows.
  if (units.length === 1) return chunkFixed(content);

  const pieces = units.flatMap(([s, e]) => (e - s > MAX_LINES ? splitLong(lines, s, e) : [[s, e]]));

  // Pack neighbouring pieces together while they still fit in MAX_LINES.
  const packed = [];
  let cur = null;
  for (const [s, e] of pieces) {
    if (cur && e - cur[0] <= MAX_LINES) cur[1] = Math.max(cur[1], e);
    else {
      cur = [s, e];
      packed.push(cur);
    }
  }

  return packed
    .map(([s, e]) => ({
      content: lines.slice(s, e).join('\n'),
      label: `lines ${s + 1}-${e}`,
      startLine: s + 1,
      endLine: e,
    }))
    .filter((c) => c.content.trim());
}

module.exports = chunkSmart;
module.exports.fixed = chunkFixed;
module.exports.smart = chunkSmart;