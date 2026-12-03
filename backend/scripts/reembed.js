// One-off repair: embed every chunk that was saved with an empty embedding.
// Run from backend/:
//   node scripts/reembed.js --dry-run     just count how many chunks are affected
//   node scripts/reembed.js               embed them and save the vectors
// Safe to run more than once: it only touches chunks that still have no embedding.
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') }); // before embedder.js is loaded
const mongoose = require('mongoose');
const CodeChunk = require('../models/CodeChunk');
const { embedText } = require('../utils/embedder');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const dryRun = process.argv.includes('--dry-run');
  await mongoose.connect(process.env.MONGO_URI);

  const missingQuery = { $or: [{ embedding: { $exists: false } }, { embedding: { $size: 0 } }] };
  const total = await CodeChunk.countDocuments();
  const missing = await CodeChunk.countDocuments(missingQuery);
  console.log(`${missing} of ${total} chunks have no embedding.`);
  if (dryRun || missing === 0) return;

  const chunks = await CodeChunk.find(missingQuery).select('content').lean();
  let fixed = 0;
  let failed = 0;
  for (const chunk of chunks) {
    const embedding = await embedText(chunk.content);
    if (embedding) {
      await CodeChunk.updateOne({ _id: chunk._id }, { $set: { embedding } });
      fixed++;
    } else {
      failed++;
    }
    process.stdout.write(`\rfixed ${fixed}, still failing ${failed} (of ${chunks.length})`);
    await sleep(700); // stay under the free-tier rate limit
  }
  console.log(`\nDone. Fixed ${fixed}. Still failing: ${failed}.`);
  if (failed) console.log('Run the script again later to retry the ones that failed.');
})()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());