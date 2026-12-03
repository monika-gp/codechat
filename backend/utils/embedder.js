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

module.exports = { embedText, cosineSimilarity };
