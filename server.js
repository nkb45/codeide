'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const COMPILER = process.env.CXX || 'g++';
const MAX_BODY = 1024 * 1024;
const MAX_OUTPUT = 96 * 1024;
const COMPILE_TIMEOUT_MS = 20000;
const RUN_TIMEOUT_MS = 4000;
const MAX_CONCURRENT = 2;
const ALLOWED_STANDARDS = new Set(['c++17', 'c++20', 'c++23']);
let activeJobs = 0;
const activeProcesses = new Map();
const cancelledJobs = new Set();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function send(res, status, data, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('リクエストが大きすぎます（上限1MB）。'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('JSONの形式が正しくありません。'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function runProcess(command, args, options, timeoutMs, jobId) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let outputLimited = false;
    let settled = false;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        SystemRoot: process.env.SystemRoot || '',
        WINDIR: process.env.WINDIR || '',
        HOME: options.cwd,
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8'
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true
    });

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (jobId && activeProcesses.get(jobId) === child) activeProcesses.delete(jobId);
      resolve({
        ...result,
        stdout,
        stderr,
        timedOut,
        outputLimited
      });
    };

    const append = (current, chunk) => {
      const incoming = chunk.toString('utf8');
      const remaining = MAX_OUTPUT - Buffer.byteLength(current, 'utf8');
      if (remaining <= 0) {
        outputLimited = true;
        return current;
      }
      const bytes = Buffer.from(incoming, 'utf8');
      if (bytes.length > remaining) {
        outputLimited = true;
        return current + bytes.subarray(0, remaining).toString('utf8');
      }
      return current + incoming;
    };

    child.stdout.on('data', chunk => {
      stdout = append(stdout, chunk);
      if (outputLimited) killTree();
    });
    child.stderr.on('data', chunk => {
      stderr = append(stderr, chunk);
      if (outputLimited) killTree();
    });

    function killTree() {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
    }

    if (jobId) activeProcesses.set(jobId, child);

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);

    child.on('error', error => finish({ code: null, signal: null, error: error.message }));
    child.on('close', (code, signal) => finish({ code, signal }));

    if (options.stdin) child.stdin.end(options.stdin);
    else child.stdin.end();
  });
}

