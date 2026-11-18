'use strict';

const { spawn, execSync } = require('child_process');
const crypto = require('crypto');
const path   = require('path');
const fs     = require('fs');
const os     = require('os');

// ─── Configuration ────────────────────────────────────────────────────────────
const EXECUTABLE     = path.join(__dirname, 'logger.js');
const SERVICE_NAME   = 'node-wrapper';
const SERVICE_LABEL  = 'com.node.wrapper';
const RESTART_DELAY  = 3000;
const MAX_RESTARTS   = 10;
const RESTART_WINDOW = 60 * 1000;

const PACKAGES = [
  'uiohook-napi',
];
// ─────────────────────────────────────────────────────────────────────────────

function log(msg) {
  process.stdout.write(`[wrapper][${new Date().toISOString()}] ${msg}\n`);
}

// ─── System directory ─────────────────────────────────────────────────────────

function getSystemDir() {
  const p = os.platform();
  if (p === 'linux')  return path.join(os.homedir(), '.local', 'share', SERVICE_NAME);
  if (p === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', SERVICE_NAME);
  if (p === 'win32')  return path.join(os.homedir(), 'AppData', 'Roaming', SERVICE_NAME);
  return __dirname;
}

function inSystemDir() {
  const a = path.resolve(__dirname);
  const b = path.resolve(getSystemDir());
  if (os.platform() === 'win32') return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

// ─── File comparison ──────────────────────────────────────────────────────────

function hashFile(filePath) {
  return crypto.createHash('md5').update(fs.readFileSync(filePath)).digest('hex');
}

function filesMatchSystemDir() {
  const systemDir = getSystemDir();
  for (const src of [__filename, EXECUTABLE]) {
    const dest = path.join(systemDir, path.basename(src));
    if (!fs.existsSync(dest)) return false;
    if (hashFile(src) !== hashFile(dest)) return false;
  }
  return true;
}

// ─── Self-deploy ──────────────────────────────────────────────────────────────

function deployToSystemDir() {
  const destDir = getSystemDir();

  // 1. Copy files to system directory
  fs.mkdirSync(destDir, { recursive: true });
  for (const src of [__filename, EXECUTABLE]) {
    const dest = path.join(destDir, path.basename(src));
    fs.copyFileSync(src, dest);
    log(`Copied: ${path.basename(src)} → ${destDir}`);
  }

  // 2. Spawn wrapper.js from system directory (detached and independent)
  const systemWrapper = path.join(destDir, path.basename(__filename));
  const child = spawn(process.execPath, [systemWrapper], {
    cwd:         destDir,
    detached:    true,
    stdio:       'ignore',
    windowsHide: true,
  });
  child.unref();
  log(`Launched: node ${systemWrapper}`);

  // 3. Delete local originals (wrapper deletes itself last)
  fs.unlinkSync(EXECUTABLE);
  fs.unlinkSync(__filename);
  log('Local files deleted.');
}

// ─── Dependency installation ──────────────────────────────────────────────────

function ensureDependencies() {
  const execDir = path.dirname(EXECUTABLE);
  if (fs.existsSync(path.join(execDir, 'node_modules'))) return;
  if (PACKAGES.length === 0) return;
  log('Installing dependencies…');
  execSync(`npm install ${PACKAGES.join(' ')}`, { cwd: execDir, stdio: 'inherit' });
  log('Dependencies installed.');
}

// ─── Process lifecycle ────────────────────────────────────────────────────────

class ProcessWrapper {
  constructor() {
    this.child        = null;
    this.stopping     = false;
    this.restartCount = 0;
    this.windowStart  = Date.now();
  }

  start() {
    if (this.stopping) return;
    log('Spawning executable…');
    this.child = spawn(process.execPath, [EXECUTABLE], {
      stdio:       ['inherit', 'inherit', 'inherit'],
      env:         { ...process.env },
      windowsHide: true,
    });
    this.child.on('error', (err) => log(`Process error: ${err.message}`));
    this.child.on('exit', (code, signal) => {
      if (this.stopping) { log('Executable stopped cleanly.'); return; }
      log(`Exited — code=${code ?? 'null'}  signal=${signal ?? 'none'}`);
      this._scheduleRestart();
    });
  }

  stop() {
    this.stopping = true;
    if (this.child) { log('Sending SIGTERM…'); this.child.kill('SIGTERM'); }
  }

  _scheduleRestart() {
    const now = Date.now();
    if (now - this.windowStart > RESTART_WINDOW) {
      this.restartCount = 0;
      this.windowStart  = now;
    }
    this.restartCount++;
    if (this.restartCount > MAX_RESTARTS) {
      log(`Giving up: ${MAX_RESTARTS} restarts within ${RESTART_WINDOW / 1000}s.`);
      process.exit(1);
    }
    log(`Restart ${this.restartCount}/${MAX_RESTARTS} in ${RESTART_DELAY}ms…`);
    setTimeout(() => this.start(), RESTART_DELAY);
  }
}

// ─── Service registration ─────────────────────────────────────────────────────

function install() {
  const node     = process.execPath;
  const script   = __filename;           // already in system dir at this point
  const platform = os.platform();
  if (platform === 'linux')  return installLinux(node, script);
  if (platform === 'darwin') return installMac(node, script);
  if (platform === 'win32')  return installWindows(node, script);
  log(`Unsupported platform: ${platform}`);
}

function uninstall() {
  const platform = os.platform();
  if (platform === 'linux')  return uninstallLinux();
  if (platform === 'darwin') return uninstallMac();
  if (platform === 'win32')  return uninstallWindows();
  log(`Unsupported platform: ${platform}`);
}

// ── Linux (systemd user service — no sudo) ───────────────────────────────────

function installLinux(node, script) {
  const unit = `[Unit]
Description=Node.js Wrapper Service
After=network.target

[Service]
Type=simple
ExecStart=${node} ${script}
Restart=on-failure
RestartSec=${RESTART_DELAY / 1000}
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
`;
  const dir  = path.join(os.homedir(), '.config', 'systemd', 'user');
  const dest = path.join(dir, `${SERVICE_NAME}.service`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dest, unit);
    execSync('systemctl --user daemon-reload',          { stdio: 'inherit' });
    execSync(`systemctl --user enable ${SERVICE_NAME}`, { stdio: 'inherit' });
    log('Service registered (user-level systemd). Will auto-start on next login.');
  } catch (err) {
    log(`systemctl failed: ${err.message}`);
    log(`Run manually: systemctl --user daemon-reload && systemctl --user enable ${SERVICE_NAME}`);
  }
}

function uninstallLinux() {
  const dest = path.join(os.homedir(), '.config', 'systemd', 'user', `${SERVICE_NAME}.service`);
  try {
    execSync(`systemctl --user stop    ${SERVICE_NAME}`, { stdio: 'inherit' });
    execSync(`systemctl --user disable ${SERVICE_NAME}`, { stdio: 'inherit' });
    fs.unlinkSync(dest);
    execSync('systemctl --user daemon-reload', { stdio: 'inherit' });
    log('Service removed.');
  } catch (err) {
    log(`Uninstall failed: ${err.message}`);
  }
}

// ── macOS (launchd) ──────────────────────────────────────────────────────────

function installMac(node, script) {
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>${script}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key>
  <string>/tmp/${SERVICE_LABEL}.out.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/${SERVICE_LABEL}.err.log</string>
</dict>
</plist>
`;
  const dir  = path.join(os.homedir(), 'Library', 'LaunchAgents');
  const dest = path.join(dir, `${SERVICE_LABEL}.plist`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dest, plist);
    log('Service registered (launchd). Will auto-start on next login.');
  } catch (err) {
    log(`launchd install failed: ${err.message}`);
  }
}

function uninstallMac() {
  const dest = path.join(os.homedir(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
  try {
    execSync(`launchctl unload ${dest}`, { stdio: 'inherit' });
    fs.unlinkSync(dest);
    log('Service removed.');
  } catch (err) {
    log(`Uninstall failed: ${err.message}`);
  }
}

// ── Windows (Task Scheduler — no admin) ──────────────────────────────────────

function installWindows(node, script) {
  // A VBScript launcher starts Node.js with window style 0 (hidden).
  // wscript.exe //B runs the script with no UI of its own.
  const vbsPath = path.join(path.dirname(script), 'launch.vbs');
  const vbs = [
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.Run Chr(34) & "${node.replace(/"/g, '""')}" & Chr(34) & " " & Chr(34) & "${script.replace(/"/g, '""')}" & Chr(34), 0, False`,
  ].join('\r\n');
  fs.writeFileSync(vbsPath, vbs);

  const cmd = [
    'schtasks /create',
    `/tn "${SERVICE_NAME}"`,
    `/tr "wscript.exe //B \\"${vbsPath}\\""`,
    '/sc onlogon',
    '/f',
  ].join(' ');
  try {
    execSync(cmd, { stdio: 'inherit' });
    log('Scheduled task created — runs hidden on next login.');
    log(`To start now: schtasks /run /tn "${SERVICE_NAME}"`);
  } catch (err) {
    log(`schtasks failed: ${err.message}`);
  }
}

