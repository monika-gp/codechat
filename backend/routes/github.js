const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const CodeFile = require('../models/CodeFile');
const CodeChunk = require('../models/CodeChunk');
const ChatMessage = require('../models/ChatMessage');
const chunkCode = require('../utils/chunker');
const { embedBatch } = require('../utils/embedder');
const { parseRepoUrl, fetchRepoFiles } = require('../utils/github');

const router = express.Router();

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ message: 'No token provided' });
  try {
    req.userId = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET).id;
    next();
  } catch {
    return res.status(401).json({ message: 'Invalid token' });
  }
}

// Import progress lives in memory. Fine for one server; it is lost if the server restarts.
const jobs = new Map();
const EMBED_BATCH = 20;

async function deleteProject(userId, project) {
  const files = await CodeFile.find({ user: userId, project }).select('_id').lean();
  const ids = files.map((f) => f._id);
  if (ids.length === 0) return;
  await CodeChunk.deleteMany({ codeFile: { $in: ids } });
  await ChatMessage.deleteMany({ codeFile: { $in: ids } });
  await CodeFile.deleteMany({ _id: { $in: ids } });
}

async function runImport(job, userId, files) {
  try {
    const docs = await CodeFile.insertMany(
      files.map((f) => ({ user: userId, filename: f.path, project: job.project, content: f.content }))
    );
    // Chunk everything first so we know the total for the progress bar.
    const pending = [];
    docs.forEach((doc, i) => {
      for (const c of chunkCode(files[i].content)) {
        pending.push({ codeFile: doc._id, user: userId, content: c.content, label: c.label });
      }
    });
    job.chunksTotal = pending.length;

    for (let i = 0; i < pending.length; i += EMBED_BATCH) {
      const batch = pending.slice(i, i + EMBED_BATCH);
      const vectors = await embedBatch(batch.map((c) => c.content), EMBED_BATCH);
      vectors.forEach((v, k) => {
        if (!v) job.chunksWithoutEmbedding++;
        batch[k].embedding = v || [];
      });
      await CodeChunk.insertMany(batch);
      job.chunksDone += batch.length;
    }
    job.status = 'done';
  } catch (err) {
    console.error('Import failed:', err);
    job.status = 'error';
    job.message = 'Import failed. Please try again.';
    await deleteProject(userId, job.project).catch(() => {});
  } finally {
    setTimeout(() => jobs.delete(job.id), 60 * 60 * 1000); // forget the job after an hour
  }
}

router.post('/import', requireAuth, async (req, res) => {
  try {
    const repo = parseRepoUrl(req.body.url);
    if (!repo) return res.status(400).json({ message: 'Enter a public GitHub repo URL like https://github.com/owner/repo' });

    for (const j of jobs.values()) {
      if (j.user === req.userId && j.status === 'running') {
        return res.status(409).json({ message: 'An import is already running. Wait for it to finish.' });
      }
    }

    let result;
    try {
      result = await fetchRepoFiles(repo.owner, repo.repo);
    } catch (err) {
      return res.status(400).json({ message: err.message });
    }

    const project = `${repo.owner}-${repo.repo}`;
    await deleteProject(req.userId, project); // importing again refreshes the project

    const job = {
      id: crypto.randomUUID(), user: req.userId, project, status: 'running',
      filesTotal: result.files.length, chunksTotal: 0, chunksDone: 0, chunksWithoutEmbedding: 0,
      truncated: result.truncated, message: '',
    };
    jobs.set(job.id, job);
    runImport(job, req.userId, result.files); // runs in the background, not awaited

    res.status(202).json({ jobId: job.id, project, filesTotal: job.filesTotal, truncated: job.truncated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/status/:jobId', requireAuth, (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.user !== req.userId) return res.status(404).json({ message: 'Import not found' });
  const { id, user, ...info } = job;
  res.json(info);
});

module.exports = router;