async function compileAndMaybeRun(payload, shouldRun) {
  const code = typeof payload.code === 'string' ? payload.code : '';
  const stdin = typeof payload.stdin === 'string' ? payload.stdin : '';
  const standard = ALLOWED_STANDARDS.has(payload.standard) ? payload.standard : 'c++17';
  const jobId = typeof payload.jobId === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(payload.jobId) ? payload.jobId : crypto.randomUUID();
  if (!code.trim()) throw Object.assign(new Error('ソースコードが空です。'), { status: 400 });
  if (Buffer.byteLength(code, 'utf8') > 256 * 1024) {
    throw Object.assign(new Error('ソースコードは256KB以内にしてください。'), { status: 413 });
  }
  if (Buffer.byteLength(stdin, 'utf8') > 64 * 1024) {
    throw Object.assign(new Error('標準入力は64KB以内にしてください。'), { status: 413 });
  }
  if (activeJobs >= MAX_CONCURRENT) {
    throw Object.assign(new Error('コンパイル処理が混み合っています。少し待ってから再実行してください。'), { status: 429 });
  }

  activeJobs++;
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cpp-studio-'));
  const sourcePath = path.join(tempDir, 'main.cpp');
  const binaryPath = path.join(tempDir, process.platform === 'win32' ? 'program.exe' : 'program');

  try {
    await fs.promises.writeFile(sourcePath, code, { encoding: 'utf8', mode: 0o600 });
    const compile = await runProcess(COMPILER, [
      '-std=' + standard,
      '-O2',
      '-pipe',
      '-Wall',
      '-Wextra',
      '-Wpedantic',
      sourcePath,
      '-o',
      binaryPath
    ], { cwd: tempDir }, COMPILE_TIMEOUT_MS, jobId);

    const compileOutput = (compile.stdout + compile.stderr).trim();
    if (cancelledJobs.has(jobId)) return { ok: false, phase: 'stopped', message: '処理を停止しました。', compileOutput };
    if (compile.error) {
      return { ok: false, phase: 'compile', message: `${COMPILER}を起動できませんでした: ${compile.error}`, compileOutput };
    }
    if (compile.timedOut) {
      return { ok: false, phase: 'compile', message: 'コンパイルが20秒でタイムアウトしました。', compileOutput };
    }
    if (compile.code !== 0) {
      return { ok: false, phase: 'compile', message: 'コンパイルエラーがあります。', compileOutput };
    }
    if (!shouldRun) {
      return { ok: true, phase: 'compile', message: 'コンパイル成功。', compileOutput };
    }

    const hasPrlimit = process.platform === 'linux' && fs.existsSync('/usr/bin/prlimit');
    const runCommand = hasPrlimit ? '/usr/bin/prlimit' : binaryPath;
    const runArgs = hasPrlimit
      ? ['--as=268435456', '--cpu=3', '--fsize=1048576', '--nofile=64', '--core=0', '--', binaryPath]
      : [];
    const execution = await runProcess(runCommand, runArgs, { cwd: tempDir, stdin }, RUN_TIMEOUT_MS, jobId);
    if (cancelledJobs.has(jobId)) return { ok: false, phase: 'stopped', message: '実行を停止しました。', compileOutput, stdout: execution.stdout, stderr: execution.stderr };
    let runMessage = '実行完了';
    if (execution.timedOut) runMessage = '実行時間が4秒を超えたため停止しました。';
    else if (execution.outputLimited) runMessage = '出力が96KBを超えたため停止しました。';
    else if (execution.error) runMessage = `プログラムを起動できませんでした: ${execution.error}`;
    else if (execution.code !== 0) runMessage = `プログラムが終了コード ${execution.code} で終了しました。`;

    return {
      ok: !execution.timedOut && !execution.error && execution.code === 0,
      phase: 'run',
      message: runMessage,
      compileOutput,
      stdout: execution.stdout,
      stderr: execution.stderr,
      exitCode: execution.code,
      timedOut: execution.timedOut,
      outputLimited: execution.outputLimited
    };
  } finally {
    activeJobs--;
    cancelledJobs.delete(jobId);
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function serveStatic(req, res, pathname) {
  const requested = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
  const filePath = path.resolve(PUBLIC_DIR, '.' + requested);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(filePath, (error, content) => {
    if (error) { res.writeHead(404); res.end('Not Found'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Content-Length': content.length,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'GET' && url.pathname === '/api/health') {
    return send(res, 200, { ok: true, compiler: COMPILER, version: 'local', activeJobs, maxConcurrent: MAX_CONCURRENT });
  }
  if (req.method === 'POST' && url.pathname === '/api/stop') {
    try {
      const payload = await readJson(req);
      const jobId = typeof payload.jobId === 'string' ? payload.jobId : '';
      cancelledJobs.add(jobId);
      const child = activeProcesses.get(jobId);
      if (child) {
        try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch {}
      }
      return send(res, 200, { ok: true, stopped: Boolean(child) });
    } catch (error) {
      return send(res, error.status || 500, { ok: false, message: error.message || '停止要求に失敗しました。' });
    }
  }
  if (req.method === 'POST' && (url.pathname === '/api/run' || url.pathname === '/api/compile')) {
    try {
      const payload = await readJson(req);
      const result = await compileAndMaybeRun(payload, url.pathname === '/api/run');
      return send(res, 200, result);
    } catch (error) {
      return send(res, error.status || 500, { ok: false, message: error.message || 'サーバー内部エラーが発生しました。' });
    }
  }
  if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return serveStatic(req, res, url.pathname);
  res.writeHead(404); res.end('Not Found');
});

server.listen(PORT, HOST, () => {
  console.log(`C++ Studio is running at http://${HOST}:${PORT}`);
  console.log(`Compiler: ${COMPILER}`);
  console.log('Security note: keep this server bound to localhost; do not expose it to the public internet.');
});

process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
