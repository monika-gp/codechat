// Ranking helpers shared by retriever.js (production) and eval/run.js (measurement).

const STOP = new Set(
  ('a an and are as at be by can could do does did for from how i if in is it its of on or so than that the ' +
    'their then there these this to was what when where which who why will with would you your we our us ' +
    'they them he she his her not no but about into over after before while also any all each both such via').split(' ')
);

const stem = (w) => {
  if (w.length > 5 && /(ing|ed)$/.test(w)) return w.replace(/(ing|ed)$/, '');
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
};

// Splits on non-alphanumerics and also splits camelCase, so "retrieveRelevantChunks" yields the
// whole identifier plus retrieve / relevant / chunks. Stopwords are dropped only from queries.
function tokenize(text, dropStop = false) {
  const out = [];
  for (const raw of text.split(/[^A-Za-z0-9]+/).filter(Boolean)) {
    const parts = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(' ');
    const toks = parts.length > 1 ? [raw, ...parts] : [raw];
    for (const t of toks) {
      const l = t.toLowerCase();
      if (l.length < 2 || (dropStop && STOP.has(l))) continue;
      out.push(stem(l));
    }
  }
  return out;
}

// Build a BM25 scorer over an array of document strings.
// Returns (query) => array of scores, one per document, in the same order.
function buildBM25(texts, k1 = 1.5, b = 0.75) {
  const docs = texts.map((t) => tokenize(t));
  const N = docs.length;
  const avgdl = docs.reduce((s, d) => s + d.length, 0) / (N || 1);
  const df = new Map();
  const tfs = docs.map((d) => {
    const m = new Map();
    d.forEach((t) => m.set(t, (m.get(t) || 0) + 1));
    m.forEach((_, t) => df.set(t, (df.get(t) || 0) + 1));
    return m;
  });
  return (query) => {
    const qt = [...new Set(tokenize(query, true))];
    return docs.map((d, i) => {
      let s = 0;
      for (const t of qt) {
        const f = tfs[i].get(t);
        if (!f) continue;
        const n = df.get(t);
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        s += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avgdl));
      }
      return s;
    });
  };
}

// 1-based rank of every item; ties are broken by original position so results are deterministic.
function ranksOf(scores) {
  const order = scores.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
  const r = new Array(scores.length);
  order.forEach((i, pos) => (r[i] = pos + 1));
  return r;
}

// Reciprocal rank fusion of two score arrays (same length, same item order).
function rrf(a, b, k = 60) {
  const ra = ranksOf(a);
  const rb = ranksOf(b);
  return a.map((_, i) => 1 / (k + ra[i]) + 1 / (k + rb[i]));
}

module.exports = { tokenize, buildBM25, ranksOf, rrf };