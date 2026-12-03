const { GoogleGenerativeAI } = require('@google/generative-ai');
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Errors worth retrying: rate limits, server errors, network blips. Anything else (bad API key,
// invalid input) would fail again, so give up straight away.
const RETRYABLE = /429|500|502|503|504|quota|exhausted|overloaded|unavailable|fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|timeout/i;

// Returns the embedding vector, or null if it still fails after the retries.
async function embedText(text, retries = 3) {
  const model = genAI.getGenerativeModel({ model: 'gemini-embedding-001' });
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const result = await model.embedContent(text);
      return result.embedding.values;
    } catch (err) {
      const canRetry = attempt < retries && RETRYABLE.test(err.message || '');
      console.error(`Embedding failed (attempt ${attempt + 1}/${retries + 1}): ${err.message}`);
      if (!canRetry) return null;
      await sleep(1000 * 2 ** attempt); // 1s, 2s, 4s
    }
  }
  return null;
}

// Embeds many texts in one request per batch (much faster than one call each).
// Returns an array the same length as `texts`: a vector, or null where it still failed.
// If a whole batch fails after retries, falls back to embedding those texts one by one.
async function embedBatch(texts, batchSize = 20, retries = 5) {
  const model = genAI.getGenerativeModel({ model: 'gemini-embedding-001' });
  const out = new Array(texts.length).fill(null);
  for (let start = 0; start < texts.length; start += batchSize) {
    const slice = texts.slice(start, start + batchSize);
    const requests = slice.map((t) => ({ content: { role: 'user', parts: [{ text: t }] } }));
    let done = false;
    let quotaHit = false;
    for (let attempt = 0; attempt <= retries && !done; attempt++) {
      try {
        const res = await model.batchEmbedContents({ requests });
        res.embeddings.forEach((e, i) => { out[start + i] = e.values; });
        done = true;
      } catch (err) {
        const msg = err.message || '';
        quotaHit = /429|quota|exhausted/i.test(msg);
        const canRetry = attempt < retries && RETRYABLE.test(msg);
        console.error(`Batch embedding failed (attempt ${attempt + 1}/${retries + 1}): ${msg}`);
        if (!canRetry) break;
        // The free tier allows roughly 100 embeddings per minute, so a rate limit needs a long wait.
        await sleep(quotaHit ? 15000 * (attempt + 1) : 1000 * 2 ** attempt);
      }
    }
    // Fall back to one-by-one only for non-quota errors. After a quota error it would just fail
    // again; scripts/reembed.js can fill in those chunks later.
    if (!done && !quotaHit) {
      for (let i = 0; i < slice.length; i++) out[start + i] = await embedText(slice[i]);
    }
  }
  return out;
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

module.exports = { embedText, embedBatch, cosineSimilarity };
