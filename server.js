// 간단한 게시판 서버: Node.js 내장 모듈만 사용 (외부 패키지 불필요)
// 실행: node server.js  → http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- 데이터 저장 ----------
let db = { users: [], sessions: {}, posts: [], comments: [], seq: 0 };
if (fs.existsSync(DATA_FILE)) {
  try { db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch (e) { /* 손상 시 빈 DB */ }
}
function save() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
}
function nextId() { db.seq += 1; return db.seq; }

// ---------- 유틸 ----------
function hashPassword(pw, salt) {
  return crypto.scryptSync(pw, salt, 64).toString('hex');
}
function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}
// 토큰으로 현재 사용자 찾기 (없으면 null)
function currentUser(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return null;
  const sess = db.sessions[token];
  if (!sess) return null;
  const user = db.users.find((u) => u.id === sess.userId);
  return user ? { user, token } : null;
}
function publicUser(u) { return { id: u.id, username: u.username }; }
function authorName(id) {
  const u = db.users.find((x) => x.id === id);
  return u ? u.username : '(탈퇴한 사용자)';
}
function postView(p) {
  return {
    id: p.id, title: p.title, content: p.content,
    authorId: p.authorId, author: authorName(p.authorId),
    createdAt: p.createdAt, updatedAt: p.updatedAt,
    commentCount: db.comments.filter((c) => c.postId === p.id).length,
  };
}
function commentView(c) {
  return {
    id: c.id, postId: c.postId, content: c.content,
    authorId: c.authorId, author: authorName(c.authorId),
    createdAt: c.createdAt, updatedAt: c.updatedAt,
  };
}

