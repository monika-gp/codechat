const AdmZip = require('adm-zip');

const MAX_ZIP_BYTES = 25 * 1024 * 1024; // refuse repos bigger than 25MB
const MAX_FILES = 150;
const MAX_FILE_BYTES = 100 * 1024;

const CODE_EXT = /\.(js|jsx|ts|tsx|py|java|cpp|c|go|rb|php|html|css|json|md)$/i;
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', '.git', '.next', '.cache',
  '__pycache__', 'venv', '.venv', 'target', 'public', 'assets',
]);
const SKIP_FILE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock)$|\.min\.(js|css)$|\.map$/i;

// "https://github.com/owner/repo(.git)(/tree/...)" -> { owner, repo } or null.
function parseRepoUrl(input) {
  let u;
  try {
    u = new URL(String(input).trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.hostname !== 'github.com') return null;
  const [owner, rawRepo] = u.pathname.split('/').filter(Boolean);
  const repo = rawRepo && rawRepo.replace(/\.git$/i, '');
  const ok = /^[A-Za-z0-9_.-]+$/;
  if (!owner || !repo || !ok.test(owner) || !ok.test(repo)) return null;
  return { owner, repo };
}

// Downloads the public repo as a zip and returns [{ path, content }] of source files only.
// Throws an Error with a user-friendly message.
async function fetchRepoFiles(owner, repo) {
  const res = await fetch(`https://codeload.github.com/${owner}/${repo}/zip/HEAD`, {
    headers: { 'User-Agent': 'codechat' },
    redirect: 'follow',
  });
  if (res.status === 404) throw new Error('Repo not found. Is it public?');
  if (res.status === 429) throw new Error('GitHub rate limit hit. Try again in a few minutes.');
  if (!res.ok) throw new Error(`GitHub returned ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_ZIP_BYTES) throw new Error('Repo is too big (over 25MB).');

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_ZIP_BYTES) throw new Error('Repo is too big (over 25MB).');

  const files = [];
  for (const entry of new AdmZip(buf).getEntries()) {
    if (entry.isDirectory) continue;
    const parts = entry.entryName.split('/').slice(1); // drop the "owner-repo-sha/" folder
    if (parts.length === 0) continue;
    const path = parts.join('/');
    if (parts.slice(0, -1).some((d) => SKIP_DIRS.has(d) || d.startsWith('.'))) continue;
    if (!CODE_EXT.test(path) || SKIP_FILE.test(path)) continue;
    if (entry.header.size > MAX_FILE_BYTES || entry.header.size === 0) continue;
    const data = entry.getData();
    if (data.includes(0)) continue; // binary
    files.push({ path, content: data.toString('utf-8') });
  }

  if (files.length === 0) throw new Error('No source files found in this repo.');
  // Keep the shallowest files first if the repo is huge.
  files.sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path));
  return { files: files.slice(0, MAX_FILES), truncated: files.length > MAX_FILES, total: files.length };
}

module.exports = { parseRepoUrl, fetchRepoFiles };
