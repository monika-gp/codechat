/*
 * Offline retrieval eval for CodeChat.
 *
 * Run from backend/:
 *   node eval/run.js                      all modes
 *   node eval/run.js --validate           check every expected line range against the source, then exit
 *   node eval/run.js --modes keyword      keyword only (works offline, no API key)
 *   node eval/run.js --snapshot           (once) freeze the source at the commit in questions.json into eval/corpus/
 *   node eval/run.js --chunkers fixed    only one chunker (default: fixed,smart)
 *   node eval/run.js --live               run against the current source files instead of the frozen corpus
 *   node eval/run.js --misses rrf         print questions where the first hit is below rank 3 for that mode
 *
 * Embedding modes need GEMINI_API_KEY in backend/.env. Embeddings are cached in eval/.embed-cache.json.
 * Delete the cache (or set EMBED_TAG=something-new) whenever you change how text is embedded.
 *
 * Modes
 *   keyword    current keyword score (count of question words found via includes())
 *   embedding  cosine similarity only
 *   combined   what retriever.js does today: similarity * 10 + keyword score
 *   rrf        reciprocal rank fusion of the keyword and embedding rankings
 *   bm25       BM25 over chunks: stopwords removed, camelCase/snake_case split, light stemming
 *   rrf_bm25   reciprocal rank fusion of the bm25 and embedding rankings
 *
 * The eval runs against a FROZEN copy of CodeChat (eval/corpus/, taken from the commit in questions.json),
 * so changing the real code never moves the benchmark. Commit eval/corpus/ to git.
 * It searches ALL files at once, like the project-wide retriever does.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync, execFileSync } = require('child_process');

// Load .env BEFORE anything requires embedder.js (it reads the API key at require time).
try { require('dotenv').config({ path: path.join(__dirname, '..', '.env') }); } catch (_) {}

const chunkerModule = require('../utils/chunker');
const CHUNKERS = { fixed: chunkerModule.fixed, smart: chunkerModule.smart };
const { buildBM25, rrf } = require('../utils/search'); // same code the real retriever uses

const LIVE_ROOT = path.join(__dirname, '..', '..');
const CORPUS_DIR = path.join(__dirname, 'corpus');
let ROOT = LIVE_ROOT; // switched to CORPUS_DIR in main unless --live
const SCAN_DIRS = ['backend', 'frontend/src'];
const EXT = /\.(js|jsx)$/;
const SKIP = new Set(['node_modules', 'eval', 'dist', 'build']);
const KS = [1, 3, 6];
const CACHE_FILE = path.join(__dirname, '.embed-cache.json');
const EMBED_TAG = process.env.EMBED_TAG || 'baseline';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let _embedder;
const embedder = () => (_embedder ||= require('../utils/embedder'));

// ---------- corpus ----------
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (EXT.test(e.name)) out.push(p);
  }
  return out;
}

function listFiles() {
  return SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d))).sort();
}

function buildChunks(files, chunkFn) {
  const chunks = [];
  for (const abs of files) {
    const rel = path.relative(ROOT, abs).split(path.sep).join('/');
    const content = fs.readFileSync(abs, 'utf8');
    for (const c of chunkFn(content)) {
      // New chunkers can return startLine/endLine directly; the old one only has a "lines a-b" label.
      const m = /lines (\d+)-(\d+)/.exec(c.label || '');
      const start = c.startLine ?? (m && +m[1]);
      const end = c.endLine ?? (m && +m[2]);
      if (!start || !end) throw new Error(`Chunk from ${rel} has no line range (label: ${c.label})`);
      chunks.push({ file: rel, start, end, content: c.content });
    }
  }
  return chunks;
}

// ---------- embeddings (cached) ----------
let cache = fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) : {};
const cacheKey = (t) => crypto.createHash('sha1').update(EMBED_TAG + '\0' + t).digest('hex');

async function embed(text) {
  const k = cacheKey(text);
  if (cache[k]) return cache[k];
  for (let attempt = 1; attempt <= 5; attempt++) {
    const v = await embedder().embedText(text); // returns null on failure
    if (v) {
      cache[k] = v;
      fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
      await sleep(600); // stay under free-tier rate limits
      return v;
    }
    await sleep(2000 * attempt);
  }
  throw new Error('Embedding failed 5 times. Check GEMINI_API_KEY and quota in backend/.env.');
}

// ---------- scoring ----------
const words = (q) => q.toLowerCase().split(/\W+/).filter(Boolean);
const kwScore = (chunk, qw) => {
  const t = chunk.content.toLowerCase();
  return qw.reduce((n, w) => (t.includes(w) ? n + 1 : n), 0);
};

const MODES = {
  keyword: ({ kw }) => kw,
  embedding: ({ sim }) => sim,
  combined: ({ kw, sim }) => kw.map((s, i) => sim[i] * 10 + s),
  rrf: ({ kw, sim }) => rrf(kw, sim),
  bm25: ({ bm }) => bm,
  rrf_bm25: ({ bm, sim }) => rrf(bm, sim),
};
const NEEDS_EMBED = new Set(['embedding', 'combined', 'rrf', 'rrf_bm25']);

const overlaps = (c, e) => c.file === e.file && c.start <= e.end && e.start <= c.end;

// The chunk holds the WHOLE expected range, so the model sees all the code it needs.
const fullHit = (c, e) => c.file === e.file && c.start <= e.start && c.end >= e.end;

function firstHitRank(ranked, expected) {
  for (let i = 0; i < ranked.length; i++) {
    if (expected.some((e) => overlaps(ranked[i], e))) return i + 1;
  }
  return null;
}

// ---------- reporting ----------
function metrics(rows) {
  const out = {};
  for (const k of KS) out[`hit@${k}`] = rows.filter((r) => r.rank && r.rank <= k).length / rows.length;
  out['MRR@10'] = rows.reduce((s, r) => s + (r.rank && r.rank <= 10 ? 1 / r.rank : 0), 0) / rows.length;
  out['full@3'] = rows.filter((r) => r.full3).length / rows.length;
  return out;
}

const pct = (x) => `${Math.round(x * 100)}%`.padStart(5);

function printTable(title, header, lines) {
  console.log(`\n${title}`);
  console.log(header);
  lines.forEach((l) => console.log(l));
}

function report(results, questions, modes, missMode) {
  const table = {};
  printTable(
    `Overall (${questions.length} questions)`,
    'mode'.padEnd(12) + KS.map((k) => `hit@${k}`.padStart(7)).join('') + 'MRR@10'.padStart(9) + 'full@3'.padStart(8),
    modes.map((m) => {
      table[m] = metrics(results[m]);
      return m.padEnd(12) + KS.map((k) => pct(table[m][`hit@${k}`]).padStart(7)).join('') + table[m]['MRR@10'].toFixed(2).padStart(9) + pct(table[m]['full@3']).padStart(8);
    })
  );

  const types = [...new Set(questions.map((q) => q.type))];
  const byType = {};
  printTable(
    'hit@3 by question type',
    'mode'.padEnd(12) + types.map((t) => `${t} (${questions.filter((q) => q.type === t).length})`.padStart(16)).join(''),
    modes.map((m) => {
      byType[m] = {};
      return m.padEnd(12) + types.map((t) => {
        const rows = results[m].filter((r) => r.type === t);
        byType[m][t] = rows.filter((r) => r.rank && r.rank <= 3).length / rows.length;
        return pct(byType[m][t]).padStart(16);
      }).join('');
    })
  );

  if (missMode && results[missMode]) {
    const byId = Object.fromEntries(questions.map((q) => [q.id, q]));
    const misses = results[missMode].filter((r) => !r.rank || r.rank > 3);
    console.log(`\nQuestions where "${missMode}" has no hit in the top 3 (${misses.length}):`);
    for (const r of misses) {
      const q = byId[r.id];
      console.log(`\n${q.id} [${q.type}] ${q.question}`);
      console.log(`  expected: ${q.expected.map((e) => `${e.file}:${e.start}-${e.end}`).join(' | ')}`);
      console.log(`  top 3:    ${r.top.join(' | ')}`);
      console.log(`  first hit: ${r.rank ? `rank ${r.rank}` : 'not found'}`);
    }
  }
  return { table, byType };
}

// ---------- frozen corpus ----------
function snapshot(commit) {
  const git = (args) => execFileSync('git', args, { cwd: LIVE_ROOT, maxBuffer: 1 << 26 });
  const list = git(['ls-tree', '-r', '--name-only', commit, ...SCAN_DIRS])
    .toString()
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((p) => EXT.test(p) && !p.split('/').some((seg) => SKIP.has(seg)));
  if (list.length === 0) throw new Error(`No source files found at commit ${commit}.`);
  fs.rmSync(CORPUS_DIR, { recursive: true, force: true });
  for (const p of list) {
    const out = path.join(CORPUS_DIR, p);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, git(['show', `${commit}:${p}`]));
  }
  console.log(`Froze ${list.length} files from commit ${commit} into eval/corpus/`);
}

// ---------- validation ----------
function validate(questions) {
  let bad = 0;
  for (const q of questions) {
    for (const e of q.expected) {
      const abs = path.join(ROOT, e.file);
      if (!fs.existsSync(abs)) { console.log(`MISSING FILE  ${q.id}  ${e.file}`); bad++; continue; }
      const lines = fs.readFileSync(abs, 'utf8').split('\n');
      if (e.start < 1 || e.start > e.end || e.end > lines.length) {
        console.log(`BAD RANGE     ${q.id}  ${e.file}:${e.start}-${e.end} (file has ${lines.length} lines)`);
        bad++;
        continue;
      }
      console.log(`${q.id}  ${e.file}:${e.start}-${e.end}  | ${lines[e.start - 1].trim().slice(0, 70)}`);
    }
  }
  console.log(bad ? `\n${bad} problem(s) found.` : '\nAll ranges are valid.');
  process.exit(bad ? 1 : 0);
}

function commitWarning(expected) {
  try {
    const head = execSync('git rev-parse --short HEAD', { cwd: LIVE_ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    if (expected && head !== expected) {
      console.log(`Warning: questions.json was written against ${expected}, but HEAD is ${head}. Run --validate to check the line ranges.`);
    }
    return head;
  } catch (_) {
    return null;
  }
}

function printComparison(all, names, modes) {
  const cols = ['hit@3', 'MRR@10', 'full@3'];
  console.log('\n==== Chunker comparison ====');
  console.log('mode'.padEnd(12) + cols.map((c) => names.map((n) => `${c} ${n}`.padStart(14)).join('')).join(''));
  for (const m of modes) {
    console.log(m.padEnd(12) + cols.map((c) => names.map((n) => {
      const v = all[n].summary.table[m][c];
      return (c === 'MRR@10' ? v.toFixed(2) : pct(v).trim()).padStart(14);
    }).join('')).join(''));
  }
}

async function evaluate(chunks, questions, modes, needEmbed, args) {
  const bm25 = buildBM25(chunks.map((c) => c.content));
  let chunkVecs = null;
  if (needEmbed) {
    console.log('Embedding chunks (cached after the first run)...');
    chunkVecs = [];
    for (const c of chunks) chunkVecs.push(await embed(c.content));
  }

  const results = {};
  for (const q of questions) {
    const qw = words(q.question);
    const kw = chunks.map((c) => kwScore(c, qw));
    const bm = bm25(q.question);
    let sim = null;
    if (needEmbed) {
      const qv = await embed(q.question);
      sim = chunkVecs.map((v) => embedder().cosineSimilarity(qv, v));
    }
    for (const m of modes) {
      const scores = MODES[m]({ kw, sim, bm });
      const order = scores.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
      const ranked = order.map((i) => chunks[i]);
      (results[m] ||= []).push({
        id: q.id,
        type: q.type,
        rank: firstHitRank(ranked, q.expected),
        full3: ranked.slice(0, 3).some((c) => q.expected.some((e) => fullHit(c, e))),
        top: ranked.slice(0, 3).map((c) => `${c.file}:${c.start}-${c.end}`),
      });
    }
  }

  const missMode = args.misses === true ? 'combined' : args.misses || (modes.includes('combined') ? 'combined' : modes[0]);
  const summary = report(results, questions, modes, missMode);
  return { chunks: chunks.length, summary, results };
}

// ---------- main ----------
function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    a[key] = next && !next.startsWith('--') ? (i++, next) : true;
  }
  return a;
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const { commit, questions } = JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf8'));
  if (args.snapshot) return snapshot(commit);
  if (!args.live && !fs.existsSync(CORPUS_DIR)) {
    throw new Error('No frozen corpus yet. Run once:  node eval/run.js --snapshot');
  }
  ROOT = args.live ? LIVE_ROOT : CORPUS_DIR;
  const head = args.live ? commitWarning(commit) : commit;
  if (args.validate) return validate(questions);

  const files = listFiles();
  const modes = String(args.modes || 'keyword,embedding,combined,rrf,bm25,rrf_bm25').split(',');
  for (const m of modes) if (!MODES[m]) throw new Error(`Unknown mode "${m}". Choose from: ${Object.keys(MODES).join(', ')}`);
  const needEmbed = modes.some((m) => NEEDS_EMBED.has(m));

  const chunkerNames = String(args.chunkers || 'fixed,smart').split(',');
  for (const n of chunkerNames) {
    if (typeof CHUNKERS[n] !== 'function') {
      throw new Error(`Chunker "${n}" not available. Choose from fixed, smart. (Is utils/chunker.js the new version?)`);
    }
  }

  const all = {};
  for (const name of chunkerNames) {
    const chunks = buildChunks(files, CHUNKERS[name]);
    const avg = Math.round(chunks.reduce((sum, c) => sum + (c.end - c.start + 1), 0) / chunks.length);
    console.log(`\n==== chunker: ${name} | ${files.length} files, ${chunks.length} chunks, avg ${avg} lines | ${args.live ? 'LIVE source' : `frozen at ${commit}`} | embedding tag: ${EMBED_TAG} ====`);
    all[name] = await evaluate(chunks, questions, modes, needEmbed, args);
  }
  if (chunkerNames.length > 1) printComparison(all, chunkerNames, modes);

  const outDir = path.join(__dirname, 'results');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(outFile, JSON.stringify({ commit: head, embedTag: EMBED_TAG, files: files.length, chunkers: all }, null, 2));
  console.log(`\nSaved ${path.relative(path.join(__dirname, '..'), outFile)}`);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});