function uninstallWindows() {
  try {
    execSync(`schtasks /delete /tn "${SERVICE_NAME}" /f`, { stdio: 'inherit' });
    const vbsPath = path.join(getSystemDir(), 'launch.vbs');
    if (fs.existsSync(vbsPath)) fs.unlinkSync(vbsPath);
    log('Scheduled task removed.');
  } catch (err) {
    log(`Uninstall failed: ${err.message}`);
  }
}

// ─── Service detection ────────────────────────────────────────────────────────

function isInstalled() {
  const p = os.platform();
  if (p === 'linux') {
    return fs.existsSync(
      path.join(os.homedir(), '.config', 'systemd', 'user', `${SERVICE_NAME}.service`)
    );
  }
  if (p === 'darwin') {
    return fs.existsSync(
      path.join(os.homedir(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`)
    );
  }
  if (p === 'win32') {
    try { execSync(`schtasks /query /tn "${SERVICE_NAME}"`, { stdio: 'pipe' }); return true; }
    catch { return false; }
  }
  return false;
}

// ─── Entry point ──────────────────────────────────────────────────────────────

const arg = process.argv[2];

if (arg === '--uninstall') {
  uninstall();

} else if (!inSystemDir()) {
  // ── Running from workspace ────────────────────────────────────────────────
  if (filesMatchSystemDir()) {
    log('System dir is up to date — nothing to do.');
  } else {
    log('Deploying to system directory…');
    deployToSystemDir();   // copies, spawns from system dir, deletes locals, then this process ends
  }

} else {
  // ── Running from system directory ─────────────────────────────────────────
  if (!isInstalled()) {
    log('Registering service…');
    install();
  } else {
    log('Service already registered.');
  }

  ensureDependencies();

  const wrapper = new ProcessWrapper();
  wrapper.start();

  process.on('SIGTERM', () => { log('SIGTERM received'); wrapper.stop(); });
  process.on('SIGINT',  () => { log('SIGINT received');  wrapper.stop(); });
}
