const deliverClient = require('./lib/client-delivery').createDelivery(require('./lib/store').dataDir);
const clientReleases = require('./lib/client-releases');
const resources = require('./lib/resources');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { WebSocketServer } = require('ws');
const Busboy = require('busboy');
const httpProxy = require('http-proxy');
const { load, save, hashPassword, verifyPassword, defaultPermissions, normalizeUser, updatePermissions, dataDir } = require('./lib/store');
const { publicCourse, getAssignment, makeEvaluation, makeVisibleEvaluation } = require('./lib/python-course');
const { localizeAnnouncement } = require('./lib/server-i18n');
const { GoRuleError } = require('./lib/go-engine');
const { GoService } = require('./lib/go-service');
const { KataGoManager } = require('./lib/katago');
const { createRecoveryRequest, consumeRecoveryRequest } = require('./lib/password-recovery');
const assistant = require('./lib/assistant');
const aiRecords = require('./lib/ai-records');
const chatService = require('./lib/chat-service');
const plannerService = require('./lib/planner');
const reminders = require('./lib/reminders');
const accountPolicy = require('./lib/account-policy');
const profiles = require('./lib/profiles'), messaging = require('./lib/messaging');
const webpush = require('web-push');
const adminButler = require('./lib/admin-butler');
const { priceWindow, safeOffPeakStart } = require('./lib/pricing');
const { generateReport } = require('./lib/health');
const { runReview } = require('./lib/maintenance');
const { getDatabase } = require('./lib/store');
const { BackupService } = require('./lib/backups');
const { JobScheduler } = require('./lib/jobs');
const security = require('./lib/security');
const { createOperationsApi } = require('./lib/operations-api');
const { createAiApi } = require('./lib/ai-api');
const aiSessions = require('./lib/ai-sessions'), aiTools = require('./lib/ai-tools');

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
// 开发目录使用 public/；发布压缩包把网页放在根目录，方便直接找到 index.html。
const nestedPublicDir = path.join(__dirname, 'public');
const publicDir = fs.existsSync(path.join(nestedPublicDir, 'index.html')) ? nestedPublicDir : __dirname;
const dataLock = require('./lib/service-lock').claim(dataDir);
const state = load();
const pushKeys = reminders.vapidKeys(dataDir);
webpush.setVapidDetails('https://polynomial-server.tail722ac8.ts.net/', pushKeys.publicKey, pushKeys.privateKey);
const assistantKey = process.env.DEEPSEEK_API_KEY || '';
const assistantModel = process.env.DEEPSEEK_MODEL || 'deepseek-flash';
let maintenanceReviewRunning = false;
let queuedChatRunning = false;
async function performMaintenanceReview(user, source = 'manual') {
  if (maintenanceReviewRunning) throw new Error('已有 AI 巡检正在运行');
  maintenanceReviewRunning = true;
  try {
    const report = generateReport(state, save, new Date(), source === 'manual');
    const review = await runReview({ state, save, user, key: assistantKey, model: assistantModel, report, source });
    if (review) { appendAudit({ user, action: 'assistant-maintenance-review', detail: `${review.status}; executed=${review.executedActions.map(item => item.id).join(',')}` }); save(state); }
    return review;
  } finally { maintenanceReviewRunning = false; }
}
const loginAttempts = new Map();
const recoveryAttempts = new Map();
const recoveryRequestAttempts = new Map();
const recoveryRequestByUser = new Map();
const feedbackAttempts = new Map();
const reminderTests = new Map();
const userPresence = new Map();
const notebookActivity = new Map();
const notebookSockets = new Map();
const learningRunsInFlight = new Set();
const learningLastRun = new Map();
const assignmentTestPasses = new Map();
const NOTEBOOK_CTL = '/usr/local/sbin/polynomial-notebookctl';
const uploadDir = path.join(dataDir, 'uploads');
const passwordRecoveryDir = path.join(dataDir, 'password-recovery');
const passwordRecoveryTty = process.env.PASSWORD_RECOVERY_TTY || '/dev/tty1';
const requestLanguage = req => String(req.headers['accept-language'] || '').toLowerCase().startsWith('en') ? 'en' : 'zh';
const clientAddress = req => {
  const remote = String(req.socket.remoteAddress || 'unknown');
  const trustedLocalProxy = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote);
  const forwarded = trustedLocalProxy ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  return (forwarded || remote).slice(0, 100);
};
const appendAudit = ({ user = null, action, req, success = true, detail = '' }) => {
  state.auditLogs.push({
    id: crypto.randomUUID(), userId: user?.id || null, username: user?.username || null,
    action: String(action).slice(0, 120), method: req?.method || null,
    path: req ? new URL(req.url, 'http://localhost').pathname.slice(0, 300) : null,
    address: req ? clientAddress(req) : null, userAgent: String(req?.headers?.['user-agent'] || '').slice(0, 500),
    success: Boolean(success), detail: String(detail || '').slice(0, 500), at: new Date().toISOString()
  });
  state.auditLogs = state.auditLogs.slice(-50_000);
};
const touchPresence = (user, req) => {
  if (user) userPresence.set(user.id, { lastSeenAt: new Date().toISOString(), address: clientAddress(req), userAgent: String(req.headers['user-agent'] || '').slice(0, 500) });
};
const showRecoveryCodeOnServer = (username, code, expiresAt) => {
  if (!/^\/dev\/tty\d+$/.test(passwordRecoveryTty)) throw new Error('PASSWORD_RECOVERY_TTY 必须是本机文字控制台设备');
  const expires = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(expiresAt));
  const notice = [
    '', '',
    '============================================================',
    '  POLYNOMIAL SERVER · 管理员密码恢复',
    `  管理员账号：${username}`,
    `  一次性恢复码：${code}`,
    `  有效期至（北京时间）：${expires}`,
    '  请在手机恢复页面输入；使用一次后立即失效。',
    '============================================================',
    ''
  ].join('\n');
  fs.appendFileSync(passwordRecoveryTty, notice, 'utf8');
};
fs.mkdirSync(uploadDir, { recursive: true });
const driveDir = path.join(dataDir, 'drive');
fs.mkdirSync(driveDir, { recursive: true });
const lexiconDir = path.join(__dirname, 'third_party', 'Sensitive-lexicon', 'Vocabulary');
function loadDefaultLexicon() {
  if (!fs.existsSync(lexiconDir)) return { root: new Map(), count: 0 };
  const words = new Set();
  for (const name of fs.readdirSync(lexiconDir)) {
    if (!name.endsWith('.txt')) continue;
    for (const line of fs.readFileSync(path.join(lexiconDir, name), 'utf8').split(/\r?\n/)) { const word = line.trim().toLowerCase(); if (word) words.add(word); }
  }
  const root = new Map();
  for (const word of words) { let node = root; for (const char of Array.from(word)) { if (!node.has(char)) node.set(char, new Map()); node = node.get(char); } node.terminal = true; }
  return { root, count: words.size };
}
const defaultLexicon = loadDefaultLexicon();

const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.webmanifest': 'application/manifest+json', '.ttf': 'font/ttf' };
const json = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
const cookies = req => {
  const result = Object.create(null);
  for (const part of String(req.headers.cookie || '').slice(0, 16384).split(';')) {
    const index = part.indexOf('='); if (index < 0) continue;
    try { result[decodeURIComponent(part.slice(0, index).trim())] = decodeURIComponent(part.slice(index + 1)); } catch {}
  }
  return result;
};
const currentUser = req => {
  const token = cookies(req).session;
  const session = state.sessions.find(s => s.token === token && new Date(s.expiresAt) > new Date());
  return session ? state.users.find(u => u.id === session.userId && u.active) : null;
};
const publicUser = u => ({ id: u.id, username: u.username, displayName: u.displayName, role: u.role, active: u.active, permissions: u.permissions, profile: profiles.view(u), driveQuotaMB: u.driveQuotaMB, createdAt: u.createdAt });
const allowed = accountPolicy.allowed;
const denyUnless = (res, user, permission, message = '此账号未开放该功能') => { if (allowed(user, permission)) return true; json(res, 403, { error: message }); return false; };
const goWss = new WebSocketServer({ noServer: true });
const broadcastGo = (data, targetIds = null) => {
  const payload = JSON.stringify(data), targets = targetIds ? new Set(targetIds) : null;
  goWss.clients.forEach(client => { if (client.readyState === 1 && (!targets || targets.has(client.user?.id))) client.send(payload); });
};
const kataGo = new KataGoManager(() => ({
  enabled: state.settings.goAiEnabled !== false,
  binary: state.settings.goKataGoBinary,
  model: state.settings.goKataGoModel,
  config: state.settings.goKataGoConfig,
  timeoutMs: Number(state.settings.goAiMoveTimeoutSeconds || 30) * 1000
}));
const goService = new GoService({ state, save, can: allowed, publicUser, kataGo, broadcast: broadcastGo });
const restartDisconnectAt = new Date().toISOString();
let restoredActiveGames = false;
for (const game of state.goGames.filter(item => ['active', 'scoring'].includes(item.status))) {
  game.disconnects ||= {};
  for (const userId of game.participantIds || []) {
    if (!game.disconnects[userId]) { game.disconnects[userId] = restartDisconnectAt; restoredActiveGames = true; }
  }
}
if (restoredActiveGames) save(state);

const notebookConfig = () => ({
  maxConcurrent: Number(state.settings.notebookMaxConcurrent) || 2,
  memoryMB: Number(state.settings.notebookMemoryMB) || 512,
  cpuMilli: Number(state.settings.notebookCpuMilli) || 1000,
  storageMB: Number(state.settings.notebookStorageMB) || 1024,
  quotaEnabled: state.settings.notebookQuotaEnabled !== false,
  idleMinutes: Number(state.settings.notebookIdleMinutes) || 30
});

async function notebookCtl(action, userId, ...args) {
  try {
    const { stdout } = await execFileAsync('/usr/bin/sudo', ['-n', NOTEBOOK_CTL, action, userId, ...args.map(String)], { timeout: 90_000, maxBuffer: 256 * 1024 });
    const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
    const result = JSON.parse(line || '{}');
    if (result.ip && net.isIP(result.ip) !== 4) throw new Error('Notebook 返回了无效地址');
    return result;
  } catch (error) {
    const detail = String(error.stderr || error.message || '').trim().split(/\r?\n/).at(-1);
    throw new Error(detail?.replace(/^ERROR:\s*/, '') || 'Notebook 服务暂时不可用');
  }
}

async function startNotebook(user) {
  const config = notebookConfig();
  const result = await notebookCtl('start', user.id, config.memoryMB, config.cpuMilli, config.storageMB, config.maxConcurrent, config.quotaEnabled ? 1 : 0);
  notebookActivity.set(user.id, Date.now());
  return { running: result.running, container: result.container, config };
}

async function stopNotebook(userId) {
  const result = await notebookCtl('stop', userId);
  notebookActivity.delete(userId);
  return result;
}

async function evaluateLearningCode(user, code, evaluation = null) {
  const source = String(code || '');
  if (!source.trim()) throw new Error('请输入要运行的 Python 代码');
  if (Buffer.byteLength(source, 'utf8') > 20_000) throw new Error('代码不能超过 20 KB');
  if (learningRunsInFlight.has(user.id)) throw new Error('当前账号已有代码正在运行');
  const now = Date.now(), last = learningLastRun.get(user.id) || 0;
  if (now - last < 800) throw new Error('运行过于频繁，请稍等片刻');
  learningLastRun.set(user.id, now);
  learningRunsInFlight.add(user.id);
  try {
    await startNotebook(user);
    const payload = Buffer.from(JSON.stringify({ mode: evaluation ? 'grade' : 'run', code: source, evaluation }), 'utf8').toString('base64');
    const result = await notebookCtl('evaluate', user.id, 8, payload);
    notebookActivity.set(user.id, Date.now());
    return {
      success: Boolean(result.success), passed: Number(result.passed || 0), total: Number(result.total || 0),
      failures: Array.isArray(result.failures) ? result.failures.slice(0, 3) : [], error: result.error ? String(result.error).slice(0, 500) : null,
      caseResults: Array.isArray(result.caseResults) ? result.caseResults.slice(0, 3).map(item => ({ test: Number(item.test || 0), actualRepr: String(item.actualRepr || '').slice(0, 500) })) : [],
      output: String(result.output || '').slice(0, 6000), runtimeMs: Math.max(0, Number(result.runtimeMs || 0)), memoryKB: Math.max(0, Number(result.memoryKB || 0))
    };
  } finally {
    learningRunsInFlight.delete(user.id);
  }
}

const submissionView = (submission, viewer, includeCode = false) => {
  const owner = state.users.find(user => user.id === submission.userId);
  return {
    id: submission.id, assignmentId: submission.assignmentId, success: submission.success, passed: submission.passed, total: submission.total,
    runtimeMs: submission.runtimeMs, memoryKB: submission.memoryKB, visibility: submission.visibility, submittedAt: submission.submittedAt,
    displayName: owner?.displayName || '已删除用户', username: owner?.username || 'deleted', own: viewer.id === submission.userId,
    ...(includeCode ? { code: submission.code, error: submission.error || null } : {})
  };
};

const notebookProxy = httpProxy.createProxyServer({ ws: true, xfwd: true, changeOrigin: true, proxyTimeout: 0, timeout: 0 });
notebookProxy.on('error', error => console.error('Notebook proxy error:', error.message));

function trackNotebookSocket(user, token, socket) {
  let sockets = notebookSockets.get(user.id);
  if (!sockets) { sockets = new Map(); notebookSockets.set(user.id, sockets); }
  sockets.set(socket, token);
  notebookActivity.set(user.id, Date.now());
  socket.on('data', () => notebookActivity.set(user.id, Date.now()));
  socket.on('close', () => { sockets.delete(socket); if (!sockets.size) notebookSockets.delete(user.id); });
}