// ---------- API ----------
async function handleApi(req, res, url) {
  const method = req.method;
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const me = currentUser(req);
  const body = ['POST', 'PUT'].includes(method) ? await readBody(req) : {};

  // 회원가입
  if (method === 'POST' && url.pathname === '/api/signup') {
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!/^[a-zA-Z0-9_가-힣]{2,20}$/.test(username)) return send(res, 400, { error: '아이디는 2~20자의 한글, 영문, 숫자, _ 만 가능합니다.' });
    if (password.length < 6) return send(res, 400, { error: '비밀번호는 6자 이상이어야 합니다.' });
    if (db.users.some((u) => u.username === username)) return send(res, 409, { error: '이미 사용 중인 아이디입니다.' });
    const salt = crypto.randomBytes(16).toString('hex');
    const user = { id: nextId(), username, salt, hash: hashPassword(password, salt), createdAt: new Date().toISOString() };
    db.users.push(user);
    save();
    return send(res, 201, { user: publicUser(user) });
  }

  // 로그인
  if (method === 'POST' && url.pathname === '/api/login') {
    const user = db.users.find((u) => u.username === String(body.username || ''));
    if (!user || hashPassword(String(body.password || ''), user.salt) !== user.hash) {
      return send(res, 401, { error: '아이디 또는 비밀번호가 올바르지 않습니다.' });
    }
    const token = crypto.randomBytes(32).toString('hex');
    db.sessions[token] = { userId: user.id, createdAt: new Date().toISOString() };
    save();
    return send(res, 200, { token, user: publicUser(user) });
  }

  // 로그아웃
  if (method === 'POST' && url.pathname === '/api/logout') {
    if (me) { delete db.sessions[me.token]; save(); }
    return send(res, 200, { ok: true });
  }

  // 현재 사용자
  if (method === 'GET' && url.pathname === '/api/me') {
    return send(res, 200, { user: me ? publicUser(me.user) : null });
  }

  // 글 목록 (공개)
  if (method === 'GET' && url.pathname === '/api/posts') {
    const list = [...db.posts].sort((a, b) => b.id - a.id).map(postView);
    return send(res, 200, { posts: list });
  }

  // 글 작성 (로그인 필요)
  if (method === 'POST' && url.pathname === '/api/posts') {
    if (!me) return send(res, 401, { error: '로그인이 필요합니다.' });
    const title = String(body.title || '').trim();
    const content = String(body.content || '').trim();
    if (!title || !content) return send(res, 400, { error: '제목과 내용을 입력하세요.' });
    const now = new Date().toISOString();
    const post = { id: nextId(), title, content, authorId: me.user.id, createdAt: now, updatedAt: now };
    db.posts.push(post);
    save();
    return send(res, 201, { post: postView(post) });
  }

  // 글 상세 (공개) / 수정·삭제 (작성자만)
  if (parts[1] === 'posts' && parts.length >= 3) {
    const id = Number(parts[2]);
    const post = db.posts.find((p) => p.id === id);
    if (!post) return send(res, 404, { error: '글을 찾을 수 없습니다.' });

    // 댓글 작성 / 댓글 목록: /api/posts/:id/comments
    if (parts[3] === 'comments') {
      if (method === 'GET') {
        const list = db.comments.filter((c) => c.postId === id).map(commentView);
        return send(res, 200, { comments: list });
      }
      if (method === 'POST') {
        if (!me) return send(res, 401, { error: '로그인이 필요합니다.' });
        const content = String(body.content || '').trim();
        if (!content) return send(res, 400, { error: '댓글 내용을 입력하세요.' });
        const now = new Date().toISOString();
        const c = { id: nextId(), postId: id, content, authorId: me.user.id, createdAt: now, updatedAt: now };
        db.comments.push(c);
        save();
        return send(res, 201, { comment: commentView(c) });
      }
    }

    if (method === 'GET' && parts.length === 3) {
      const comments = db.comments.filter((c) => c.postId === id).map(commentView);
      return send(res, 200, { post: postView(post), comments });
    }
    if (method === 'PUT' && parts.length === 3) {
      if (!me) return send(res, 401, { error: '로그인이 필요합니다.' });
      if (post.authorId !== me.user.id) return send(res, 403, { error: '본인이 쓴 글만 수정할 수 있습니다.' });
      const title = String(body.title || '').trim();
      const content = String(body.content || '').trim();
      if (!title || !content) return send(res, 400, { error: '제목과 내용을 입력하세요.' });
      Object.assign(post, { title, content, updatedAt: new Date().toISOString() });
      save();
      return send(res, 200, { post: postView(post) });
    }
    if (method === 'DELETE' && parts.length === 3) {
      if (!me) return send(res, 401, { error: '로그인이 필요합니다.' });
      if (post.authorId !== me.user.id) return send(res, 403, { error: '본인이 쓴 글만 삭제할 수 있습니다.' });
      db.posts = db.posts.filter((p) => p.id !== id);
      db.comments = db.comments.filter((c) => c.postId !== id);
      save();
      return send(res, 200, { ok: true });
    }
  }

  // 댓글 수정 / 삭제 (작성자만): /api/comments/:id
  if (parts[1] === 'comments' && parts.length === 3) {
    const id = Number(parts[2]);
    const c = db.comments.find((x) => x.id === id);
    if (!c) return send(res, 404, { error: '댓글을 찾을 수 없습니다.' });
    if (!me) return send(res, 401, { error: '로그인이 필요합니다.' });
    if (c.authorId !== me.user.id) return send(res, 403, { error: '본인이 쓴 댓글만 수정·삭제할 수 있습니다.' });
    if (method === 'PUT') {
      const content = String(body.content || '').trim();
      if (!content) return send(res, 400, { error: '댓글 내용을 입력하세요.' });
      Object.assign(c, { content, updatedAt: new Date().toISOString() });
      save();
      return send(res, 200, { comment: commentView(c) });
    }
    if (method === 'DELETE') {
      db.comments = db.comments.filter((x) => x.id !== id);
      save();
      return send(res, 200, { ok: true });
    }
  }

  return send(res, 404, { error: 'API를 찾을 수 없습니다.' });
}

// ---------- 정적 파일 ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
function serveStatic(res, url) {
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 400, { error: e.message || '요청을 처리할 수 없습니다.' });
  }
}).listen(PORT, '0.0.0.0', () => console.log(`게시판 실행 중: http://localhost:${PORT}`));
