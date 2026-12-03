const express = require('express');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const CodeFile = require('../models/CodeFile');
const ChatMessage = require('../models/ChatMessage');


const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1 * 1024 * 1024 }, // 1MB max
  fileFilter: (req, file, cb) => {
    const allowedExtensions = /\.(js|jsx|ts|tsx|py|java|cpp|c|go|rb|php|html|css|json)$/i;
    if (allowedExtensions.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file type'));
    }
  },
});
const chunkCode = require('../utils/chunker');
const CodeChunk = require('../models/CodeChunk');
const { embedText } = require('../utils/embedder');


function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ message: 'No token provided' });

  const token = authHeader.split(' ')[1]; 
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.userId = decoded.id;
    next();
  } catch (err) {
    return res.status(401).json({ message: 'Invalid token' });
  }
}

router.post('/', requireAuth, (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message });
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });

    const content = req.file.buffer.toString('utf-8');
    const project = req.body.project || 'Uploads';

    const codeFile = await CodeFile.create({
      user: req.userId,
      filename: req.file.originalname,
      project,
      content,
    });

    const chunks = chunkCode(content);
    const chunkDocs = [];
    let chunksWithoutEmbedding = 0;
    for (const chunk of chunks) {
      const embedding = await embedText(chunk.content);
      if (!embedding) chunksWithoutEmbedding++;
      chunkDocs.push({
        codeFile: codeFile._id,
        user: req.userId,
        content: chunk.content,
        label: chunk.label,
        embedding: embedding || [],
     });
    }
    await CodeChunk.insertMany(chunkDocs);

    res.status(201).json({ id: codeFile._id, filename: codeFile.filename, project: codeFile.project, chunksCreated: chunkDocs.length, chunksWithoutEmbedding });
  } catch (err) {
    console.error(err);
    if (err.name === 'CastError') {
      return res.status(400).json({ message: 'Invalid file ID format' });
    }
    res.status(500).json({ message: 'Server error' });
  }
});
router.get('/', requireAuth, async (req, res) => {
  try {
    const files = await CodeFile.find({ user: req.userId }).select('filename project createdAt').sort({ createdAt: -1 });
    res.json(files);
  } catch (err) {
    console.error(err);
    if (err.name === 'CastError') {
      return res.status(400).json({ message: 'Invalid file ID format' });
    }
    res.status(500).json({ message: 'Server error' });
  }
});
router.delete('/project/:project', requireAuth, async (req, res) => {
  try {
    const files = await CodeFile.find({ user: req.userId, project: req.params.project });
    const fileIds = files.map(f => f._id);

    await CodeChunk.deleteMany({ codeFile: { $in: fileIds } });
    await ChatMessage.deleteMany({ codeFile: { $in: fileIds } });
    await CodeFile.deleteMany({ _id: { $in: fileIds } });

    res.json({ message: 'Project deleted', filesDeleted: fileIds.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
});
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const file = await CodeFile.findOne({ _id: req.params.id, user: req.userId });
    if (!file) {
      return res.status(404).json({ message: 'File not found' });
    }

    await CodeChunk.deleteMany({ codeFile: file._id });
    await ChatMessage.deleteMany({ codeFile: file._id });
    await CodeFile.deleteOne({ _id: file._id });

    res.json({ message: 'File deleted' });
  } catch (err) {
    console.error(err);
    if (err.name === 'CastError') {
      return res.status(400).json({ message: 'Invalid file ID format' });
    }
    res.status(500).json({ message: 'Server error' });
  }
});
module.exports = router;