function closeNotebookSockets(userId, token = null) {
  const sockets = notebookSockets.get(userId);
  if (!sockets) return;
  for (const [socket, socketToken] of sockets) if (!token || token === socketToken) socket.destroy();
}
const body = req => new Promise((resolve, reject) => {
  let chunks = [], bytes = 0, tooLarge = false; const maxBodyBytes = Math.max(64_000, (Number(state.settings.maxGameSaveKB) || 256) * 1024 + 2048, (Number(state.settings.goStudyMaxKB) || 512) * 1024 + 2048);
  req.on('data', chunk => {
    if (tooLarge) return;
    bytes += chunk.length;
    if (bytes > maxBodyBytes) { tooLarge = true; chunks = []; reject(new Error('请求超过后台设置的存储上限')); } else chunks.push(chunk);
  });
  req.on('aborted', () => reject(new Error('请求已中断')));
  req.on('error', reject);
  req.on('end', () => { if (tooLarge) return; try { const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('JSON 格式错误')); } });
});
const requireUser = (req, res, role) => {
  const user = currentUser(req);
  if (!user) { json(res, 401, { error: '请先登录' }); return null; }
  if (role && user.role !== role) { json(res, 403, { error: '权限不足' }); return null; }
  return user;
};
const conversationFor = (id, user) => {
  if (id === 'lobby') return { id: 'lobby', title: '聊天大厅', type: 'lobby', memberIds: state.users.filter(u => u.active).map(u => u.id) };
  const conversation = state.conversations.find(item => item.id === id);
  if (!conversation) return null;
  return user.role === 'admin' || conversation.memberIds.includes(user.id) ? conversation : null;
};
const publicConversation = item => ({ id: item.id, title: item.title, type: item.type, createdBy: item.createdBy, memberIds: item.memberIds, createdAt: item.createdAt });
const repairFileNameEncoding = name => {
  const value = String(name || 'file');
  if (!/[\u0080-\u00ff]/.test(value)) return value;
  const repaired = Buffer.from(value, 'latin1').toString('utf8');
  return repaired && !repaired.includes('\ufffd') ? repaired : value;
};
const safeFileName = name => path.basename(repairFileNameEncoding(name)).replace(/[\r\n"]/g, '_').slice(0, 180);
const removeStoredFile = file => { try { fs.unlinkSync(path.join(uploadDir, file.storedName)); } catch {} };
const removeDriveFile = file => { try { fs.unlinkSync(path.join(driveDir, file.storedName)); } catch {} };
const driveUsed = userId => state.driveFiles.filter(file => file.ownerId === userId && file.scope === 'private').reduce((sum, file) => sum + Number(file.size || 0), 0);
const canReadDriveFile = (user, file) => accountPolicy.isGuest(user) ? file.ownerId===user.id&&file.scope==='private' : user.role === 'admin' || (state.users.find(u=>u.id===file.ownerId)?.role!=='guest' && (file.ownerId === user.id || (file.scope === 'public' && allowed(user, 'viewPublicDrive') && allowed(user, 'downloadPublicDrive')) || state.driveShares.some(share => share.fileId === file.id && share.recipientId === user.id)));
const filterSensitiveText = text => {
  let value = String(text || '');
  if (state.settings.sensitiveWordSource === 'default' && defaultLexicon.count) {
    const original = Array.from(value), lower = Array.from(value.toLowerCase()), masked = new Array(original.length).fill(false); let found = false;
    for (let start = 0; start < lower.length; start++) { let node = defaultLexicon.root; for (let end = start; end < lower.length; end++) { node = node.get(lower[end]); if (!node) break; if (node.terminal) { found = true; if (state.settings.sensitiveWordMode === 'reject') return { error: '消息包含默认词库中的敏感词' }; for (let index = start; index <= end; index++) masked[index] = true; } } }
    return { text: found ? original.map((char, index) => masked[index] ? '*' : char).join('') : value };
  }
  const words = (state.settings.sensitiveWords || []).map(word => String(word).trim()).filter(Boolean);
  const found = words.find(word => value.toLowerCase().includes(word.toLowerCase()));
  if (!found) return { text: value };
  if (state.settings.sensitiveWordMode === 'reject') return { error: '消息包含管理员设置的敏感词' };
  for (const word of words) value = value.replace(new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '*'.repeat([...word].length));
  return { text: value };
};
const readUpload = (req, user, conversation) => new Promise((resolve, reject) => {
  const limit = Math.max(1, Number(state.settings.maxUploadMB) || 10) * 1024 * 1024;
  const parser = Busboy({ headers: req.headers, defParamCharset: 'utf8', limits: { files: 1, fileSize: limit, fields: 2 } });
  let result = null; let failure = null; let writePromise = Promise.resolve();
  parser.on('file', (_field, stream, info) => {
    const id = crypto.randomUUID(); const storedName = id;
    const destination = path.join(uploadDir, storedName); const output = fs.createWriteStream(destination, { mode: 0o600 });
    let size = 0; stream.on('data', chunk => { size += chunk.length; });
    stream.on('limit', () => { failure = new Error(`文件超过 ${state.settings.maxUploadMB} MB 限制`); });
    stream.pipe(output);
    writePromise = new Promise((done, fail) => { output.on('close', done); output.on('error', fail); });
    result = { id, storedName, originalName: safeFileName(info.filename), mimeType: String(info.mimeType || 'application/octet-stream').slice(0, 100), size, uploadedBy: user.id, conversationId: conversation.id, createdAt: new Date().toISOString() };
    stream.on('end', () => { if (result) result.size = size; });
  });
  parser.on('error', reject);
  parser.on('finish', async () => { try { await writePromise; if (failure) { if (result) removeStoredFile(result); return reject(failure); } if (!result) return reject(new Error('没有收到文件')); resolve(result); } catch (error) { reject(error); } });
  req.pipe(parser);
});
const readDriveUpload = (req, user, scope) => new Promise((resolve, reject) => {
  const limit = Math.max(1, Number(state.settings.maxUploadMB) || 10) * 1024 * 1024;
  const parser = Busboy({ headers: req.headers, defParamCharset: 'utf8', limits: { files: 1, fileSize: limit } });
  let result = null, failure = null, writePromise = Promise.resolve();
  parser.on('file', (_field, stream, info) => {
    const id = crypto.randomUUID(), storedName = id, destination = path.join(driveDir, storedName), output = fs.createWriteStream(destination, { mode: 0o600 }); let size = 0;
    stream.on('data', chunk => { size += chunk.length; }); stream.on('limit', () => { failure = new Error(`文件超过 ${state.settings.maxUploadMB} MB 限制`); }); stream.pipe(output);
    writePromise = new Promise((done, fail) => { output.on('close', done); output.on('error', fail); });
    result = { id, storedName, originalName: safeFileName(info.filename), mimeType: String(info.mimeType || 'application/octet-stream').slice(0, 100), size, ownerId: user.id, scope, createdAt: new Date().toISOString() };
    stream.on('end', () => { if (result) result.size = size; });
  });
  parser.on('error', reject); parser.on('finish', async () => { try { await writePromise; if (failure) { if (result) removeDriveFile(result); return reject(failure); } if (!result) return reject(new Error('没有收到文件')); resolve(result); } catch (error) { reject(error); } }); req.pipe(parser);
});

const parseList = (value, fallback = []) => Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\n,，]/).map(item => item.trim()).filter(Boolean) : fallback;
const safeNumberSetting = (value, min, max, label) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) throw new GoRuleError(`${label}必须在 ${min}–${max} 之间`, 'INVALID_SETTINGS');
  return number;
};
function sanitizeGoSettings(data) {
  const current = state.settings, boardSizes = [...new Set(parseList(data.goAllowedBoardSizes, current.goAllowedBoardSizes).map(Number).filter(value => [9, 13, 19].includes(value)))];
  if (!boardSizes.length) throw new GoRuleError('至少开放一个标准棋盘大小', 'INVALID_SETTINGS');
  const rules = [...new Set(parseList(data.goAllowedRules, current.goAllowedRules).filter(value => ['chinese', 'japanese'].includes(value)))];
  if (!rules.length) throw new GoRuleError('至少开放一种围棋规则', 'INVALID_SETTINGS');
  const koRules = [...new Set(parseList(data.goAllowedKoRules, current.goAllowedKoRules).filter(value => ['positional-superko', 'simple-ko'].includes(value)))];
  if (!koRules.length) throw new GoRuleError('至少开放一种劫规则', 'INVALID_SETTINGS');
  const timeSystems = [...new Set(parseList(data.goAllowedTimeSystems, current.goAllowedTimeSystems).filter(value => ['none', 'absolute', 'byoyomi'].includes(value)))];
  if (!timeSystems.length) throw new GoRuleError('至少开放一种计时方式', 'INVALID_SETTINGS');
  let profiles = data.goAiProfiles ?? current.goAiProfiles;
  if (typeof profiles === 'string') { try { profiles = JSON.parse(profiles); } catch { throw new GoRuleError('机器人难度 JSON 格式错误', 'INVALID_SETTINGS'); } }
  if (!Array.isArray(profiles) || !profiles.length || profiles.length > 12) throw new GoRuleError('机器人难度需要包含 1–12 个档位', 'INVALID_SETTINGS');
  profiles = profiles.map((item, index) => ({
    id: String(item.id || `profile-${index + 1}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 30),
    name: String(item.name || `难度 ${index + 1}`).trim().slice(0, 30), description: String(item.description || '').slice(0, 120),
    maxVisits: Math.round(safeNumberSetting(item.maxVisits, 1, 100000, '搜索访问次数')),
    maxTime: safeNumberSetting(item.maxTime, 0.05, 120, '单步思考时间'),
    candidatePool: Math.round(safeNumberSetting(item.candidatePool ?? ({ beginner: 10, easy: 5, medium: 2, strong: 1 }[item.id] || 1), 1, 20, '候选落点池'))
  }));
  if (profiles.some(item => !item.id) || new Set(profiles.map(item => item.id)).size !== profiles.length) throw new GoRuleError('机器人难度 id 必须非空且不能重复', 'INVALID_SETTINGS');
  const absolutePath = (value, fallback, label) => { const result = String(value ?? fallback).trim(); if (!path.isAbsolute(result) || result.includes('\0')) throw new GoRuleError(`${label}必须是绝对路径`, 'INVALID_SETTINGS'); return result.slice(0, 500); };
  const boardSkins = [...new Set(parseList(data.goBoardSkins, current.goBoardSkins).filter(value => ['walnut', 'bamboo', 'midnight'].includes(value)))];
  const stoneSkins = [...new Set(parseList(data.goStoneSkins, current.goStoneSkins).filter(value => ['classic', 'slate', 'flat'].includes(value)))];
  const defaultMainMinutes = Math.round(safeNumberSetting(data.goDefaultMainMinutes ?? current.goDefaultMainMinutes, 1, 1440, '默认基本时间'));
  const maxMainMinutes = Math.round(safeNumberSetting(data.goMaxMainMinutes ?? current.goMaxMainMinutes, 1, 1440, '最大基本时间'));
  if (defaultMainMinutes > maxMainMinutes) throw new GoRuleError('默认基本时间不能超过最大基本时间', 'INVALID_SETTINGS');
  return {
    goEnabled: data.goEnabled === undefined ? current.goEnabled !== false : Boolean(data.goEnabled),
    goAllowedBoardSizes: boardSizes,
    goDefaultBoardSize: boardSizes.includes(Number(data.goDefaultBoardSize)) ? Number(data.goDefaultBoardSize) : boardSizes[0],
    goAllowedRules: rules,
    goDefaultRules: rules.includes(data.goDefaultRules) ? data.goDefaultRules : rules[0],
    goAllowedKoRules: koRules,
    goDefaultKoRule: koRules.includes(data.goDefaultKoRule) ? data.goDefaultKoRule : koRules[0],
    goDefaultKomi: safeNumberSetting(data.goDefaultKomi ?? current.goDefaultKomi, -50, 50, '默认贴目'),
    goHandicapKomi: safeNumberSetting(data.goHandicapKomi ?? current.goHandicapKomi, -50, 50, '让子局贴目'),
    goMaxHandicap: Math.round(safeNumberSetting(data.goMaxHandicap ?? current.goMaxHandicap, 0, 9, '最大让子数')),
    goAllowedTimeSystems: timeSystems,
    goDefaultMainMinutes: defaultMainMinutes,
    goMaxMainMinutes: maxMainMinutes,
    goDefaultByoYomiSeconds: Math.round(safeNumberSetting(data.goDefaultByoYomiSeconds ?? current.goDefaultByoYomiSeconds, 5, 300, '默认读秒')),
    goDefaultByoYomiPeriods: Math.round(safeNumberSetting(data.goDefaultByoYomiPeriods ?? current.goDefaultByoYomiPeriods, 1, 10, '默认读秒次数')),
    goUndoDefault: data.goUndoDefault === 'none' ? 'none' : 'request',
    goMaxUndoRequests: Math.round(safeNumberSetting(data.goMaxUndoRequests ?? current.goMaxUndoRequests, 0, 20, '悔棋次数')),
    goInviteExpiryMinutes: Math.round(safeNumberSetting(data.goInviteExpiryMinutes ?? current.goInviteExpiryMinutes, 1, 1440, '邀请有效期')),
    goMaxPendingInvites: Math.round(safeNumberSetting(data.goMaxPendingInvites ?? current.goMaxPendingInvites, 1, 50, '待处理邀请数')),
    goDisconnectPolicy: ['continue', 'forfeit', 'void'].includes(data.goDisconnectPolicy) ? data.goDisconnectPolicy : current.goDisconnectPolicy,
    goDisconnectGraceSeconds: Math.round(safeNumberSetting(data.goDisconnectGraceSeconds ?? current.goDisconnectGraceSeconds, 10, 3600, '断线宽限时间')),
    goRecordDefaultVisibility: ['private', 'participants', 'public'].includes(data.goRecordDefaultVisibility) ? data.goRecordDefaultVisibility : current.goRecordDefaultVisibility,
    goSharedMaxParticipants: 2,
    goStudyMaxCount: Math.round(safeNumberSetting(data.goStudyMaxCount ?? current.goStudyMaxCount, 1, 500, '研究棋谱数量')),
    goStudyMaxKB: Math.round(safeNumberSetting(data.goStudyMaxKB ?? current.goStudyMaxKB, 32, 4096, '研究棋谱大小')),
    goAiEnabled: data.goAiEnabled === undefined ? current.goAiEnabled !== false : Boolean(data.goAiEnabled),
    goAiMaxConcurrent: 1,
    goAiMoveTimeoutSeconds: Math.round(safeNumberSetting(data.goAiMoveTimeoutSeconds ?? current.goAiMoveTimeoutSeconds, 5, 120, '引擎超时')),
    goAiResignWinrateThreshold: safeNumberSetting(data.goAiResignWinrateThreshold ?? current.goAiResignWinrateThreshold ?? 0.5, 0, 1, '自动认输胜率阈值'),
    goAiResignConsecutiveTurns: Math.round(safeNumberSetting(data.goAiResignConsecutiveTurns ?? current.goAiResignConsecutiveTurns ?? 12, 1, 100, '自动认输连续回合')),
    goScoreMaxVisits: Math.round(safeNumberSetting(data.goScoreMaxVisits ?? current.goScoreMaxVisits ?? 160, 1, 100000, '终局点目访问次数')),
    goScoreMaxTime: safeNumberSetting(data.goScoreMaxTime ?? current.goScoreMaxTime ?? 6, 0.05, 120, '终局点目时间'),
    goScoreForcedAfter: Math.round(safeNumberSetting(data.goScoreForcedAfter ?? current.goScoreForcedAfter ?? 3, 1, 20, '强制裁决次数')),
    goKataGoBinary: absolutePath(data.goKataGoBinary, current.goKataGoBinary, 'KataGo 程序路径'),
    goKataGoModel: absolutePath(data.goKataGoModel, current.goKataGoModel, 'KataGo 模型路径'),
    goKataGoConfig: absolutePath(data.goKataGoConfig, current.goKataGoConfig, 'KataGo 配置路径'),
    goAiProfiles: profiles,
    goBoardSkins: boardSkins.length ? boardSkins : ['walnut'], goStoneSkins: stoneSkins.length ? stoneSkins : ['classic'],
    goDefaultBoardSkin: boardSkins.includes(data.goDefaultBoardSkin) ? data.goDefaultBoardSkin : (boardSkins[0] || 'walnut'),
    goDefaultStoneSkin: stoneSkins.includes(data.goDefaultStoneSkin) ? data.goDefaultStoneSkin : (stoneSkins[0] || 'classic')
  };
}

function feedbackView(item) {
  const owner = item.userId ? state.users.find(user => user.id === item.userId) : null;
  return { ...item, displayName: owner?.displayName || item.displayName || '匿名用户', username: owner?.username || null };
}

function pruneFeedback() {
  const cutoff = Date.now() - Math.max(7, Number(state.settings.feedbackRetentionDays || 365)) * 86_400_000;
  const before = state.feedbackItems.length;
  state.feedbackItems = state.feedbackItems.filter(item => new Date(item.createdAt).getTime() >= cutoff);
  return state.feedbackItems.length !== before;
}

async function api(req, res, url) {
  const actor=currentUser(req);if(accountPolicy.denyRoute(actor,url,req.method))return json(res,403,{error:'访客功能仅限个人体验区，不开放与其他用户互动'});
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const origin = req.headers.origin;
    if (origin) {
      let sameOrigin = false;
      try { sameOrigin = new URL(origin).host === req.headers.host; } catch {}
      if (!sameOrigin) return json(res, 403, { error: '请求来源不匹配' });
    }
  }
  if (backups.busy && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !url.pathname.startsWith('/api/admin/operations/')) return json(res, 503, { error: '正在创建或验证备份，请稍后重试' });
  if (await openclawApi(req, res, url)) return;
  if (await aiApi(req, res, url)) return;
  if (await genshinLab(req, res, url)) return;
  if (await operationsApi(req, res, url)) return;
  if (url.pathname === '/api/health' && req.method === 'GET') return json(res, 200, { ok: true, version: require('./package.json').version });
  const clientDeliveryMatch = url.pathname.match(/^\/api\/client\/delivery\/(Polynomial-[A-Za-z0-9_.-]+)$/);
  if (clientDeliveryMatch && req.method === 'PUT') { const result = await deliverClient(req, clientDeliveryMatch[1]); return json(res, result.status, result); }
  if (url.pathname === '/api/client/releases' && req.method === 'GET') return json(res, 200, { uiVersion: require('./package.json').version, ...clientReleases.manifest(state) });
  if (url.pathname === '/api/client/update' && req.method === 'GET') { try { return json(res, 200, clientReleases.checkUpdate(state, url.searchParams)); } catch (error) { return json(res, 400, { error: error.message }); } }
  const clientReleaseMatch = url.pathname.match(/^\/api\/client\/releases\/([^/]+)$/);
  if (clientReleaseMatch && req.method === 'PATCH') { if (!requireUser(req, res, 'admin')) return; try { const release = clientReleases.update(state, clientReleaseMatch[1], await body(req)); save(state); return json(res, 200, { release }); } catch (error) { return json(res, 400, { error: error.message }); } }
  if (url.pathname === '/api/downloads' && req.method === 'GET') return json(res, 200, { releases: clientReleases.manifest(state), resources: (state.resourceDownloads || []).filter(item=>!accountPolicy.isGuest(actor)||item.category==='client').map(item => resources.view(state, item)).filter(Boolean) });
  if (url.pathname === '/api/downloads' && req.method === 'POST') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return;
    try { const payload = await body(req), file = state.driveFiles.find(item => item.id === payload.fileId && item.scope === 'public'); if (!file) throw new Error('文件不存在'); payload.sha256 = await require('./lib/backups').digest(path.join(driveDir, file.storedName)); const item = resources.publish(state, payload, admin.id); save(state); return json(res, 201, { resource: item }); } catch (error) { return json(res, 400, { error: error.message }); }
  }
  const resourceContent = url.pathname.match(/^\/api\/downloads\/([a-f0-9-]+)\/content$/);
  if (resourceContent && ['GET','HEAD'].includes(req.method)) {
    const item = (state.resourceDownloads || []).find(entry => entry.id === resourceContent[1]);
    if(accountPolicy.isGuest(actor)&&item?.category!=='client')return json(res,403,{error:'访客不能访问共享资源'});
    if (item?.category === 'client' && state.clientReleases?.find(release => release.version === item.version)?.status === 'withdrawn') return json(res, 410, { error: '此客户端版本已停止分发，请选择推荐版本' });
    if (item?.category === 'client' && ['planned','building'].includes(state.clientReleases?.find(release => release.version === item.version)?.status)) return json(res, 409, { error: '此版本尚未开放下载' });
    const file = item && state.driveFiles.find(entry => entry.id === item.fileId && entry.scope === 'public');
    if (!file || !/^[a-f0-9-]+$/.test(file.storedName)) return json(res, 404, { error: '资源不存在或已下架' });
    const target = path.join(driveDir, file.storedName); if (!fs.existsSync(target)) return json(res, 404, { error: '资源文件不存在' });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(target).size, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.originalName)}`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }); if(req.method==='HEAD')return res.end(); const stream=fs.createReadStream(target);stream.on('error',()=>res.destroy());return stream.pipe(res);
  }
  const resourceMatch = url.pathname.match(/^\/api\/downloads\/([a-f0-9-]+)$/);
  if (resourceMatch && req.method === 'DELETE') { if (!requireUser(req, res, 'admin')) return; state.resourceDownloads = (state.resourceDownloads || []).filter(item => item.id !== resourceMatch[1]); save(state); return json(res, 200, { ok: true }); }
  if (url.pathname === '/api/login' && req.method === 'POST') {
    const ip = clientAddress(req);
    const recent = (loginAttempts.get(ip) || []).filter(t => Date.now() - t < 10 * 60_000);
    if (recent.length >= 10) return json(res, 429, { error: '尝试次数过多，请稍后再试' });
    const data = await body(req);
    const user = state.users.find(u => u.username.toLowerCase() === String(data.username || '').trim().toLowerCase() && u.active);
    if (!user || !verifyPassword(String(data.password || ''), user.passwordHash)) {
      recent.push(Date.now()); loginAttempts.set(ip, recent);
      appendAudit({ action: 'login-failed', req, success: false, detail: String(data.username || '').trim() }); save(state);
      return json(res, 401, { error: '账号或密码错误' });
    }
    // A correct password awaiting its second factor is a challenge, not a failed login.
    if (user.mfa?.enabled && !String(data.code || '').trim()) {
      return json(res, 401, { error: '请输入验证器中的六位验证码，或使用一次性恢复码', totpRequired: true });
    }
    if (!security.verifyFactor(user, data.code)) {
      recent.push(Date.now()); loginAttempts.set(ip, recent);
      appendAudit({ action: 'login-failed', req, success: false, detail: `${user.username}; MFA required or invalid` }); save(state);
      return json(res, 401, { error: '请输入验证器中的六位验证码，或使用一次性恢复码', totpRequired: true });
    }
    const token = crypto.randomBytes(32).toString('hex');
    state.sessions = state.sessions.filter(s => new Date(s.expiresAt) > new Date());
    state.sessions.push({ token, userId: user.id, address: ip, userAgent: String(req.headers['user-agent'] || '').slice(0, 500), createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString() });
    touchPresence(user, req); appendAudit({ user, action: 'login', req });
    save(state);
    res.setHeader('Set-Cookie', `session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${process.env.COOKIE_SECURE === 'true' ? '; Secure' : ''}`);
    return json(res, 200, { user: publicUser(user) });
  }
  if (url.pathname === '/api/password-recovery' && req.method === 'POST') {
    const ip = clientAddress(req);
    const recent = (recoveryAttempts.get(ip) || []).filter(time => Date.now() - time < 15 * 60_000);
    if (recent.length >= 10) return json(res, 429, { error: '尝试次数过多，请稍后再试' });
    recent.push(Date.now()); recoveryAttempts.set(ip, recent);
    const data = await body(req), username = String(data.username || '').trim(), password = String(data.password || '');
    const user = state.users.find(item => item.username.toLowerCase() === username.toLowerCase() && item.role === 'admin' && item.active);
    if (security.passwordError(password, 'admin')) return json(res, 400, { error: security.passwordError(password, 'admin') });
    if (!user || !consumeRecoveryRequest(passwordRecoveryDir, username, data.code).ok) {
      appendAudit({ action: 'password-recovery-failed', req, success: false, detail: username }); save(state);
      return json(res, 400, { error: '恢复信息无效或已过期，请在服务器上重新生成恢复码' });
    }
    user.passwordHash = hashPassword(password);
    state.sessions = state.sessions.filter(session => session.userId !== user.id);
    wss.clients.forEach(client => { if (client.user?.id === user.id) client.close(4003, 'password changed'); });
    goWss.clients.forEach(client => { if (client.user?.id === user.id) client.close(4003, 'password changed'); });
    appendAudit({ user, action: 'password-recovered', req }); save(state);
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/password-recovery/request' && req.method === 'POST') {
    const ip = clientAddress(req), now = Date.now();
    const recent = (recoveryRequestAttempts.get(ip) || []).filter(time => now - time < 60 * 60_000);
    if (recent.length >= 3) return json(res, 429, { error: '申请次数过多，请一小时后再试' });
    recent.push(now); recoveryRequestAttempts.set(ip, recent);
    const data = await body(req), username = String(data.username || '').trim();
    const user = state.users.find(item => item.username.toLowerCase() === username.toLowerCase() && item.role === 'admin' && item.active);
    if (user && now - (recoveryRequestByUser.get(user.id) || 0) >= 60_000) {
      try {
        const recovery = createRecoveryRequest(passwordRecoveryDir, user.username, { now });
        showRecoveryCodeOnServer(user.username, recovery.code, recovery.expiresAt);
        recoveryRequestByUser.set(user.id, now);
        appendAudit({ user, action: 'password-recovery-requested', req }); save(state);
      } catch (error) {
        console.error('Password recovery display error:', error.message);
      }
    }
    return json(res, 200, { ok: true, message: '如果账号可以恢复，恢复码已显示在服务器电脑屏幕上' });
  }
  if (url.pathname === '/api/logout' && req.method === 'POST') {
    const token = cookies(req).session;
    const session = state.sessions.find(item => item.token === token);
    const logoutUser = session ? state.users.find(item => item.id === session.userId) : null;
    state.sessions = state.sessions.filter(s => s.token !== token); if (logoutUser) appendAudit({ user: logoutUser, action: 'logout', req }); save(state);
    if (session) closeNotebookSockets(session.userId, token);
    if (session) goWss.clients.forEach(client => { if (client.sessionToken === token) client.close(4000, 'logout'); });
    res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/me' && req.method === 'GET') {
    const user = currentUser(req); return json(res, 200, { user: user ? publicUser(user) : null });
  }
  if (url.pathname === '/api/workspace' && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return;
    const sessionsChanged = aiSessions.ensure(state, user); const activeSession = aiSessions.get(state, user, url.searchParams.get('sessionId')); if (sessionsChanged) save(state);
    return json(res, 200, { user: publicUser(user), guestTrial: accountPolicy.isGuest(user)?{limits:assistant.limits(state,user).user,usage:assistant.usage(state,user.id),driveMB:user.driveQuotaMB}:null, preferences: require('./lib/personal-space').preferences(user), ai: { sessions: aiSessions.list(state, user), activeSessionId: activeSession.id, tools: aiTools.visibleCatalog(user), templates: aiTools.list(state, user) }, assistant: { enabled: state.settings.assistantEnabled === true, configured: Boolean(assistantKey), allowed: allowed(user, 'accessAssistant'), reviewFrequency: user.role === 'admin' ? state.settings.assistantReviewFrequency : undefined, model: assistantModel, pricing: user.role === 'admin' ? priceWindow(new Date(), assistantModel) : { peak: priceWindow(new Date(), assistantModel).peak }, limits: user.role === 'admin' ? assistant.limits(state, user) : undefined, usage: user.role === 'admin' ? assistant.usage(state, user.id) : undefined, queue: state.assistantQueuedChats.filter(item => item.userId === user.id).slice(-20).map(({ id, sessionId, status, message, error, createdAt, completedAt, attachment }) => ({ id, sessionId, status, message: message || null, error, createdAt, completedAt, attachmentName: attachment?.name || null })) }, planner: plannerService.listItems(state, user), brief: plannerService.dailyBrief(state, user), chats: state.assistantChats.filter(item => item.userId === user.id && item.sessionId === activeSession.id).slice(-60), health: user.role === 'admin' ? state.healthReports.slice(0, 7) : [] });
  }
  if (url.pathname === '/api/workspace/reminders' && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return;
    return json(res, 200, { publicKey: pushKeys.publicKey, subscriptions: (state.pushSubscriptions || []).filter(item => item.userId === user.id).map(item => item.endpoint), deliveries: (state.reminderDeliveries || []).filter(item => item.userId === user.id).slice(-20).map(({ endpoint, ...row }) => row) });
  }
  if (url.pathname === '/api/workspace/reminders/test' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return;
    const previous = reminderTests.get(user.id) || 0;
    if (Date.now() - previous < 60000) return json(res, 429, { error: '请一分钟后再次测试' });
    reminderTests.set(user.id, Date.now());
    try { await reminders.testNotification({ state, user, endpoint: String((await body(req)).endpoint || '') }); return json(res, 200, { ok: true }); }
    catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (url.pathname === '/api/workspace/reminders' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return;
    try { reminders.subscribe(state, save, user, (await body(req)).subscription); return json(res, 200, { ok: true }); }
    catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (url.pathname === '/api/workspace/reminders' && req.method === 'DELETE') {
    const user = requireUser(req, res); if (!user) return;
    reminders.unsubscribe(state, save, user, String((await body(req)).endpoint || ''));
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/workspace/brief/seen' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return;
    plannerService.markBriefSeen(state, save, user);
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/workspace/planner' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessPlanner')) return;
    try { const item = plannerService.createItem(state, save, user, await body(req)); return json(res, 201, { item }); }
    catch (error) { return json(res, /最多/.test(error.message) ? 429 : 400, { error: error.message }); }
  }
  const plannerMatch = url.pathname.match(/^\/api\/workspace\/planner\/([a-f0-9-]+)$/);
  if (plannerMatch && ['PATCH', 'DELETE'].includes(req.method)) {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessPlanner')) return;
    const index = state.plannerItems.findIndex(item => item.id === plannerMatch[1] && item.userId === user.id);
    if (index < 0) return json(res, 404, { error: '事项不存在' });
    if (req.method === 'DELETE') { state.plannerItems.splice(index, 1); save(state); }
    else {
      const data = await body(req);
      if (!['title', 'dueAt', 'done', 'scheduled'].some(key => Object.hasOwn(data, key))) return json(res, 400, { error: '没有可修改的事项内容' });
      try { plannerService.updateItem(state, save, user, plannerMatch[1], data); }
      catch (error) { return json(res, error.code === 'CONFLICT' ? 409 : 400, { error: error.message }); }
    }
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/workspace/assistant' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessAssistant')) return;
    if (!state.settings.assistantEnabled || !assistantKey) return json(res, 503, { error: 'AI 服务尚未启用或配置 API 密钥' });
    const data = await body(req), message = chatService.validateMessage(data.message);
    const window = priceWindow(new Date(), assistantModel);
    if (window.peak && data.sendMode !== 'now') {
      const queued = chatService.queueChat(state, save, user, message, new Date(), { sessionId: data.sessionId, attachment: data.attachment });
      return json(res, 202, { queued, pricing: user.role === 'admin' ? window : { peak: window.peak } });
    }
    try { const reply = await chatService.sendChat({ state, save, user, value: message, key: assistantKey, model: assistantModel, sessionId: data.sessionId, attachment: data.attachment }); return json(res, 200, { reply, usage: user.role === 'admin' ? assistant.usage(state, user.id) : undefined, pricing: user.role === 'admin' ? window : { peak: window.peak } }); }
    catch (error) { return json(res, error.code === 'AI_LIMIT' ? 429 : error.status || 502, { error: error.message }); }
  }
  const queuedChatMatch = url.pathname.match(/^\/api\/workspace\/assistant\/queue\/([a-f0-9-]+)$/);
  if (queuedChatMatch && req.method === 'DELETE') {
    const user = requireUser(req, res); if (!user) return;
    const index = state.assistantQueuedChats.findIndex(item => item.id === queuedChatMatch[1] && item.userId === user.id && item.status === 'pending');
    if (index < 0) return json(res, 404, { error: '排队消息不存在或已开始发送' });
    state.assistantQueuedChats.splice(index, 1); save(state); return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/admin/assistant/records' && req.method === 'GET') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return;
    try { const result = aiRecords.list(state, url.searchParams); appendAudit({ user: admin, action: 'ai-records-view', req, detail: `${result.date}; user=${url.searchParams.get('userId') || 'all'}; page=${result.page}` }); save(state); return json(res, 200, result); }
    catch (error) { return json(res, 400, { error: error.message }); }
  }
  const aiRecordMatch = url.pathname.match(/^\/api\/admin\/assistant\/records\/([a-f0-9-]+)$/);
  if (aiRecordMatch && req.method === 'GET') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return;
    const record = aiRecords.detail(state, aiRecordMatch[1]); if (!record) return json(res, 404, { error: '记录不存在或已过保存期' });
    appendAudit({ user: admin, action: 'ai-record-detail-view', req, detail: record.id }); save(state); return json(res, 200, { record });
  }
  if (url.pathname === '/api/admin/assistant/legacy-chats' && req.method === 'GET') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return;
    try {
      const report = aiRecords.list(state, url.searchParams), userId = url.searchParams.get('userId');
      if (!userId) return json(res, 400, { error: '请先选择一位用户' });
      const chats = state.assistantChats.filter(r => !r.usageRecordId && r.userId === userId && new Date(r.at) >= new Date(report.windowStart) && new Date(r.at) < new Date(report.windowEndExclusive)).map(({ role, content, at }) => ({ role, content, at }));
      appendAudit({ user: admin, action: 'ai-legacy-chats-view', req, detail: `${report.date}; user=${userId}` }); save(state); return json(res, 200, { chats });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (url.pathname === '/api/admin/assistant' && req.method === 'GET') {
    if (!requireUser(req, res, 'admin')) return;
    return json(res, 200, { settings: Object.fromEntries(Object.entries(state.settings).filter(([key]) => key.startsWith('assistant'))), configured: Boolean(assistantKey), model: assistantModel, pricing: priceWindow(new Date(), assistantModel), queuedCount: state.assistantQueuedChats.filter(item => item.status === 'pending').length, globalUsage: assistant.usage(state), users: state.users.map(user => ({ id: user.id, username: user.username, displayName: user.displayName, role: user.role, allowed: allowed(user, 'accessAssistant'), limits: assistant.limits(state, user).user, overrides: user.assistantLimits || {}, usage: assistant.usage(state, user.id) })), reports: state.healthReports.slice(0, 14), reviews: state.assistantReviews.slice(0, 14), reviewRunning: maintenanceReviewRunning });
  }
  if (url.pathname === '/api/admin/assistant' && req.method === 'PATCH') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return;
    Object.assign(state.settings, assistant.validateSettings(await body(req))); save(state);
    if (state.settings.assistantEnabled) maybeAutoReview().catch(error => console.error('AI maintenance review error:', error.message));
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/admin/assistant/review' && req.method === 'POST') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return;
    if (!assistantKey || !state.settings.assistantEnabled) return json(res, 503, { error: '请先配置 API 密钥并开启 AI 对话' });
    const result = await scheduler.tick({ id: 'review', manual: true, user: admin });
    if (!result) return json(res, 409, { error: '已有后台任务正在执行，请稍后重试' });
    const review = state.assistantReviews.find(row => row.id === result.resultId);
    return json(res, result.status === 'completed' ? 200 : 502, { review, error: result.error });
  }
  if (url.pathname === '/api/admin/butler' && req.method === 'GET') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return;
    return json(res, 200, { chats: state.adminButlerChats.filter(item => item.adminId === admin.id).slice(-30), actions: state.adminButlerActions.filter(item => item.adminId === admin.id).slice(-30).map(item => adminButler.actionView(item, state.users)) });
  }
  if (url.pathname === '/api/admin/butler' && req.method === 'POST') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return;
    const data = await body(req), message = String(data.message || '').trim();
    if (!message || message.length > 1000) return json(res, 400, { error: '请输入 1–1000 字的问题' });
    const now = Date.now();
    const onlineCount = state.users.filter(user => user.active && (now - new Date(userPresence.get(user.id)?.lastSeenAt || 0).getTime() < 120_000 || [...goWss.clients, ...wss.clients].some(client => client.readyState === 1 && client.user?.id === user.id))).length;
    let result = adminButler.localAnswer({ message, state, onlineCount, admin, report: /服务器|内存|磁盘|负载|异常|巡检|状况/.test(message) ? generateReport(state, save, new Date(), true) : null });
    if (!result) {
      if (!assistantKey || !state.settings.assistantEnabled) return json(res, 503, { error: 'AI 管家需要先开启 DeepSeek；在线人数和登录记录查询仍可用' });
      const report = generateReport(state, save, new Date(), true), review = state.assistantReviews.find(item => item.status === 'completed');
      const context = { at: new Date().toISOString(), activeAccounts: state.users.filter(user => user.active).length, recentlyActiveAccounts: onlineCount, report: report ? { day: report.day, windowStart: report.windowStart, windowEnd: report.windowEnd, severity: report.severity, notes: report.notes, loginSuccess: report.loginSuccess, loginFailed: report.loginFailed, memory: report.memory, disk: report.disk, loadAverage: report.loadAverage, systemLogin: report.systemLogin } : null, aiReview: review ? { day: review.day, summary: review.summary, risk: review.risk } : null };
      try { result = await adminButler.answerWithAi({ state, save, admin, message, context, key: assistantKey, model: assistantModel }); }
      catch (error) { return json(res, error.code === 'AI_LIMIT' ? 429 : 502, { error: error.message }); }
    }
    const entry = { id: crypto.randomUUID(), adminId: admin.id, message: /密码/.test(message) ? '请求修改账号密码（内容不保留）' : message, reply: result.reply, link: result.link || null, actionId: result.action?.id || null, factsAt: result.factsAt || new Date().toISOString(), windowStart: result.windowStart || null, windowEnd: result.windowEnd || null, source: result.source || 'AI 根据提供的汇总指标回答', at: new Date().toISOString() };
    state.adminButlerChats.push(entry); state.adminButlerChats = state.adminButlerChats.slice(-300); save(state);
    return json(res, 200, { entry, action: result.action ? adminButler.actionView(result.action, state.users) : null });
  }
  const butlerActionMatch = url.pathname.match(/^\/api\/admin\/butler\/actions\/([a-f0-9-]+)\/(confirm|cancel)$/);
  if (butlerActionMatch && req.method === 'POST') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return;
    const action = state.adminButlerActions.find(item => item.id === butlerActionMatch[1] && item.adminId === admin.id && item.status === 'pending');
    if (!action || Date.now() - new Date(action.createdAt).getTime() >= 10 * 60_000) return json(res, 404, { error: '操作已过期，请重新向管家提出请求' });
    if (butlerActionMatch[2] === 'cancel') { action.status = 'cancelled'; appendAudit({ user: admin, action: 'butler-action-cancel', req, detail: action.id }); save(state); return json(res, 200, { ok: true }); }
    const target = state.users.find(item => item.id === action.targetId && item.active && item.role === 'member');
    if (!target || !Object.hasOwn(adminButler.permissionLabels, action.permission)) return json(res, 409, { error: '账号或权限已变化，请重新提出请求' });
    if ((target.permissions?.[action.permission] === true) !== action.expectedValue) return json(res, 409, { error: '权限在核对后发生变化，请重新提出请求' });
    target.permissions = updatePermissions(target.permissions, { [action.permission]: action.value });
    if (action.permission === 'accessChat' && !action.value) wss.clients.forEach(client => { if (client.user?.id === target.id) client.close(4002, 'chat access disabled'); });
    action.status = 'confirmed'; action.confirmedAt = new Date().toISOString();
    appendAudit({ user: admin, action: 'butler-permission-change', req, detail: `${target.username} ${action.permission}=${action.value}` }); save(state);
    return json(res, 200, { ok: true, user: publicUser(target) });
  }
  const assistantUserMatch = url.pathname.match(/^\/api\/admin\/assistant\/users\/([a-f0-9-]+)$/);
  if (assistantUserMatch && req.method === 'PATCH') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return;
    const target = state.users.find(item => item.id === assistantUserMatch[1]); if (!target) return json(res, 404, { error: '用户不存在' });
    const data = await body(req); target.assistantLimits = { ...(target.assistantLimits || {}), ...assistant.validateUserLimits(data.limits || {}) };
    if (typeof data.allowed === 'boolean' && target.role !== 'admin') target.permissions.accessAssistant = data.allowed;
    appendAudit({ user: admin, action: 'assistant-limit-change', req, detail: target.username }); save(state); return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/admin/health/run' && req.method === 'POST') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return;
    const result = await scheduler.tick({ id: 'health', manual: true, user: admin });
    if (!result) return json(res, 409, { error: '已有后台任务正在执行，请稍后重试' });
    return json(res, result.status === 'completed' ? 200 : 502, { report: state.healthReports.find(row => row.id === result.resultId), error: result.error });
  }
  if (url.pathname === '/api/feedback/config' && req.method === 'GET') {
    return json(res, 200, { enabled: state.settings.feedbackEnabled !== false, anonymousEnabled: state.settings.feedbackAnonymousEnabled !== false });
  }
  if (url.pathname === '/api/feedback' && req.method === 'POST') {
    if (state.settings.feedbackEnabled === false) return json(res, 403, { error: '问题反馈暂时关闭' });
    const user = currentUser(req);
    if (!user && state.settings.feedbackAnonymousEnabled === false) return json(res, 401, { error: '请登录后提交反馈' });
    const attemptKey = user ? `user:${user.id}` : `ip:${clientAddress(req)}`, recent = (feedbackAttempts.get(attemptKey) || []).filter(value => Date.now() - value < 3600_000);
    if (recent.length >= Number(state.settings.feedbackMaxPerHour || 5)) return json(res, 429, { error: '提交过于频繁，请稍后再试' });
    const data = await body(req), title = String(data.title || '').trim(), description = String(data.description || '').trim();
    if (title.length < 2 || description.length < 5) return json(res, 400, { error: '请填写简短标题和较完整的问题描述' });
    const category = ['bug', 'suggestion', 'account', 'content', 'performance', 'other'].includes(data.category) ? data.category : 'other';
    const item = {
      id: crypto.randomUUID(), userId: user?.id || null, displayName: user?.displayName || '匿名用户', category,
      title: title.slice(0, 120), description: description.slice(0, 5000), contact: String(data.contact || '').trim().slice(0, 200),
      pagePath: String(data.pagePath || '/').slice(0, 500), userAgent: String(data.userAgent || req.headers['user-agent'] || '').slice(0, 500),
      status: 'new', priority: 'normal', adminNote: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    state.feedbackItems.push(item); state.feedbackItems = state.feedbackItems.slice(-20_000); recent.push(Date.now()); feedbackAttempts.set(attemptKey, recent); save(state);
    return json(res, 201, { feedback: feedbackView(item) });
  }
  if (url.pathname === '/api/admin/feedback/settings' && req.method === 'PATCH') {
    if (!requireUser(req, res, 'admin')) return;
    const data = await body(req), maxPerHour = Number(data.feedbackMaxPerHour), retentionDays = Number(data.feedbackRetentionDays);
    if (!Number.isSafeInteger(maxPerHour) || maxPerHour < 1 || maxPerHour > 100) return json(res, 400, { error: '每小时反馈上限必须是 1–100 之间的整数' });
    if (!Number.isSafeInteger(retentionDays) || retentionDays < 7 || retentionDays > 3650) return json(res, 400, { error: '反馈保留天数必须是 7–3650 之间的整数' });
    Object.assign(state.settings, { feedbackEnabled: Boolean(data.feedbackEnabled), feedbackAnonymousEnabled: Boolean(data.feedbackAnonymousEnabled), feedbackMaxPerHour: maxPerHour, feedbackRetentionDays: retentionDays });
    pruneFeedback(); save(state); return json(res, 200, { settings: state.settings });
  }
  if (url.pathname === '/api/admin/activity' && req.method === 'GET') {
    if (!requireUser(req, res, 'admin')) return;
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1), pageSize = 30;
    const userId = String(url.searchParams.get('userId') || ''), query = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const logs = state.auditLogs.filter(item => (!userId || item.userId === userId) && (!query || `${item.username || ''} ${item.action} ${item.path || ''} ${item.address || ''} ${item.detail || ''}`.toLowerCase().includes(query))).reverse();
    const now = Date.now();
    const users = state.users.map(user => {
      const presence = userPresence.get(user.id), sessions = state.sessions.filter(session => session.userId === user.id && new Date(session.expiresAt) > new Date());
      const liveSocket = [...goWss.clients, ...wss.clients].some(client => client.readyState === 1 && client.user?.id === user.id);
      const lastSeenAt = presence?.lastSeenAt || sessions.map(item => item.lastSeenAt || item.createdAt).filter(Boolean).sort().at(-1) || null;
      return { ...publicUser(user), online: liveSocket || Boolean(lastSeenAt && now - new Date(lastSeenAt).getTime() < 120_000), lastSeenAt, address: presence?.address || sessions.at(-1)?.address || null, userAgent: presence?.userAgent || sessions.at(-1)?.userAgent || null, sessionCount: sessions.length };
    });
    return json(res, 200, { users, logs: logs.slice((page - 1) * pageSize, page * pageSize), page, pages: Math.max(1, Math.ceil(logs.length / pageSize)), total: logs.length });
  }
  if (url.pathname === '/api/admin/feedback' && req.method === 'GET') {
    if (!requireUser(req, res, 'admin')) return;
    if (pruneFeedback()) save(state);
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1), pageSize = 20, status = String(url.searchParams.get('status') || 'all'), query = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const filtered = state.feedbackItems.filter(item => (status === 'all' || item.status === status) && (!query || `${item.title} ${item.description} ${item.contact} ${item.pagePath}`.toLowerCase().includes(query))).reverse();
    return json(res, 200, { feedback: filtered.slice((page - 1) * pageSize, page * pageSize).map(feedbackView), page, pages: Math.max(1, Math.ceil(filtered.length / pageSize)), total: filtered.length, counts: Object.fromEntries(['new', 'reviewing', 'resolved', 'closed'].map(key => [key, state.feedbackItems.filter(item => item.status === key).length])), settings: { feedbackEnabled: state.settings.feedbackEnabled, feedbackAnonymousEnabled: state.settings.feedbackAnonymousEnabled, feedbackMaxPerHour: state.settings.feedbackMaxPerHour, feedbackRetentionDays: state.settings.feedbackRetentionDays } });
  }
  const feedbackMatch = url.pathname.match(/^\/api\/admin\/feedback\/([^/]+)$/);
  if (feedbackMatch && req.method === 'PATCH') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return; const item = state.feedbackItems.find(entry => entry.id === feedbackMatch[1]); if (!item) return json(res, 404, { error: '反馈不存在' });
    const data = await body(req); if (['new', 'reviewing', 'resolved', 'closed'].includes(data.status)) item.status = data.status; if (['low', 'normal', 'high', 'urgent'].includes(data.priority)) item.priority = data.priority;
    if (data.adminNote !== undefined) item.adminNote = String(data.adminNote || '').slice(0, 5000); item.updatedAt = new Date().toISOString(); item.updatedBy = admin.id; save(state); return json(res, 200, { feedback: feedbackView(item) });
  }
  if (feedbackMatch && req.method === 'DELETE') {
    if (!requireUser(req, res, 'admin')) return; const index = state.feedbackItems.findIndex(entry => entry.id === feedbackMatch[1]); if (index < 0) return json(res, 404, { error: '反馈不存在' }); state.feedbackItems.splice(index, 1); save(state); return json(res, 200, { ok: true });
  }

  if (url.pathname === '/api/go/lobby' && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return; if (state.settings.goEnabled === false) return json(res, 503, { error: '围棋功能正在维护' });
    return json(res, 200, goService.lobby(user));
  }
  if (url.pathname === '/api/go/user-settings' && req.method === 'PATCH') {
    const user = requireUser(req, res); if (!user) return; return json(res, 200, { settings: goService.updateUserSettings(user, await body(req)) });
  }
  if (url.pathname === '/api/go/invitations' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return; return json(res, 201, { invitation: goService.createInvitation(user, await body(req)) });
  }
  const goInvitationMatch = url.pathname.match(/^\/api\/go\/invitations\/([^/]+)\/respond$/);
  if (goInvitationMatch && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return; const data = await body(req); return json(res, 200, goService.respondInvitation(user, goInvitationMatch[1], String(data.action || '')));
  }
  if (url.pathname === '/api/go/ai-games' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return; const game = goService.createAiGame(user, await body(req));
    if (goService.position(game).toPlay === (game.blackPlayer?.type === 'engine' ? 'B' : 'W')) await goService.engineTurn(game);
    return json(res, 201, { game: goService.gameView(game, user) });
  }
  if (url.pathname === '/api/go/records' && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return; return json(res, 200, { records: goService.listRecords(user) });
  }
  const goProfileMatch = url.pathname.match(/^\/api\/go\/profiles\/([^/]+)$/);
  if (goProfileMatch && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return; return json(res, 200, { profile: goService.profile(user, goProfileMatch[1]) });
  }
  const goSgfMatch = url.pathname.match(/^\/api\/go\/games\/([^/]+)\/sgf$/);
  if (goSgfMatch && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return; const sgf = goService.exportSgf(user, goSgfMatch[1]);
    res.writeHead(200, { 'Content-Type': 'application/x-go-sgf; charset=utf-8', 'Content-Disposition': `attachment; filename="polynomial-go-${goSgfMatch[1].slice(0, 12)}.sgf"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }); return res.end(sgf);
  }
  const goGameActionMatch = url.pathname.match(/^\/api\/go\/games\/([^/]+)\/actions$/);
  if (goGameActionMatch && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return; const data = await body(req), id = goGameActionMatch[1]; let game;
    if (data.type === 'move') ({ game } = goService.move(user, id, data));
    else if (data.type === 'pass') ({ game } = goService.pass(user, id));
    else if (data.type === 'resign') game = goService.resign(user, id);
    else if (data.type === 'resign-response') game = goService.respondResignation(user, id, Boolean(data.accept));
    else if (data.type === 'restart') game = goService.restartGame(user, id);
    else if (data.type === 'undo-request') game = goService.requestUndo(user, id);
    else if (data.type === 'undo-response') game = goService.respondUndo(user, id, Boolean(data.accept));
    else if (data.type === 'retry-score') game = goService.retryScoring(user, id);
    else if (data.type === 'score-confirm') game = goService.respondScoring(user, id, true);
    else if (data.type === 'score-reject') game = goService.respondScoring(user, id, false);
    else if (data.type === 'retry-ai') game = goService.retryEngine(user, id);
    else if (['setup', 'erase', 'undo', 'redo', 'clear', 'lock', 'import-sgf'].includes(data.type)) game = goService.sharedAction(user, id, data);
    else return json(res, 400, { error: '未知围棋操作' });
    if (game.mode === 'ai' && game.status === 'active') {
      const engineColor = game.blackPlayer?.type === 'engine' ? 'B' : 'W';
      if (goService.position(game).toPlay === engineColor) await goService.engineTurn(game);
    }
    if (game.status === 'scoring') await goService.finalizeWithKataGo(game);
    return json(res, 200, { game: goService.gameView(game, user) });
  }
  const goGameMatch = url.pathname.match(/^\/api\/go\/games\/([^/]+)$/);
  if (goGameMatch && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return; const game = goService.gameFor(goGameMatch[1], user); return json(res, 200, { game: goService.gameView(game, user) });
  }
  if (goGameMatch && req.method === 'DELETE') {
    const user = requireUser(req, res); if (!user) return; return json(res, 200, { ok: true, deleted: goService.deleteGame(user, goGameMatch[1]) });
  }
  if (url.pathname === '/api/go/studies' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return; return json(res, 201, { study: goService.saveStudy(user, await body(req)) });
  }
  if (url.pathname === '/api/go/studies/import' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return; if (!allowed(user, 'goSgfImport')) return json(res, 403, { error: '此账号不能导入 SGF' }); const data = await body(req); return json(res, 201, { study: goService.importStudy(user, data.sgf) });
  }
  const goStudyMatch = url.pathname.match(/^\/api\/go\/studies\/([^/]+)$/);
  if (goStudyMatch && req.method === 'GET') { const user = requireUser(req, res); if (!user) return; return json(res, 200, { study: goService.getStudy(user, goStudyMatch[1]) }); }
  if (goStudyMatch && req.method === 'PUT') { const user = requireUser(req, res); if (!user) return; return json(res, 200, { study: goService.saveStudy(user, await body(req), goStudyMatch[1]) }); }
  if (goStudyMatch && req.method === 'DELETE') { const user = requireUser(req, res); if (!user) return; goService.deleteStudy(user, goStudyMatch[1]); return json(res, 200, { ok: true }); }
  if (url.pathname === '/api/go/puzzles' && req.method === 'GET') { const user = requireUser(req, res); if (!user) return; return json(res, 200, { puzzles: goService.listPuzzles(user) }); }
  const goPuzzleAttemptMatch = url.pathname.match(/^\/api\/go\/puzzles\/([^/]+)\/attempt$/);
  if (goPuzzleAttemptMatch && req.method === 'POST') { const user = requireUser(req, res); if (!user) return; const data = await body(req); return json(res, 200, goService.attemptPuzzle(user, goPuzzleAttemptMatch[1], data.sequence)); }
  if (url.pathname === '/api/admin/go' && req.method === 'GET') { const admin = requireUser(req, res, 'admin'); if (!admin) return; return json(res, 200, goService.adminOverview(admin)); }
  if (url.pathname === '/api/admin/go/settings' && req.method === 'PATCH') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return; const previous = { ...state.settings }, settings = sanitizeGoSettings(await body(req));
    state.settings = { ...state.settings, ...settings }; const changedKeys = Object.keys(settings).filter(key => JSON.stringify(previous[key]) !== JSON.stringify(settings[key]));
    state.goConfigHistory.push({ id: crypto.randomUUID(), adminId: admin.id, changedKeys, at: new Date().toISOString() }); state.goConfigHistory = state.goConfigHistory.slice(-1000); save(state);
    if (changedKeys.some(key => ['goKataGoBinary', 'goKataGoModel', 'goKataGoConfig', 'goAiEnabled'].includes(key))) await kataGo.stop();
    return json(res, 200, { settings: state.settings, engine: kataGo.status() });
  }
  if (url.pathname === '/api/admin/go/puzzles' && req.method === 'POST') { const admin = requireUser(req, res, 'admin'); if (!admin) return; return json(res, 201, { puzzle: goService.savePuzzle(admin, await body(req)) }); }
  const adminGoPuzzleMatch = url.pathname.match(/^\/api\/admin\/go\/puzzles\/([^/]+)$/);
  if (adminGoPuzzleMatch && req.method === 'PATCH') { const admin = requireUser(req, res, 'admin'); if (!admin) return; return json(res, 200, { puzzle: goService.savePuzzle(admin, await body(req), adminGoPuzzleMatch[1]) }); }
  if (adminGoPuzzleMatch && req.method === 'DELETE') { const admin = requireUser(req, res, 'admin'); if (!admin) return; goService.deletePuzzle(admin, adminGoPuzzleMatch[1]); return json(res, 200, { ok: true }); }
  if (url.pathname === '/api/account/profile' && req.method === 'PATCH') {
    const user = requireUser(req,res); if(!user)return;
    try { profiles.update(user,await body(req)); save(state); if(!accountPolicy.isGuest(user))broadcast({type:'profile-updated',userId:user.id}); return json(res,200,{user:publicUser(user)}); }
    catch(error){return json(res,error.status||400,{error:error.message});}
  }
  const avatarMatch = url.pathname.match(/^\/api\/avatars\/([a-f0-9-]{36})$/);
  if(avatarMatch && req.method === 'GET') {
    if(!requireUser(req,res))return; const avatar=state.users.find(u=>u.id===avatarMatch[1]&&u.active)?.profile?.avatar;
    if(accountPolicy.isGuest(currentUser(req))&&currentUser(req).id!==avatarMatch[1])return json(res,404,{error:'头像不存在'});
    if(state.users.find(u=>u.id===avatarMatch[1])?.role==='guest'&&currentUser(req).role!=='admin'&&currentUser(req).id!==avatarMatch[1])return json(res,404,{error:'头像不存在'});
    if(!avatar)return json(res,404,{error:'头像不存在'});
    const [header,content]=avatar.split(','); res.writeHead(200,{'Content-Type':header.includes('png')?'image/png':'image/jpeg','Cache-Control':'private, max-age=300','X-Content-Type-Options':'nosniff'});return res.end(Buffer.from(content,'base64'));
  }
  if(url.pathname === '/api/chat/inbox' && req.method === 'GET') {
    const user=requireUser(req,res);if(!user)return;if(!denyUnless(res,user,'accessChat'))return;
    return json(res,200,messaging.inbox(state,user,url.searchParams.get('after')));
  }
  if(url.pathname === '/api/chat/read' && req.method === 'POST') {
    const user=requireUser(req,res);if(!user)return; const input=await body(req);
    if(messaging.read(state,user,String(input.conversationId),String(input.messageId)))save(state);
    return json(res,200,{ok:true});
  }
  if (url.pathname === '/api/messages' && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessChat', '此账号不能进入聊天功能')) return;
    const conversationId = url.searchParams.get('conversationId') || 'lobby';
    if (!conversationFor(conversationId, user)) return json(res, 403, { error: '无权访问该聊天' });
    const allMessages = state.messages.filter(message => message.conversationId === conversationId);
    const limit = Math.max(1, Number(state.settings.messageHistoryLimit) || 200);
    return json(res, 200, { messages: allMessages.slice(-limit), total: allMessages.length, limit });
  }
  if (url.pathname === '/api/messages' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return; const data = await body(req); const conversationId = String(data.conversationId || 'lobby');
    if (!denyUnless(res, user, 'accessChat', '此账号不能进入聊天功能')) return;
    if (conversationId === 'lobby' && !denyUnless(res, user, 'postLobby', '此账号只能查看大厅，不能发言')) return;
    if (!conversationFor(conversationId, user)) return json(res, 403, { error: '无权向该聊天发送消息' });
    if(data.clientId && !/^[a-f0-9-]{36}$/.test(data.clientId)) return json(res,400,{error:'发送标识无效'});
    const existing=messaging.duplicate(state,user,data);if(existing)return json(res,200,{message:existing});
    const filteredText = filterSensitiveText(String(data.text || '').trim().slice(0, Number(state.settings.maxMessageLength) || 1000)); if (filteredText.error) return json(res, 400, { error: filteredText.error });
    const attachmentIds = Array.isArray(data.attachmentIds) ? data.attachmentIds.slice(0, Number(state.settings.maxAttachmentsPerMessage) || 5) : [];
    const attachments = attachmentIds.map(id => state.files.find(file => file.id === id && file.uploadedBy === user.id && file.conversationId === conversationId)).filter(Boolean).map(file => ({ id: file.id, originalName: file.originalName, mimeType: file.mimeType, size: file.size }));
    const driveAttachments = (Array.isArray(data.driveFileIds) ? data.driveFileIds : []).slice(0, Number(state.settings.maxAttachmentsPerMessage) || 5).map(id => state.driveFiles.find(file => file.id === id && canReadDriveFile(user, file))).filter(Boolean).map(file => ({ id: file.id, drive: true, originalName: file.originalName, mimeType: file.mimeType, size: file.size }));
    attachments.push(...driveAttachments.slice(0, Math.max(0, (Number(state.settings.maxAttachmentsPerMessage) || 5) - attachments.length)));
    if (!filteredText.text && !attachments.length) return json(res, 400, { error: '消息或附件不能为空' });
    const replyTarget = data.replyToId ? state.messages.find(message => message.id === data.replyToId && message.conversationId === conversationId) : null;
    const replyTo = replyTarget ? { id: replyTarget.id, displayName: replyTarget.displayName, text: replyTarget.text.slice(0, 160) } : null;
    const message = { id: crypto.randomUUID(), clientId: data.clientId || null, conversationId, userId: user.id, username: user.username, displayName: user.displayName, text: filteredText.text, attachments, replyTo, createdAt: new Date().toISOString() };
    state.messages.push(message); state.messages = state.messages.slice(-10000); save(state); broadcast({ type: 'message', message }, conversationId); queueChatPush(message); return json(res, 201, { message });
  }
  if (url.pathname === '/api/admin/messages' && req.method === 'GET') {
    if (!requireUser(req, res, 'admin')) return;
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1); const pageSize = 20; const query = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const filtered = state.messages.filter(message => !query || `${message.displayName} ${message.username} ${message.text}`.toLowerCase().includes(query)).reverse();
    return json(res, 200, { messages: filtered.slice((page - 1) * pageSize, page * pageSize), page, total: filtered.length, pages: Math.max(1, Math.ceil(filtered.length / pageSize)) });
  }
  const messageMatch = url.pathname.match(/^\/api\/messages\/([^/]+)$/);
  if (messageMatch && req.method === 'DELETE') {
    const user = requireUser(req, res); if (!user) return;
    const index = state.messages.findIndex(message => message.id === messageMatch[1]);
    if (index < 0) return json(res, 404, { error: '消息不存在或已经删除' });
    const target = state.messages[index];
    if (target.userId !== user.id && user.role !== 'admin') return json(res, 403, { error: '只能删除自己发送的消息' });
    state.messages.splice(index, 1); save(state);
    broadcast({ type: 'delete', messageId: target.id }, target.conversationId);
    return json(res, 200, { ok: true, messageId: target.id });
  }
  if (messageMatch && req.method === 'PATCH') {
    const user = requireUser(req, res); if (!user) return;
    const target = state.messages.find(message => message.id === messageMatch[1]);
    if (!target) return json(res, 404, { error: '消息不存在或已经删除' });
    if (target.userId !== user.id) return json(res, 403, { error: '只能编辑自己发送的消息' });
    const minutes = Number(state.settings.editWindowMinutes) || 0;
    if (minutes > 0 && Date.now() - new Date(target.createdAt).getTime() > minutes * 60_000) return json(res, 403, { error: `消息只能在 ${minutes} 分钟内编辑` });
    const data = await body(req); const filteredText = filterSensitiveText(String(data.text || '').trim().slice(0, Number(state.settings.maxMessageLength) || 1000)); if (filteredText.error) return json(res, 400, { error: filteredText.error }); const text = filteredText.text;
    if (!text) return json(res, 400, { error: '消息不能为空' });
    target.text = text; target.editedAt = new Date().toISOString(); save(state);
    broadcast({ type: 'edit', message: target }, target.conversationId); return json(res, 200, { message: target });
  }
  if (url.pathname === '/api/conversations' && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessChat', '此账号不能进入聊天功能')) return;
    return json(res, 200, { ...messaging.inbox(state,user), users: allowed(user, 'viewUsers') ? state.users.filter(item => item.active&&item.role!=='guest').map(publicUser) : [] });
  }
  if (url.pathname === '/api/conversations' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return; const data = await body(req);
    if (state.conversations.filter(item => item.createdBy === user.id).length >= Number(state.settings.maxConversationsPerUser)) return json(res, 400, { error: `每位用户最多创建 ${state.settings.maxConversationsPerUser} 个聊天` });
    const memberIds = [...new Set([user.id, ...(Array.isArray(data.memberIds) ? data.memberIds : [])])].filter(id => state.users.some(item => item.id === id && item.active));
    if(memberIds.some(id=>state.users.find(u=>u.id===id)?.role==='guest'))return json(res,400,{error:'访客不能加入聊天'});
    if (memberIds.length < 2) return json(res, 400, { error: '至少选择一位聊天成员' });
    if (memberIds.length > Number(state.settings.maxGroupMembers)) return json(res, 400, { error: `聊天组最多 ${state.settings.maxGroupMembers} 人` });
    const type = data.type === 'direct' && memberIds.length === 2 ? 'direct' : 'group';
    if (type === 'direct' && !denyUnless(res, user, 'createDirect', '此账号不能创建私聊')) return;
    if (type === 'group' && !denyUnless(res, user, 'createGroups', '此账号不能创建聊天组')) return;
    if (type === 'direct') { const existing = state.conversations.find(item => item.type === 'direct' && item.memberIds.length === 2 && memberIds.every(id => item.memberIds.includes(id))); if (existing) return json(res, 200, { conversation: publicConversation(existing) }); }
    const title = type === 'direct' ? memberIds.map(id => state.users.find(item => item.id === id)?.displayName).filter(Boolean).join(' 与 ') : String(data.title || '').trim().slice(0, 40);
    if (!title) return json(res, 400, { error: '请输入聊天组名称' });
    const conversation = { id: crypto.randomUUID(), title, type, createdBy: user.id, memberIds, createdAt: new Date().toISOString() };
    state.conversations.push(conversation); save(state); broadcast({ type: 'conversation-created' }); return json(res, 201, { conversation: publicConversation(conversation) });
  }
  const conversationMatch = url.pathname.match(/^\/api\/conversations\/([^/]+)$/);
  if (conversationMatch && req.method === 'DELETE') {
    const user = requireUser(req, res); if (!user) return;
    if (conversationMatch[1] === 'lobby') return json(res, 400, { error: '大厅不能删除' });
    const index = state.conversations.findIndex(item => item.id === conversationMatch[1]); if (index < 0) return json(res, 404, { error: '聊天组不存在' });
    const conversation = state.conversations[index]; if (user.role !== 'admin' && conversation.createdBy !== user.id) return json(res, 403, { error: '只有创建者或管理员可以删除聊天组' });
    state.conversations.splice(index, 1); const removedMessages = state.messages.filter(message => message.conversationId === conversation.id); state.messages = state.messages.filter(message => message.conversationId !== conversation.id);
    state.files.filter(file => file.conversationId === conversation.id).forEach(removeStoredFile); state.files = state.files.filter(file => file.conversationId !== conversation.id); save(state); broadcast({ type: 'conversation-deleted', conversationId: conversation.id, removedMessages: removedMessages.length }); return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/upload' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return; if (!state.settings.allowFileUploads) return json(res, 403, { error: '管理员已关闭文件上传' }); const conversationId = url.searchParams.get('conversationId') || 'lobby'; const conversation = conversationFor(conversationId, user); if (!conversation) return json(res, 403, { error: '无权向该聊天上传文件' });
    if (!denyUnless(res, user, 'accessChat', '此账号不能使用聊天功能')) return;
    if (conversationId === 'lobby' && !denyUnless(res, user, 'postLobby', '此账号不能在大厅发言')) return;
    const file = await readUpload(req, user, conversation); state.files.push(file); save(state); return json(res, 201, { file: { id: file.id, originalName: file.originalName, mimeType: file.mimeType, size: file.size } });
  }
  const fileMatch = url.pathname.match(/^\/api\/files\/([^/]+)$/);
  if (fileMatch && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return; const file = state.files.find(item => item.id === fileMatch[1]); if (!file || !conversationFor(file.conversationId, user)) return json(res, 404, { error: '文件不存在' });
    const target = path.join(uploadDir, file.storedName); if (!fs.existsSync(target)) return json(res, 404, { error: '文件不存在' });
    const inline = /^(image\/(?:png|jpeg|gif|webp))$/.test(file.mimeType); res.writeHead(200, { 'Content-Type': inline ? file.mimeType : 'application/octet-stream', 'Content-Length': file.size, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.originalName)}`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600' }); return fs.createReadStream(target).pipe(res);
  }
  if (url.pathname === '/api/drive' && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return; if (!denyUnless(res, user, 'driveEnabled', '此账号的网盘已关闭')) return;
    const privateFiles = state.driveFiles.filter(file => file.scope === 'private' && file.ownerId === user.id);
    const sharedFiles = accountPolicy.isGuest(user)?[]:state.driveShares.filter(share => share.recipientId === user.id).map(share => state.driveFiles.find(file => file.id === share.fileId)).filter(file=>file&&state.users.find(u=>u.id===file.ownerId)?.role!=='guest');
    const publicFiles = allowed(user, 'viewPublicDrive') ? state.driveFiles.filter(file => file.scope === 'public') : [];
    return json(res, 200, { privateFiles, sharedFiles, publicFiles, isolated:accountPolicy.isGuest(user), usedBytes: driveUsed(user.id), quotaBytes: Number(user.driveQuotaMB || 0) * 1024 * 1024, permissions: user.permissions });
  }
  if (url.pathname === '/api/drive/users' && req.method === 'GET') { const user = requireUser(req, res); if (!user) return; if (!denyUnless(res, user, 'driveEnabled')) return; return json(res, 200, { users: allowed(user, 'viewUsers') ? state.users.filter(item => item.active && item.role!=='guest' && item.id !== user.id).map(publicUser) : [] }); }
  if (url.pathname === '/api/drive/upload' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return; if (!denyUnless(res, user, 'driveEnabled', '此账号的网盘已关闭')) return;
    const scope = url.searchParams.get('scope') === 'public' ? 'public' : 'private';
    if (scope === 'public' && !denyUnless(res, user, 'uploadPublicDrive', '此账号不能上传到公共共享盘')) return;
    const file = await readDriveUpload(req, user, scope);
    if (scope === 'private' && driveUsed(user.id) + file.size > Number(user.driveQuotaMB || 0) * 1024 * 1024) { removeDriveFile(file); return json(res, 400, { error: '私人网盘空间不足，请删除文件或联系管理员增加额度' }); }
    state.driveFiles.push(file); save(state); return json(res, 201, { file });
  }
  const driveContentMatch = url.pathname.match(/^\/api\/drive\/files\/([^/]+)\/content$/);
  if (driveContentMatch && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return; const file = state.driveFiles.find(item => item.id === driveContentMatch[1]);
    if (!file || !canReadDriveFile(user, file)) return json(res, 404, { error: '文件不存在或无权下载' }); const target = path.join(driveDir, file.storedName); if (!fs.existsSync(target)) return json(res, 404, { error: '文件内容不存在' });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': file.size, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.originalName)}`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' }); return fs.createReadStream(target).pipe(res);
  }
  const driveFileMatch = url.pathname.match(/^\/api\/drive\/files\/([^/]+)$/);
  if (driveFileMatch && req.method === 'DELETE') {
    const user = requireUser(req, res); if (!user) return; const index = state.driveFiles.findIndex(item => item.id === driveFileMatch[1]); if (index < 0) return json(res, 404, { error: '文件不存在' }); const file = state.driveFiles[index]; if (user.role !== 'admin' && file.ownerId !== user.id) return json(res, 403, { error: '只能删除自己的文件' }); state.driveFiles.splice(index, 1); state.driveShares = state.driveShares.filter(share => share.fileId !== file.id); removeDriveFile(file); save(state); return json(res, 200, { ok: true });
  }
  if (driveFileMatch && req.method === 'POST' && url.searchParams.get('action') === 'share') {
    const user = requireUser(req, res); if (!user) return; const file = state.driveFiles.find(item => item.id === driveFileMatch[1]); if (!file || (user.role !== 'admin' && file.ownerId !== user.id)) return json(res, 404, { error: '文件不存在' }); const data = await body(req); const recipient = state.users.find(item => item.id === data.recipientId && item.active); if (!recipient || recipient.role==='guest' || recipient.id === file.ownerId) return json(res, 400, { error: '请选择其他有效用户' }); if (!state.driveShares.some(item => item.fileId === file.id && item.recipientId === recipient.id)) state.driveShares.push({ id: crypto.randomUUID(), fileId: file.id, recipientId: recipient.id, sharedBy: user.id, createdAt: new Date().toISOString() }); save(state); return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/admin/drive' && req.method === 'GET') { if (!requireUser(req, res, 'admin')) return; return json(res, 200, { files: state.driveFiles, shares: state.driveShares, users: state.users.map(publicUser) }); }
  if (url.pathname === '/api/learning/course' && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessLearning', '此账号不能访问网络学习')) return;
    return json(res, 200, { course: publicCourse(requestLanguage(req)), canRun: allowed(user, 'accessNotebook'), config: notebookConfig() });
  }
  if (url.pathname === '/api/learning/progress' && req.method === 'GET') { const user = requireUser(req, res); if (!user) return; if (!denyUnless(res, user, 'accessLearning', '此账号不能访问网络学习')) return; const progress = state.learningProgress.find(item => item.userId === user.id && item.courseId === 'python-foundations-v1'); return json(res, 200, { progress: progress || null }); }
  if (url.pathname === '/api/learning/progress' && req.method === 'PUT') { const user = requireUser(req, res); if (!user) return; if (!denyUnless(res, user, 'accessLearning', '此账号不能访问网络学习')) return; const data = await body(req); let progress = state.learningProgress.find(item => item.userId === user.id && item.courseId === 'python-foundations-v1'); if (!progress) { progress = { id: crypto.randomUUID(), userId: user.id, courseId: 'python-foundations-v1' }; state.learningProgress.push(progress); } progress.completedLessons = Array.isArray(data.completedLessons) ? [...new Set(data.completedLessons.map(String))].slice(0, 100) : []; progress.notes = String(data.notes || '').slice(0, 20000); progress.lessonNotes = data.lessonNotes && typeof data.lessonNotes === 'object' && !Array.isArray(data.lessonNotes) ? Object.fromEntries(Object.entries(data.lessonNotes).slice(0, 100).map(([key, value]) => [String(key).slice(0, 80), String(value || '').slice(0, 5000)])) : (progress.lessonNotes || {}); progress.assignmentDrafts = data.assignmentDrafts && typeof data.assignmentDrafts === 'object' && !Array.isArray(data.assignmentDrafts) ? Object.fromEntries(Object.entries(data.assignmentDrafts).slice(0, 50).map(([key, value]) => [String(key).slice(0, 80), String(value || '').slice(0, 20000)])) : (progress.assignmentDrafts || {}); progress.updatedAt = new Date().toISOString(); save(state); return json(res, 200, { progress }); }
  if (url.pathname === '/api/learning/run' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessLearning', '此账号不能访问网络学习') || !denyUnless(res, user, 'accessNotebook', '此账号没有课程代码运行权限')) return;
    const data = await body(req);
    return json(res, 200, { result: await evaluateLearningCode(user, data.code) });
  }
  const assignmentRecordsMatch = url.pathname.match(/^\/api\/learning\/assignments\/([a-z0-9-]+)\/records$/);
  if (assignmentRecordsMatch && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessLearning', '此账号不能访问网络学习')) return;
    const assignment = getAssignment(assignmentRecordsMatch[1]);
    if (!assignment) return json(res, 404, { error: '作业不存在' });
    const own = state.learningSubmissions.filter(item => item.assignmentId === assignment.id && item.userId === user.id).sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt)).slice(0, 10).map(item => submissionView(item, user, true));
    const shared = state.learningSubmissions.filter(item => item.assignmentId === assignment.id && item.userId !== user.id && item.visibility === 'public').sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt)).slice(0, 20).map(item => submissionView(item, user, true));
    return json(res, 200, { own, shared });
  }
  if (assignmentRecordsMatch && req.method === 'DELETE') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessLearning', '此账号不能访问网络学习')) return;
    const assignment = getAssignment(assignmentRecordsMatch[1]);
    if (!assignment) return json(res, 404, { error: '作业不存在' });
    const before = state.learningSubmissions.length;
    state.learningSubmissions = state.learningSubmissions.filter(item => item.assignmentId !== assignment.id || item.userId !== user.id);
    assignmentTestPasses.delete(`${user.id}:${assignment.id}`);
    save(state);
    return json(res, 200, { removed: before - state.learningSubmissions.length });
  }
  const assignmentTestMatch = url.pathname.match(/^\/api\/learning\/assignments\/([a-z0-9-]+)\/test$/);
  if (assignmentTestMatch && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessLearning', '此账号不能访问网络学习') || !denyUnless(res, user, 'accessNotebook', '此账号没有课程作业运行权限')) return;
    const assignment = getAssignment(assignmentTestMatch[1]);
    if (!assignment) return json(res, 404, { error: '作业不存在' });
    const data = await body(req), code = String(data.code || ''), evaluation = makeVisibleEvaluation(assignment, requestLanguage(req));
    const result = await evaluateLearningCode(user, code, evaluation);
    learningLastRun.delete(user.id);
    const key = `${user.id}:${assignment.id}`, hash = crypto.createHash('sha256').update(code).digest('hex');
    if (result.success) assignmentTestPasses.set(key, { hash, expiresAt: Date.now() + 15 * 60_000 }); else assignmentTestPasses.delete(key);
    return json(res, 200, { result, cases: evaluation.cases.map((item, index) => ({ number: index + 1, args: item.args, expected: item.expected })) });
  }
  const assignmentSubmitMatch = url.pathname.match(/^\/api\/learning\/assignments\/([a-z0-9-]+)\/submit$/);
  if (assignmentSubmitMatch && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessLearning', '此账号不能访问网络学习') || !denyUnless(res, user, 'accessNotebook', '此账号没有课程作业运行权限')) return;
    const assignment = getAssignment(assignmentSubmitMatch[1]);
    if (!assignment) return json(res, 404, { error: '作业不存在' });
    const data = await body(req), code = String(data.code || '');
    const testPass = assignmentTestPasses.get(`${user.id}:${assignment.id}`), codeHash = crypto.createHash('sha256').update(code).digest('hex');
    if (!testPass || testPass.hash !== codeHash || testPass.expiresAt < Date.now()) return json(res, 409, { error: '请先使用当前代码通过页面测试，再提交作业' });
    const result = await evaluateLearningCode(user, code, makeEvaluation(assignment, requestLanguage(req)));
    const submission = { id: crypto.randomUUID(), userId: user.id, assignmentId: assignment.id, code: code.slice(0, 20_000), success: result.success, passed: result.passed, total: result.total, runtimeMs: result.runtimeMs, memoryKB: result.memoryKB, error: result.error, visibility: data.visibility === 'public' ? 'public' : 'private', submittedAt: new Date().toISOString() };
    const previous = state.learningSubmissions.filter(item => item.userId === user.id && item.assignmentId === assignment.id).sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));
    if (previous.length >= 20) { const removeIds = new Set(previous.slice(19).map(item => item.id)); state.learningSubmissions = state.learningSubmissions.filter(item => !removeIds.has(item.id)); }
    state.learningSubmissions.push(submission); save(state);
    return json(res, 200, { result, submission: submissionView(submission, user, true) });
  }
  const submissionVisibilityMatch = url.pathname.match(/^\/api\/learning\/submissions\/([0-9a-f-]+)\/visibility$/);
  if (submissionVisibilityMatch && req.method === 'PATCH') {
    const user = requireUser(req, res); if (!user) return;
    const submission = state.learningSubmissions.find(item => item.id === submissionVisibilityMatch[1] && item.userId === user.id);
    if (!submission) return json(res, 404, { error: '提交记录不存在' });
    const data = await body(req); submission.visibility = data.visibility === 'public' ? 'public' : 'private'; save(state);
    return json(res, 200, { submission: submissionView(submission, user, true) });
  }
  const publicSubmissionDeleteMatch = url.pathname.match(/^\/api\/learning\/submissions\/([0-9a-f-]+)$/);
  if (publicSubmissionDeleteMatch && req.method === 'DELETE') {
    const user = requireUser(req, res); if (!user) return;
    if (user.role !== 'admin') return json(res, 403, { error: '只有管理员可以删除其他用户的公开答案' });
    const submission = state.learningSubmissions.find(item => item.id === publicSubmissionDeleteMatch[1] && item.visibility === 'public');
    if (!submission) return json(res, 404, { error: '公开答案不存在或已经删除' });
    state.learningSubmissions = state.learningSubmissions.filter(item => item.id !== submission.id);
    save(state);
    return json(res, 200, { removed: true });
  }
  if (url.pathname === '/api/notebook/status' && req.method === 'GET') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessNotebook', '此账号不能使用 Python 实验室')) return;
    const status = await notebookCtl('status', user.id);
    return json(res, 200, { running: Boolean(status.running), container: status.container || null, config: notebookConfig() });
  }
  if (url.pathname === '/api/notebook/start' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessNotebook', '此账号不能使用 Python 实验室')) return;
    const result = await startNotebook(user);
    return json(res, 200, result);
  }
  if (url.pathname === '/api/notebook/stop' && req.method === 'POST') {
    const user = requireUser(req, res); if (!user) return;
    if (!denyUnless(res, user, 'accessNotebook', '此账号不能使用 Python 实验室')) return;
    closeNotebookSockets(user.id);
    return json(res, 200, await stopNotebook(user.id));
  }
  if (url.pathname === '/api/admin/notebooks' && req.method === 'GET') {
    if (!requireUser(req, res, 'admin')) return;
    const notebooks = await Promise.all(state.users.filter(user => user.active).map(async user => {
      try { const status = await notebookCtl('status', user.id); return { user: publicUser(user), running: Boolean(status.running), container: status.container || null }; }
      catch (error) { return { user: publicUser(user), running: false, error: error.message }; }
    }));
    return json(res, 200, { notebooks, config: notebookConfig() });
  }
  const adminNotebookMatch = url.pathname.match(/^\/api\/admin\/notebooks\/([^/]+)\/stop$/);
  if (adminNotebookMatch && req.method === 'POST') {
    if (!requireUser(req, res, 'admin')) return;
    const target = state.users.find(user => user.id === adminNotebookMatch[1]);
    if (!target) return json(res, 404, { error: '用户不存在' });
    closeNotebookSockets(target.id);
    return json(res, 200, await stopNotebook(target.id));
  }
  if (url.pathname === '/api/announcements' && req.method === 'GET') return json(res, 200, { announcements: state.announcements.slice().sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt)).map(item => localizeAnnouncement(item, requestLanguage(req))) });
  if (url.pathname === '/api/announcements' && req.method === 'POST') { if (!requireUser(req, res, 'admin')) return; const data = await body(req); const title = String(data.title || '').trim(), content = String(data.content || '').trim(); if (!title || !content) return json(res, 400, { error: '标题和内容不能为空' }); const item = { id: crypto.randomUUID(), title: title.slice(0, 100), content: content.slice(0, 10000), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }; state.announcements.push(item); save(state); return json(res, 201, { announcement: item }); }
  const announcementMatch = url.pathname.match(/^\/api\/announcements\/([^/]+)$/);
  if (announcementMatch && req.method === 'PATCH') { if (!requireUser(req, res, 'admin')) return; const item = state.announcements.find(entry => entry.id === announcementMatch[1]); if (!item) return json(res, 404, { error: '公告不存在' }); const data = await body(req); const title = String(data.title || '').trim(), content = String(data.content || '').trim(); if (!title || !content) return json(res, 400, { error: '标题和内容不能为空' }); item.title = title.slice(0, 100); item.content = content.slice(0, 10000); item.updatedAt = new Date().toISOString(); save(state); return json(res, 200, { announcement: item }); }
  if (announcementMatch && req.method === 'DELETE') { if (!requireUser(req, res, 'admin')) return; const index = state.announcements.findIndex(entry => entry.id === announcementMatch[1]); if (index < 0) return json(res, 404, { error: '公告不存在' }); state.announcements.splice(index, 1); save(state); return json(res, 200, { ok: true }); }
  const gameSaveMatch = url.pathname.match(/^\/api\/games\/([a-zA-Z0-9_-]{1,60})\/save$/);
  if (gameSaveMatch && req.method === 'GET') { const user = requireUser(req, res); if (!user) return; if (!denyUnless(res, user, 'accessGames', '此账号不能使用小游戏')) return; const item = state.gameSaves.find(saveItem => saveItem.userId === user.id && saveItem.gameId === gameSaveMatch[1]); return json(res, 200, { save: item ? { data: item.data, updatedAt: item.updatedAt } : null }); }
  if (gameSaveMatch && req.method === 'PUT') { const user = requireUser(req, res); if (!user) return; if (!denyUnless(res, user, 'accessGames', '此账号不能使用小游戏')) return; const data = await body(req); const serialized = JSON.stringify(data.data); if (Buffer.byteLength(serialized) > Number(state.settings.maxGameSaveKB) * 1024) return json(res, 400, { error: `游戏存档超过 ${state.settings.maxGameSaveKB} KB 限制` }); let item = state.gameSaves.find(saveItem => saveItem.userId === user.id && saveItem.gameId === gameSaveMatch[1]); if (!item) { item = { id: crypto.randomUUID(), userId: user.id, gameId: gameSaveMatch[1], data: null, updatedAt: null }; state.gameSaves.push(item); } item.data = data.data; item.updatedAt = new Date().toISOString(); save(state); return json(res, 200, { save: { data: item.data, updatedAt: item.updatedAt } }); }
  if (url.pathname === '/api/settings' && req.method === 'GET') { if (!requireUser(req, res, 'admin')) return; return json(res, 200, { settings: state.settings }); }
  if (url.pathname === '/api/chat-config' && req.method === 'GET') { if (!requireUser(req, res)) return; const { maxUploadMB, maxMessageLength, maxAttachmentsPerMessage, allowFileUploads, editWindowMinutes, messageHistoryLimit } = state.settings; return json(res, 200, { settings: { maxUploadMB, maxMessageLength, maxAttachmentsPerMessage, allowFileUploads, editWindowMinutes, messageHistoryLimit } }); }
  if (url.pathname === '/api/settings' && req.method === 'PATCH') {
    if (!requireUser(req, res, 'admin')) return;
    const data = await body(req);
    const settings = {
      maxUploadMB: Number(data.maxUploadMB),
      editWindowMinutes: Number(data.editWindowMinutes),
      maxGroupMembers: Number(data.maxGroupMembers),
      maxMessageLength: Number(data.maxMessageLength),
      maxAttachmentsPerMessage: Number(data.maxAttachmentsPerMessage),
      messageHistoryLimit: Number(data.messageHistoryLimit),
      maxConversationsPerUser: Number(data.maxConversationsPerUser),
      maxGameSaveKB: Number(data.maxGameSaveKB),
      allowFileUploads: Boolean(data.allowFileUploads),
      sensitiveWordSource: data.sensitiveWordSource === 'default' ? 'default' : 'custom',
      sensitiveWords: String(data.sensitiveWords || '').split(/[\n,，]/).map(word => word.trim()).filter(Boolean),
      sensitiveWordMode: data.sensitiveWordMode === 'reject' ? 'reject' : 'mask',
      notebookMaxConcurrent: Number(data.notebookMaxConcurrent),
      notebookMemoryMB: Number(data.notebookMemoryMB),
      notebookCpuMilli: Number(data.notebookCpuMilli),
      notebookStorageMB: Number(data.notebookStorageMB),
      notebookQuotaEnabled: Boolean(data.notebookQuotaEnabled),
      notebookIdleMinutes: Number(data.notebookIdleMinutes)
    };
    const ranges = {
      maxUploadMB: [1, Number.MAX_SAFE_INTEGER, '上传上限'],
      editWindowMinutes: [0, Number.MAX_SAFE_INTEGER, '编辑时限'],
      maxGroupMembers: [2, Number.MAX_SAFE_INTEGER, '聊天组人数'],
      maxMessageLength: [1, Number.MAX_SAFE_INTEGER, '消息字数'],
      maxAttachmentsPerMessage: [1, Number.MAX_SAFE_INTEGER, '附件数量'],
      messageHistoryLimit: [1, Number.MAX_SAFE_INTEGER, '历史消息数量'],
      maxConversationsPerUser: [1, Number.MAX_SAFE_INTEGER, '聊天数量'],
      maxGameSaveKB: [1, Number.MAX_SAFE_INTEGER, '游戏存档大小'],
      notebookMaxConcurrent: [1, 3, 'Python 同时运行人数'],
      notebookMemoryMB: [256, 1024, 'Python 容器内存'],
      notebookCpuMilli: [250, 2000, 'Python 容器 CPU'],
      notebookStorageMB: [256, 4096, 'Python 存档额度'],
      notebookIdleMinutes: [10, 240, 'Python 闲置停止时间']
    };
    for (const [key, [min, max, label]] of Object.entries(ranges)) {
      if (!Number.isSafeInteger(settings[key]) || settings[key] < min || settings[key] > max) return json(res, 400, { error: `${label}必须是 ${min}–${max} 之间的整数` });
    }
    state.settings = { ...state.settings, ...settings };
    save(state);
    return json(res, 200, { settings: state.settings });
  }
  if (url.pathname === '/api/users' && req.method === 'GET') {
    if (!requireUser(req, res, 'admin')) return; return json(res, 200, { users: state.users.map(publicUser), guestPolicy:{permissions:accountPolicy.guestPermissions,limits:accountPolicy.guestLimits,driveQuotaMB:32} });
  }
  if (url.pathname === '/api/users' && req.method === 'POST') {
    if (!requireUser(req, res, 'admin')) return;
    const data = await body(req); const username = String(data.username || '').trim(); const password = String(data.password || '');
    if (!/^[a-zA-Z0-9_-]{3,24}$/.test(username)) return json(res, 400, { error: '账号需为 3–24 位字母、数字、_ 或 -' });
    if (security.passwordError(password, data.role)) return json(res, 400, { error: security.passwordError(password, data.role) });
    if (state.users.some(u => u.username.toLowerCase() === username.toLowerCase())) return json(res, 409, { error: '账号已存在' });
    const user = normalizeUser({ id: crypto.randomUUID(), username, displayName: String(data.displayName || username).trim().slice(0, 30), role: ['admin','member','guest'].includes(data.role)?data.role:'member', active: true, passwordHash: hashPassword(password), permissions: { ...(data.role==='guest'?accountPolicy.guestPermissions:defaultPermissions), ...(data.permissions || {}) }, driveQuotaMB: data.driveQuotaMB===undefined?(data.role==='guest'?32:1024):Number(data.driveQuotaMB), createdAt: new Date().toISOString() });
    state.users.push(user); save(state); return json(res, 201, { user: publicUser(user) });
  }
  const match = url.pathname.match(/^\/api\/users\/([^/]+)$/);
  if (match && req.method === 'PATCH') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return;
    const target = state.users.find(u => u.id === match[1]); if (!target) return json(res, 404, { error: '用户不存在' });
    const data = await body(req), previouslyHadGo = allowed(target, 'accessGames') && allowed(target, 'accessGo');
    const username = data.username === undefined ? target.username : String(data.username).trim(); const displayName = data.displayName === undefined ? target.displayName : String(data.displayName).trim().slice(0, 30);
    if (!/^[a-zA-Z0-9_-]{3,24}$/.test(username)) return json(res, 400, { error: '账号需为 3–24 位字母、数字、_ 或 -' });
    if (!displayName) return json(res, 400, { error: '显示名称不能为空' });
    if (state.users.some(user => user.id !== target.id && user.username.toLowerCase() === username.toLowerCase())) return json(res, 409, { error: '账号已存在' });
    const removingAdmin = target.role === 'admin' && (data.role&&data.role!=='admin'||data.active===false); const activeAdmins = state.users.filter(user => user.role === 'admin' && user.active);
    if (target.id === admin.id && (data.active===false||data.role&&data.role!=='admin')) return json(res, 400, { error: '不能停用或降级当前管理员账号' });
    if (removingAdmin && activeAdmins.length <= 1) return json(res, 400, { error: '必须保留至少一个启用的管理员' });
    if (data.password && security.passwordError(String(data.password), data.role || target.role)) return json(res, 400, { error: security.passwordError(String(data.password), data.role || target.role) });
    if (data.driveQuotaMB !== undefined && (!Number.isSafeInteger(Number(data.driveQuotaMB)) || Number(data.driveQuotaMB) < 0)) return json(res, 400, { error: '网盘额度必须是不小于 0 的整数 MB' });
    const previousAccount = { username: target.username, displayName: target.displayName, role: target.role, active: target.active, driveQuotaMB: target.driveQuotaMB, permissions: { ...target.permissions } };
    target.username = username; target.displayName = displayName;
    if (typeof data.active === 'boolean') target.active = data.active;
    if (['admin','member','guest'].includes(data.role)) target.role = data.role;
    if (data.permissions && typeof data.permissions === 'object') target.permissions = updatePermissions(target.permissions, data.permissions);
    if (data.driveQuotaMB !== undefined) { const quota = Number(data.driveQuotaMB); if (!Number.isSafeInteger(quota) || quota < 0) return json(res, 400, { error: '网盘额度必须是不小于 0 的整数 MB' }); target.driveQuotaMB = quota; }
    if(target.role==='guest'){if(previousAccount.role!=='guest'){target.permissions={...accountPolicy.guestPermissions,...(data.permissions||{})};target.driveQuotaMB=data.driveQuotaMB===undefined?32:Number(data.driveQuotaMB);}accountPolicy.isolate(state,target);}
    if(previousAccount.role!==target.role){state.sessions=state.sessions.filter(row=>row.userId!==target.id);wss.clients.forEach(client=>{if(client.user?.id===target.id)client.close(4003,'role changed');});goWss.clients.forEach(client=>{if(client.user?.id===target.id)client.close(4003,'role changed');});}
    if (data.password) { target.passwordHash = hashPassword(String(data.password)); state.sessions = state.sessions.filter(session => session.userId !== target.id); wss.clients.forEach(client => { if (client.user?.id === target.id) client.close(4003, 'password changed'); }); goWss.clients.forEach(client => { if (client.user?.id === target.id) client.close(4003, 'password changed'); }); }
    if (!target.active) { state.sessions = state.sessions.filter(session => session.userId !== target.id); wss.clients.forEach(client => { if (client.user?.id === target.id) client.close(4002, 'account disabled'); }); goWss.clients.forEach(client => { if (client.user?.id === target.id) client.close(4002, 'account disabled'); }); }
    if (!target.active || !allowed(target, 'accessNotebook')) { closeNotebookSockets(target.id); stopNotebook(target.id).catch(error => console.error('Notebook stop error:', error.message)); }
    if (previouslyHadGo && (!target.active || !allowed(target, 'accessGames') || !allowed(target, 'accessGo'))) { goService.markPresence(target.id, false); goWss.clients.forEach(client => { if (client.user?.id === target.id) client.close(4002, 'go access disabled'); }); }
    appendAudit({ user: admin, action: 'account-updated', req, detail: JSON.stringify({ targetId: target.id, username: target.username, passwordChanged: Boolean(data.password), changed: Object.keys(previousAccount).filter(key => JSON.stringify(previousAccount[key]) !== JSON.stringify(target[key])) }) });
    save(state); return json(res, 200, { user: publicUser(target), passwordChanged: Boolean(data.password) });
  }
  if (match && req.method === 'DELETE') {
    const admin = requireUser(req, res, 'admin'); if (!admin) return; const index = state.users.findIndex(user => user.id === match[1]); if (index < 0) return json(res, 404, { error: '用户不存在' }); const target = state.users[index];
    if (target.id === admin.id) return json(res, 400, { error: '不能删除当前登录的管理员账号' });
    if (target.role === 'admin' && target.active && state.users.filter(user => user.role === 'admin' && user.active).length <= 1) return json(res, 400, { error: '必须保留至少一个启用的管理员' });
    goService.markPresence(target.id, false); state.users.splice(index, 1); state.sessions = state.sessions.filter(session => session.userId !== target.id); state.conversations.forEach(item => { item.memberIds = item.memberIds.filter(id => id !== target.id); if (item.createdBy === target.id) item.createdBy = null; }); state.conversations = state.conversations.filter(item => item.memberIds.length >= 2); save(state); wss.clients.forEach(client => { if (client.user?.id === target.id) client.close(4001, 'account deleted'); }); goWss.clients.forEach(client => { if (client.user?.id === target.id) client.close(4001, 'account deleted'); }); closeNotebookSockets(target.id); stopNotebook(target.id).catch(error => console.error('Notebook stop error:', error.message)); broadcast({ type: 'conversation-created' }); return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: '接口不存在' });
}

