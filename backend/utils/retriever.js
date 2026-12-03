const CodeChunk = require('../models/CodeChunk');
const CodeFile = require('../models/CodeFile');
const { embedText, cosineSimilarity } = require('./embedder');
const { buildBM25, rrf } = require('./search');

const DEFAULT_PROJECT = 'Uploads';

// `file` is the already-loaded, ownership-checked CodeFile document from the chat route.
// Files from a folder upload (a real project) are searched together. Loose single-file uploads all
// share the default "Uploads" bucket but are unrelated to each other, so those stay scoped to one file.
async function retrieveRelevantChunks(file, question) {
  let fileIds = [file._id];
  const names = new Map([[String(file._id), file.filename]]);

  if (file.project && file.project !== DEFAULT_PROJECT) {
    const siblings = await CodeFile.find({ user: file.user, project: file.project })
      .select('filename')
      .lean();
    fileIds = siblings.map((f) => f._id);
    siblings.forEach((f) => names.set(String(f._id), f.filename));
  }

  const chunks = await CodeChunk.find({ codeFile: { $in: fileIds } }).lean();
  if (chunks.length === 0) return [];
  const topN = Math.min(6, Math.max(3, Math.ceil(chunks.length / 4)));

  // Keyword side: BM25 with stopwords removed and camelCase identifiers split.
  const bm25 = buildBM25(chunks.map((c) => c.content))(question);

  // Semantic side: cosine similarity to the stored chunk embeddings. Fuse the two RANKINGS (RRF)
  // instead of adding raw scores, because the two score scales are not comparable.
  // If the question can't be embedded, fall back to BM25 alone.
  let scores = bm25;
  const questionEmbedding = await embedText(question);
  if (questionEmbedding) {
    const sim = chunks.map((c) =>
      c.embedding?.length ? cosineSimilarity(questionEmbedding, c.embedding) : -1
    );
    scores = rrf(bm25, sim);
  }

  const order = scores.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
  return order.slice(0, topN).map((i) => ({
    ...chunks[i],
    label: `${names.get(String(chunks[i].codeFile))} (${chunks[i].label})`,
  }));
}

module.exports = retrieveRelevantChunks;