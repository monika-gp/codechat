import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import api from '../api';

export default function Home() {
  const [files, setFiles] = useState([]);
  const [activeFile, setActiveFile] = useState(null);
  const [messages, setMessages] = useState([]);
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [filesLoading, setFilesLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [repoUrl, setRepoUrl] = useState('');
  const [importMsg, setImportMsg] = useState('');
  const [importing, setImporting] = useState(false);
  const navigate = useNavigate();

  const token = localStorage.getItem('token');
  const userEmail = localStorage.getItem('email');
  const authHeader = { headers: { Authorization: `Bearer ${token}` } };

  useEffect(() => {
    if (!token) {
      navigate('/login');
      return;
    }
    loadFiles();
  }, []);

  const loadFiles = async () => {
    setFilesLoading(true);
    try {
      const res = await api.get('/upload', authHeader);
      setFiles(res.data);
    } finally {
      setFilesLoading(false);
    }
  };

  const handleUpload = async (e) => {
    const files = Array.from(e.target.files);
    if (files.length === 0) return;

    setUploading(true);
    for (const file of files) {
      const relativePath = file.webkitRelativePath || '';
      const project = relativePath.includes('/') ? relativePath.split('/')[0] : 'Uploads';

      const formData = new FormData();
      formData.append('file', file);
      formData.append('project', project);
      try {
        await api.post('/upload', formData, {
          headers: { ...authHeader.headers, 'Content-Type': 'multipart/form-data' },
        });
      } catch (err) {
        console.error(`Failed to upload ${file.name}:`, err);
      }
    }
    setUploading(false);
    loadFiles();
  };

  const handleImport = async (e) => {
    e.preventDefault();
    if (!repoUrl.trim() || importing) return;
    setImporting(true);
    setImportMsg('downloading repo…');
    try {
      const { data } = await api.post('/github/import', { url: repoUrl.trim() }, authHeader);
      while (true) {
        await new Promise((r) => setTimeout(r, 1500));
        const st = (await api.get(`/github/status/${data.jobId}`, authHeader)).data;
        if (st.status === 'error') throw new Error(st.message);
        if (st.status === 'done') {
          setImportMsg(st.truncated ? `imported (first ${st.filesTotal} files only)` : 'imported');
          break;
        }
        setImportMsg(`indexing ${st.chunksDone}/${st.chunksTotal || '…'} chunks`);
      }
      setRepoUrl('');
      loadFiles();
    } catch (err) {
      setImportMsg(err.response?.data?.message || err.message || 'import failed');
    } finally {
      setImporting(false);
    }
  };

  const selectFile = async (file) => {
    setActiveFile(file);
    const res = await api.get(`/chat/${file._id}`, authHeader);
    setMessages(res.data);
  };

  // Clicking a project name chats with the whole project. The chat history is saved under the
  // project's first file, and the backend already searches every file of the project.
  const selectProject = async (project, projectFiles) => {
    const anchor = projectFiles[0];
    setActiveFile({ ...anchor, projectMode: true });
    const res = await api.get(`/chat/${anchor._id}`, authHeader);
    setMessages(res.data);
  };

  const handleAsk = async (e) => {
    e.preventDefault();
    if (!question.trim() || !activeFile) return;
    setLoading(true);
    const q = question;
    setQuestion('');
    try {
      const res = await api.post('/chat', { codeFileId: activeFile._id, question: q }, authHeader);
      setMessages(prev => [...prev, { question: q, answer: res.data.answer, sources: res.data.sources }]);
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = async (e, fileId) => {
    e.stopPropagation();
    if (!window.confirm('Delete this file and its chat history?')) return;
    await api.delete(`/upload/${fileId}`, authHeader);
    if (activeFile?._id === fileId) {
      setActiveFile(null);
      setMessages([]);
    }
    loadFiles();
  };

  const handleDeleteProject = async (e, project) => {
    e.stopPropagation();
    if (!window.confirm(`Delete the entire "${project}" project and all its files?`)) return;
    await api.delete(`/upload/project/${encodeURIComponent(project)}`, authHeader);
    if (activeFile?.project === project) {
      setActiveFile(null);
      setMessages([]);
    }
    loadFiles();
  };

  const handleLogout = () => {
    localStorage.removeItem('token');
    localStorage.removeItem('email');
    navigate('/login');
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <span className="topbar-logo">
          <img src="/favicon3.svg" alt="" className="logo-icon" />
          codechat
        </span>
        <div className="topbar-right">
          <span className="topbar-user">{userEmail}</span>
          <button className="logout-btn" onClick={handleLogout}>log out</button>
        </div>
      </header>
      <div className="home">
        <aside className="sidebar">
          <div className="sidebar-title">FILES</div>
          <div className="file-list">
            {filesLoading ? (
              <div className="sidebar-loading">loading files…</div>
            ) : (
              Object.entries(
                files.reduce((groups, f) => {
                  const key = f.project || 'Uploads';
                  (groups[key] = groups[key] || []).push(f);
                  return groups;
                }, {})
              ).map(([project, projectFiles]) => (
                <div key={project} className="project-group">
                  <div className="project-label-row">
                    <span
                      className={`project-label ${project !== 'Uploads' ? 'clickable' : ''} ${activeFile?.projectMode && activeFile.project === project ? 'active' : ''}`}
                      onClick={project !== 'Uploads' ? () => selectProject(project, projectFiles) : undefined}
                      title={project !== 'Uploads' ? 'chat with the whole project' : undefined}
                    >
                      {project}
                    </span>
                    <button className="delete-btn" onClick={(e) => handleDeleteProject(e, project)}>&times;</button>
                  </div>
                  {projectFiles.map(f => (
                    <div
                      key={f._id}
                      className={`file-item ${activeFile?._id === f._id && !activeFile.projectMode ? 'active' : ''}`}
                      onClick={() => selectFile(f)}
                    >
                      <span className="file-dot" />
                      <span className="file-name">{f.filename}</span>
                      <button className="delete-btn" onClick={(e) => handleDelete(e, f._id)}>&times;</button>
                    </div>
                  ))}
                </div>
              ))
            )}
          </div>
          <div className="upload-row">
            <label className={`upload-btn ${uploading ? 'disabled' : ''}`}>
              {uploading ? 'uploading…' : '+ files'}
              <input type="file" onChange={handleUpload} multiple hidden disabled={uploading} />
            </label>
            <label className={`upload-btn ${uploading ? 'disabled' : ''}`}>
              {uploading ? 'uploading…' : '+ folder'}
              <input type="file" onChange={handleUpload} multiple webkitdirectory="" hidden disabled={uploading} />
            </label>
          </div>
          <form className="repo-row" onSubmit={handleImport}>
            <input
              value={repoUrl}
              onChange={(e) => setRepoUrl(e.target.value)}
              placeholder="github.com/owner/repo"
              disabled={importing}
            />
            <button type="submit" disabled={importing || !repoUrl.trim()}>{importing ? '…' : 'import'}</button>
          </form>
          {importMsg && <div className="repo-msg">{importMsg}</div>}
        </aside>

        <main className="chat-panel">
          {!activeFile ? (
            <div className="empty-state">
              <div className="empty-state-icon">&gt;_</div>
              select a file or project, or import a repo, to start
            </div>
          ) : (
            <>
              <div className="chat-header">codechat &mdash; {activeFile.projectMode ? `${activeFile.project} (whole project)` : activeFile.filename}</div>
              <div className="chat-messages">
                {messages.map((m, i) => (
                  <div key={i} className="message-pair">
                    <div className="chat-question">&gt; {m.question}</div>
                    <div className="chat-answer">
                      <div className="markdown-answer"><ReactMarkdown>{m.answer}</ReactMarkdown></div>
                      {m.sources && <div className="chat-source">from {m.sources.join(', ')}</div>}
                    </div>
                  </div>
                ))}
                {loading && <div className="chat-question typing">thinking&hellip;</div>}
              </div>
              <form onSubmit={handleAsk} className="chat-input-row">
                <span>&gt;</span>
                <input
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  placeholder="ask about this code…"
                />
                <button type="submit" disabled={!question.trim()}>send</button>
              </form>
            </>
          )}
        </main>
      </div>
    </div>
  );
}