async function proxyNotebookHttp(req, res) {
  const user = currentUser(req);
  if (!user) return json(res, 401, { error: '请先登录' });
  if (!allowed(user, 'accessNotebook')) return json(res, 403, { error: '此账号不能使用 Python 实验室' });
  const status = await notebookCtl('status', user.id);
  if (!status.running || !status.ip || !status.token) return json(res, 503, { error: 'Python 环境尚未启动，请返回 Python 实验室启动' });
  notebookActivity.set(user.id, Date.now());
  const target = `http://${status.ip}:8888`;
  const headers = { authorization: `token ${status.token}` };
  if (req.headers.origin) headers.origin = target;
  notebookProxy.web(req, res, { target, headers }, error => {
    console.error('Notebook HTTP proxy error:', error.message);
    if (!res.headersSent) json(res, 502, { error: 'Python 环境连接失败，请稍后重试' });
    else res.destroy(error);
  });
}

function staticFile(req, res, url) {
  const clean = url.pathname === '/' ? '/index.html' : url.pathname;
  let decoded; try { decoded = decodeURIComponent(url.pathname); } catch { return json(res, 400, { error: '无效路径' }); }
  const normalized = path.posix.normalize(decoded.replace(/\\/g, '/'));
  if (normalized === '/labs' || normalized.startsWith('/labs/')) {
    res.setHeader('Cache-Control', 'no-store');
    if (!requireUser(req, res, 'admin')) return;
  }
  const viewer=currentUser(req);if(accountPolicy.isGuest(viewer)&&['/chat.html','/games/go.html','/learning.html','/python.html','/admin.html','/ai-records.html'].includes(clean)){res.writeHead(302,{Location:'/app.html#home','Cache-Control':'no-store'});return res.end();}
  const calculatorRoot = '/genshin-calculator';
  const isCalculatorPath = clean === calculatorRoot || clean.startsWith(`${calculatorRoot}/`);
  if (isCalculatorPath && !currentUser(req)) {
    const next = clean === calculatorRoot ? `${calculatorRoot}/` : `${clean}${url.search}`;
    res.writeHead(302, { Location: `/login.html?next=${encodeURIComponent(next)}`, 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (clean === calculatorRoot) {
    res.writeHead(308, { Location: `${calculatorRoot}/`, 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (clean === '/ai-records.html' && currentUser(req)?.role !== 'admin') { res.writeHead(302, { Location: currentUser(req) ? '/workspace.html' : '/login.html?next=%2Fai-records.html', 'Cache-Control': 'no-store' }); return res.end(); }
  const isPublicPath = /^\/(?:index|announcements|projects|games|login|recover-password|chat|admin|ai-records|drive|learning|python|workspace|app|download|offline|privacy)\.html$/.test(clean) || ['/app.webmanifest', '/app-sw.js'].includes(clean) || clean.startsWith('/assets/') || clean.startsWith('/games/') || isCalculatorPath || normalized === '/labs' || normalized.startsWith('/labs/');
  if (!isPublicPath) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 Not Found'); }
  const target = path.resolve(publicDir, `.${clean}`);
  if (!target.startsWith(publicDir)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(target, (err, stat) => {
    let file = target;
    if (!err && stat.isDirectory()) file = path.join(target, 'index.html');
    fs.readFile(file, (readErr, data) => {
      if (readErr) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 Not Found'); }
      const etag='"'+crypto.createHash('sha256').update(data).digest('base64url')+'"';
      const headers={'Content-Type':types[path.extname(file)]||'application/octet-stream','Cache-Control':normalized.startsWith('/labs')?'private, no-store':'no-cache','ETag':etag,'Vary':'Accept-Encoding','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'strict-origin-when-cross-origin'};
      if(req.headers['if-none-match']===etag){res.writeHead(304,headers);return res.end();}
      if(data.length>1024&&/\.(?:js|css|html|json|svg)$/.test(file)&&/\bgzip\b/.test(req.headers['accept-encoding']||'')){
        return require('node:zlib').gzip(data,(error,compressed)=>{if(error){res.writeHead(200,headers);return res.end(data);}res.writeHead(200,{...headers,'Content-Encoding':'gzip'});res.end(compressed);});
      }
      res.writeHead(200,headers);res.end(data);
    });
  });
}

const activeMutations = new Set();
const backups = new BackupService({ dataDir, database: getDatabase(), beforeSnapshot: async () => {
  const deadline = Date.now() + 120000;
  while (activeMutations.size) { if (Date.now() > deadline) throw new Error('仍有修改操作进行中，备份稍后重试'); await new Promise(resolve => setTimeout(resolve, 50)); }
} });
const scheduler = new JobScheduler({ state, save, model: assistantModel, audit: appendAudit, handlers: {
  health: { ready: () => true, run: async () => { security.pruneSensitiveRecords(state); const report = generateReport(state, save, new Date(), true); return { ...report, summary: report.notes }; } },
  backup: { ready: () => true, run: async () => { const result = await backups.create({ source: 'auto', retention: state.settings.backupRetention }); return { summary: `备份已恢复验证，${result.fileCount} 个文件` }; } },
  review: { ready: () => Boolean(assistantKey && state.settings.assistantEnabled && state.users.some(user => user.active && user.role === 'admin')), run: async ({ manual, user }) => performMaintenanceReview(manual && user || state.users.find(user => user.active && user.role === 'admin'), manual ? 'manual' : 'auto') }
} });
const openclawApi = require('./lib/openclaw-api').createOpenClawApi({requireUser,body,json,appendAudit,state,save});
const aiApi = createAiApi({ state, save, requireUser, allowed, body, json });
const genshinLab = require('./lib/genshin-lab').createGenshinLab({ directory: dataDir, state, save, requireUser, body, json, key: assistantKey, model: assistantModel });
const operationsApi = createOperationsApi({ state, save, json, body, requireUser, cookies, verifyPassword, hashPassword, appendAudit, scheduler, backups, closeSession: session => {
  closeNotebookSockets(session.userId, session.token);
  for (const hub of [wss, goWss]) hub.clients.forEach(client => { if (client.sessionToken === session.token) client.close(4003, 'session revoked'); });
} });
const server = http.createServer(async (req, res) => {
  let url; try { url = new URL(req.url, 'http://localhost'); } catch { return json(res, 400, { error: '请求地址无效' }); }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !url.pathname.startsWith('/api/admin/operations')) activeMutations.add(req);
  const actor = currentUser(req);
  if (actor) {
    touchPresence(actor, req);
    const session = state.sessions.find(item => item.token === cookies(req).session);
    if (session) session.lastSeenAt = new Date().toISOString();
    if (url.pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !['/api/login', '/api/logout'].includes(url.pathname)) {
      res.once('finish', () => { appendAudit({ user: actor, action: 'api-action', req, success: res.statusCode < 400, detail: `HTTP ${res.statusCode}` }); save(state); });
    }
  }
  try { if (url.pathname.startsWith('/api/')) await api(req, res, url); else if (url.pathname.startsWith('/python/session/')) await proxyNotebookHttp(req, res); else staticFile(req, res, url); }
  catch (error) {
    console.error(error);
    const status = error?.status || (error?.code === 'FORBIDDEN' ? 403 : error?.code === 'NOT_FOUND' ? 404 : ['ENGINE_UNAVAILABLE', 'GO_DISABLED'].includes(error?.code) ? 503 : error?.code === 'INVITE_LIMIT' ? 429 : 400);
    if (!res.headersSent) json(res, status, { error: error.message || '请求失败', code: error.code || 'REQUEST_FAILED' });
  } finally { activeMutations.delete(req); }
});

const wss = new WebSocketServer({ noServer: true });
const broadcast = (data, conversationId = null) => {
  const payload = JSON.stringify(data);
  wss.clients.forEach(client => { const user=currentUser({headers:{cookie:`session=${client.sessionToken}`}}); if(!user||!allowed(user,'accessChat'))return client.close(4001,'unauthorized'); if(client.readyState===1&&(!conversationId||conversationFor(conversationId,user)))client.send(payload); });
};
const chatPushQueue=[]; let chatPushRunning=false;
function queueChatPush(message){
  if(chatPushQueue.length>=200)return; chatPushQueue.push(message);
  if(chatPushRunning)return;chatPushRunning=true;
  setImmediate(async()=>{try{while(chatPushQueue.length)await messaging.push({state,save,message:chatPushQueue.shift(),online:id=>[...wss.clients].some(c=>c.readyState===1&&c.user?.id===id)});}finally{chatPushRunning=false;}});
}
const chatHeartbeat=setInterval(()=>{for(const ws of wss.clients){const user=currentUser({headers:{cookie:`session=${ws.sessionToken}`}});if(!user||!allowed(user,'accessChat')){ws.close(4001);continue;}if(!ws.alive){ws.terminate();continue;}ws.alive=false;ws.ping();}},30000);chatHeartbeat.unref();
server.on('upgrade', async (req, socket, head) => {
  try {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const user = currentUser(req);
    if (pathname === '/go-socket') {
      if (!user || state.settings.goEnabled === false || !allowed(user, 'accessGames') || !allowed(user, 'accessGo')) return socket.destroy();
      return goWss.handleUpgrade(req, socket, head, ws => goWss.emit('connection', ws, req));
    }
    if (pathname === '/chat-socket') {
      if(req.headers.origin){let sameOrigin=false;try{const origin=new URL(req.headers.origin);sameOrigin=['http:','https:'].includes(origin.protocol)&&origin.host===req.headers.host;}catch{}if(!sameOrigin)return socket.destroy();}
      if (!user || !allowed(user, 'accessChat')) return socket.destroy();
      return wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    }
    if (pathname.startsWith('/python/session/')) {
      if (!user || !allowed(user, 'accessNotebook')) return socket.destroy();
      const status = await notebookCtl('status', user.id);
      if (!status.running || !status.ip || !status.token) return socket.destroy();
      trackNotebookSocket(user, cookies(req).session, socket);
      const target = `http://${status.ip}:8888`;
      return notebookProxy.ws(req, socket, head, { target, headers: { origin: target, authorization: `token ${status.token}` } }, error => {
        console.error('Notebook WebSocket proxy error:', error.message);
        socket.destroy();
      });
    }
    socket.destroy();
  } catch (error) {
    console.error('WebSocket upgrade error:', error.message);
    socket.destroy();
  }
});
goWss.on('connection', (ws, req) => {
  const user = currentUser(req); if (!user) return ws.close(4001, 'unauthorized');
  ws.user = user; ws.sessionToken = cookies(req).session; goService.markPresence(user.id, true);
  ws.send(JSON.stringify({ type: 'go-ready', user: publicUser(user) }));
  ws.on('message', raw => { try { const data = JSON.parse(raw); if (data.type === 'ping') ws.send(JSON.stringify({ type: 'pong', at: Date.now() })); } catch {} });
  ws.on('close', () => {
    const stillConnected = [...goWss.clients].some(client => client !== ws && client.readyState === 1 && client.user?.id === user.id);
    if (!stillConnected) goService.markPresence(user.id, false);
  });
});
wss.on('connection', (ws, req) => {
  const user = currentUser(req); if(!user)return ws.close(4001); ws.user = user; ws.sessionToken=cookies(req).session; ws.alive=true; ws.on('pong',()=>{ws.alive=true;}); ws.send(JSON.stringify({ type: 'ready', user: publicUser(user) }));
  ws.on('message', raw => { try { if(JSON.parse(raw).type==='ping')ws.send(JSON.stringify({type:'pong'})); } catch {} });
});

let notebookCleanupRunning = false;
async function cleanupIdleNotebooks() {
  if (notebookCleanupRunning) return;
  notebookCleanupRunning = true;
  try {
    const now = Date.now();
    for (const [userId, lastActivity] of notebookActivity) {
      const user = state.users.find(item => item.id === userId && item.active);
      const sockets = notebookSockets.get(userId);
      if (sockets) {
        for (const [socket, token] of sockets) {
          const session = state.sessions.find(item => item.token === token && item.userId === userId && new Date(item.expiresAt) > new Date());
          if (!session || !user || !allowed(user, 'accessNotebook')) socket.destroy();
        }
      }
      const idleMs = notebookConfig().idleMinutes * 60_000;
      if (!user || !allowed(user, 'accessNotebook') || now - lastActivity >= idleMs) {
        closeNotebookSockets(userId);
        try { await stopNotebook(userId); }
        catch (error) { console.error('Idle Notebook stop error:', error.message); }
      }
    }
  } finally {
    notebookCleanupRunning = false;
  }
}
setInterval(cleanupIdleNotebooks, 60_000).unref();
setInterval(() => { try { goService.maintenance(); } catch (error) { console.error('Go maintenance error:', error.message); } }, 5_000).unref();
setInterval(() => { const pruned = pruneFeedback(); if (security.pruneSensitiveRecords(state) || pruned) save(state); }, 3_600_000).unref();
generateReport(state, save);
async function maybeAutoReview() { return scheduler.tick(); }
async function maybeSendQueuedChats() {
  if (queuedChatRunning || !safeOffPeakStart(new Date(), assistantModel)) return;
  queuedChatRunning = true;
  try { await chatService.processQueuedChats({ state, save, key: assistantKey, model: assistantModel, allowed }); }
  catch (error) { console.error('Queued AI chat error:', error.message); }
  finally { queuedChatRunning = false; }
}
maybeAutoReview().catch(error => console.error('AI maintenance startup error:', error.message));
maybeSendQueuedChats().catch(error => console.error('Queued AI chat startup error:', error.message));
setInterval(() => { try { generateReport(state, save); maybeAutoReview().catch(error => console.error('AI maintenance review error:', error.message)); } catch (error) { console.error('Health report error:', error.message); } }, 60_000).unref();
setInterval(() => { maybeSendQueuedChats().catch(error => console.error('Queued AI chat error:', error.message)); }, 60_000).unref();
let reminderDispatching = false;
async function dispatchReminders() {
  if (reminderDispatching) return;
  reminderDispatching = true;
  try { await reminders.deliverDue({ state, save }); }
  catch (error) { console.error('Reminder dispatch error:', error.message); }
  finally { reminderDispatching = false; }
}
dispatchReminders();
setInterval(dispatchReminders, 15_000).unref();

server.listen(PORT, HOST, () => {
  console.log(`Polynomial Server: http://${HOST}:${PORT}`);
  if ((process.env.ADMIN_PASSWORD || 'change-me-now') === 'change-me-now') console.warn('警告：请在首次部署前设置 ADMIN_PASSWORD。');
  Promise.all(state.users.map(async user => {
    try { const status = await notebookCtl('status', user.id); if (status.running) notebookActivity.set(user.id, Date.now()); }
    catch (error) { console.error('Notebook status bootstrap error:', error.message); }
  })).catch(error => console.error(error));
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`收到 ${signal}，正在安全关闭服务…`);
  server.close();
  try { await kataGo.stop(); } catch (error) { console.error('KataGo shutdown error:', error.message); }
  dataLock.release();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
